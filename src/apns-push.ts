/**
 * Native iOS APNs push delivery (zero external dependencies: Node.js `node:http2`,
 * `node:net`, `node:tls`, and `node:crypto`).
 *
 * Supports two mutually exclusive transport modes configured via environment variables:
 * 1. Direct Apple APNs HTTP/2 (recommended for self-signed / personal team builds):
 *    - APNS_KEY_PATH (0600 AuthKey_<ID>.p8 file)
 *    - APNS_KEY_ID
 *    - APNS_TEAM_ID
 *    - APNS_BUNDLE_ID (optional default; subscription bundle_id takes precedence)
 *    - Honors HTTPS_PROXY / https_proxy + NO_PROXY / no_proxy via HTTP CONNECT
 *      tunneling when routing direct HTTP/2 connections to Apple APNs.
 * 2. Stateless Push Relay (for community TestFlight builds without local .p8):
 *    - APNS_RELAY_URL (HTTPS endpoint accepting POST JSON)
 *    - APNS_RELAY_TOKEN_FILE (preferred 0600 secret file) or APNS_RELAY_TOKEN
 *
 * Privacy control:
 * - APNS_HIDE_PREVIEW: when truthy (`1`/`true`/`yes`/`on`), sends generic alert
 *   copy ("HappyClaw" / "收到一条新回复" or "任务执行失败") without workspace
 *   name, session name, or message preview. Defaults to `true` in `relay` mode
 *   so third-party relays do not receive plaintext reply previews unless an
 *   operator explicitly sets `APNS_HIDE_PREVIEW=false`. Defaults to `false` in
 *   `direct` mode.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';

import {
  deleteApnsPushSubscription,
  listApnsPushSubscriptions,
  markApnsPushSuccess,
  type ApnsPushSubscription,
} from './apns-push-store.js';
import { logger } from './logger.js';

export interface ApnsPushPayload {
  title: string;
  body: string;
  workspaceJid?: string;
  sessionId?: string;
  kind?: string;
  threadId?: string;
}

export interface ApnsDirectConfig {
  mode: 'direct';
  keyPem: string;
  keyId: string;
  teamId: string;
  defaultBundleId: string;
  hidePreview?: boolean;
}

export interface ApnsRelayConfig {
  mode: 'relay';
  relayUrl: string;
  relayToken?: string;
  hidePreview?: boolean;
}

export type ApnsConfig = ApnsDirectConfig | ApnsRelayConfig;

export interface ApnsSendResult {
  ok: boolean;
  gone?: boolean;
  statusCode?: number;
  reason?: string;
}

export interface ApnsDeliverySummary {
  attempted: number;
  delivered: number;
  removed: number;
}

const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
const APNS_REQUEST_TIMEOUT_MS = 10_000;
const APNS_JWT_TTL_SECONDS = 50 * 60; // Apple allows up to 60 minutes; rotate at 50m.

const GONE_APNS_REASONS = new Set([
  'Unregistered',
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
]);

let cachedJwt: { token: string; issuedAt: number; cacheKey: string } | null =
  null;

function base64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function parseOptionalBool(raw: string | undefined): boolean | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  if (
    normalized === '1' ||
    normalized === 'true' ||
    normalized === 'yes' ||
    normalized === 'on'
  ) {
    return true;
  }
  if (
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'no' ||
    normalized === 'off'
  ) {
    return false;
  }
  return null;
}

function readOptionalSecretFile(filePath: string): string | undefined {
  try {
    const val = fs.readFileSync(filePath, 'utf8').trim();
    return val.length > 0 ? val : undefined;
  } catch (err) {
    logger.warn({ err, filePath }, 'Failed to read APNS_RELAY_TOKEN_FILE');
    return undefined;
  }
}

/** Generate an ES256 APNs provider token (RFC 7519 + IEEE P1363 raw signature). */
export function buildApnsJwt(
  config: Pick<ApnsDirectConfig, 'keyPem' | 'keyId' | 'teamId'>,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const cacheKey = `${config.teamId}:${config.keyId}`;
  if (
    cachedJwt &&
    cachedJwt.cacheKey === cacheKey &&
    nowSeconds >= cachedJwt.issuedAt &&
    nowSeconds - cachedJwt.issuedAt < APNS_JWT_TTL_SECONDS
  ) {
    return cachedJwt.token;
  }

  const header = base64Url(
    JSON.stringify({ alg: 'ES256', kid: config.keyId, typ: 'JWT' }),
  );
  const claims = base64Url(
    JSON.stringify({ iss: config.teamId, iat: nowSeconds }),
  );
  const signingInput = `${header}.${claims}`;

  const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: config.keyPem,
    dsaEncoding: 'ieee-p1363',
  });
  const token = `${signingInput}.${base64Url(signature)}`;
  cachedJwt = { token, issuedAt: nowSeconds, cacheKey };
  return token;
}

export function resetApnsJwtCacheForTests(): void {
  cachedJwt = null;
}

export function resolveApnsConfig(
  env: NodeJS.ProcessEnv = process.env,
): ApnsConfig | null {
  const hidePreviewOverride = parseOptionalBool(env.APNS_HIDE_PREVIEW);

  const keyPath = env.APNS_KEY_PATH?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  if (keyPath && keyId && teamId) {
    try {
      const keyPem = fs.readFileSync(keyPath, 'utf8');
      if (keyPem.includes('BEGIN PRIVATE KEY')) {
        return {
          mode: 'direct',
          keyPem,
          keyId,
          teamId,
          defaultBundleId: env.APNS_BUNDLE_ID?.trim() || 'io.happyclaw.ios',
          hidePreview: hidePreviewOverride ?? false,
        };
      }
    } catch (err) {
      logger.warn({ err, keyPath }, 'Failed to read APNS_KEY_PATH');
    }
  }

  const relayUrl = env.APNS_RELAY_URL?.trim();
  if (relayUrl && /^https:\/\//i.test(relayUrl)) {
    const tokenFile = env.APNS_RELAY_TOKEN_FILE?.trim();
    const relayToken = tokenFile
      ? readOptionalSecretFile(tokenFile)
      : env.APNS_RELAY_TOKEN?.trim() || undefined;
    return {
      mode: 'relay',
      relayUrl,
      relayToken,
      // Default to generic copy in relay mode so third-party relays do not see
      // workspace names or plaintext message previews unless opted in.
      hidePreview: hidePreviewOverride ?? true,
    };
  }

  return null;
}

export function getApnsStatus(env: NodeJS.ProcessEnv = process.env): {
  available: boolean;
  mode: 'direct' | 'relay' | 'unconfigured';
  hidePreview: boolean;
} {
  const cfg = resolveApnsConfig(env);
  if (!cfg)
    return { available: false, mode: 'unconfigured', hidePreview: false };
  return {
    available: true,
    mode: cfg.mode,
    hidePreview: cfg.hidePreview ?? cfg.mode === 'relay',
  };
}

export function maskDeviceToken(token: string): string {
  if (token.length < 16) return '***';
  return `${token.slice(0, 8)}…${token.slice(-8)}`;
}

export function buildApnsBody(
  payload: ApnsPushPayload,
  options?: { hidePreview?: boolean },
): Record<string, unknown> {
  const suppressPreview =
    Boolean(options?.hidePreview) && payload.kind !== 'test';
  const alertTitle = suppressPreview ? 'HappyClaw' : payload.title;
  const alertBody = suppressPreview
    ? payload.kind === 'error'
      ? '任务执行失败'
      : '收到一条新回复'
    : payload.body;

  const aps: Record<string, unknown> = {
    alert: {
      title: alertTitle,
      body: alertBody,
    },
    sound: 'default',
  };
  if (payload.threadId) {
    aps['thread-id'] = payload.threadId;
  }
  const body: Record<string, unknown> = { aps };
  if (payload.workspaceJid) body.workspaceJid = payload.workspaceJid;
  if (payload.sessionId) body.sessionId = payload.sessionId;
  if (payload.kind) body.kind = payload.kind;
  return body;
}

function isBypassedByNoProxy(
  hostname: string,
  port: number,
  noProxyRaw: string | undefined,
): boolean {
  if (!noProxyRaw) return false;
  const hostLower = hostname.toLowerCase();
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const colonIdx = entry.lastIndexOf(':');
    let entryHost = entry;
    let entryPort: number | null = null;
    if (colonIdx > 0 && !entry.includes(']')) {
      const parsedPort = Number.parseInt(entry.slice(colonIdx + 1), 10);
      if (Number.isFinite(parsedPort)) {
        entryHost = entry.slice(0, colonIdx);
        entryPort = parsedPort;
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const normalized = entryHost.startsWith('.')
      ? entryHost.slice(1)
      : entryHost;
    if (!normalized) continue;
    if (hostLower === normalized || hostLower.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

export function resolveApnsProxyUrl(
  targetOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): URL | null {
  const rawProxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  if (!rawProxy) return null;
  let targetUrl: URL;
  let proxyUrl: URL;
  try {
    targetUrl = new URL(targetOrigin);
    proxyUrl = new URL(rawProxy);
  } catch {
    return null;
  }
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    return null;
  }
  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (isBypassedByNoProxy(targetUrl.hostname, targetPort, noProxy)) {
    return null;
  }
  return proxyUrl;
}

export function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const proxyPort = proxyUrl.port
      ? Number(proxyUrl.port)
      : proxyUrl.protocol === 'https:'
        ? 443
        : 80;
    const socket: net.Socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyUrl.hostname,
            port: proxyPort,
            servername: proxyUrl.hostname,
          })
        : net.connect({ host: proxyUrl.hostname, port: proxyPort });

    let settled = false;
    let buf = '';
    const cleanupListeners = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      clearTimeout(timer);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => {
      fail(new Error('APNs HTTPS_PROXY CONNECT timed out'));
    }, timeoutMs);

    const onError = (err: Error) => fail(err);
    const onClose = () =>
      fail(new Error('APNs HTTPS_PROXY closed before CONNECT completed'));
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.length > 16_384) {
        fail(new Error('APNs HTTPS_PROXY response header too large'));
        return;
      }
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const statusLine = buf.slice(0, buf.indexOf('\r\n'));
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(statusLine);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode !== 200) {
        fail(new Error(`APNs HTTPS_PROXY CONNECT rejected (${statusLine})`));
        return;
      }
      settled = true;
      cleanupListeners();
      const extraBytes = buf.slice(headerEnd + 4);
      if (extraBytes.length > 0) {
        socket.unshift(Buffer.from(extraBytes, 'latin1'));
      }
      resolve(socket);
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);

    const connectEvent =
      proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect';
    socket.once(connectEvent, () => {
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
      ];
      if (proxyUrl.username || proxyUrl.password) {
        const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
        headers.push(
          `Proxy-Authorization: Basic ${Buffer.from(creds, 'utf8').toString('base64')}`,
        );
      }
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });
  });
}

export async function sendApnsDirect(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsDirectConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApnsSendResult> {
  const origin =
    subscription.environment === 'sandbox'
      ? APNS_SANDBOX_ORIGIN
      : APNS_PRODUCTION_ORIGIN;
  const topic = subscription.bundle_id || config.defaultBundleId;
  const jwt = buildApnsJwt(config);
  const bodyBytes = Buffer.from(
    JSON.stringify(buildApnsBody(payload, { hidePreview: config.hidePreview })),
    'utf8',
  );

  const proxyUrl = resolveApnsProxyUrl(origin, env);
  let tunnelSocket: net.Socket | null = null;
  if (proxyUrl) {
    const parsedOrigin = new URL(origin);
    const targetPort = parsedOrigin.port ? Number(parsedOrigin.port) : 443;
    try {
      tunnelSocket = await openHttpConnectTunnel(
        proxyUrl,
        parsedOrigin.hostname,
        targetPort,
        APNS_REQUEST_TIMEOUT_MS,
      );
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return new Promise<ApnsSendResult>((resolve) => {
    let settled = false;
    const finish = (res: ApnsSendResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const parsedOrigin = new URL(origin);
    const client = tunnelSocket
      ? http2.connect(origin, {
          createConnection: () =>
            tls.connect({
              socket: tunnelSocket!,
              servername: parsedOrigin.hostname,
              ALPNProtocols: ['h2'],
            }),
        })
      : http2.connect(origin);

    const timer = setTimeout(() => {
      client.destroy();
      tunnelSocket?.destroy();
      finish({ ok: false, reason: 'timeout' });
    }, APNS_REQUEST_TIMEOUT_MS);

    client.on('error', (err) => {
      clearTimeout(timer);
      client.destroy();
      tunnelSocket?.destroy();
      finish({ ok: false, reason: err.message });
    });

    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${subscription.device_token}`,
      authorization: `bearer ${jwt}`,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json',
      'content-length': String(bodyBytes.length),
    });

    let statusCode = 0;
    const chunks: Buffer[] = [];
    req.on('response', (headers) => {
      statusCode = Number(headers[':status'] ?? 0);
    });
    req.on('data', (chunk: Buffer) => {
      if (chunks.reduce((sum, b) => sum + b.length, 0) < 4096) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      clearTimeout(timer);
      client.close();
      if (statusCode >= 200 && statusCode < 300) {
        finish({ ok: true, statusCode });
        return;
      }
      let reason: string | undefined;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          reason?: string;
        };
        reason = parsed.reason;
      } catch {
        // ignore non-json error body
      }
      const gone =
        statusCode === 410 ||
        (typeof reason === 'string' && GONE_APNS_REASONS.has(reason));
      finish({ ok: false, gone, statusCode, reason });
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      client.destroy();
      tunnelSocket?.destroy();
      finish({ ok: false, reason: err.message });
    });

    req.end(bodyBytes);
  });
}

export async function sendApnsViaRelay(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsRelayConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<ApnsSendResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), APNS_REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (config.relayToken) {
      headers.Authorization = `Bearer ${config.relayToken}`;
    }
    const hidePreview = config.hidePreview ?? true;
    const res = await fetchImpl(config.relayUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        device_token: subscription.device_token,
        bundle_id: subscription.bundle_id,
        environment: subscription.environment,
        payload: buildApnsBody(payload, { hidePreview }),
      }),
    });
    if (res.ok) {
      return { ok: true, statusCode: res.status };
    }
    const text = await res.text().catch(() => '');
    const gone =
      res.status === 410 ||
      text.includes('Unregistered') ||
      text.includes('BadDeviceToken');
    return {
      ok: false,
      gone,
      statusCode: res.status,
      reason: text.slice(0, 200),
    };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface ApnsDeliveryDeps {
  resolveConfig: () => ApnsConfig | null;
  listSubscriptions: (userId: string) => ApnsPushSubscription[];
  sendDirect: typeof sendApnsDirect;
  sendRelay: typeof sendApnsViaRelay;
  deleteSubscription: (deviceToken: string) => void;
  markSuccess: (deviceToken: string) => void;
}

const defaultApnsDeps: ApnsDeliveryDeps = {
  resolveConfig: () => resolveApnsConfig(),
  listSubscriptions: listApnsPushSubscriptions,
  sendDirect: sendApnsDirect,
  sendRelay: sendApnsViaRelay,
  deleteSubscription: (token) => void deleteApnsPushSubscription(token),
  markSuccess: markApnsPushSuccess,
};

export async function deliverApnsToUser(
  userId: string,
  payload: ApnsPushPayload,
  deps: ApnsDeliveryDeps = defaultApnsDeps,
): Promise<ApnsDeliverySummary> {
  const subscriptions = deps.listSubscriptions(userId);
  if (subscriptions.length === 0) {
    return { attempted: 0, delivered: 0, removed: 0 };
  }
  const config = deps.resolveConfig();
  if (!config) {
    return { attempted: subscriptions.length, delivered: 0, removed: 0 };
  }

  const summary: ApnsDeliverySummary = {
    attempted: subscriptions.length,
    delivered: 0,
    removed: 0,
  };

  await Promise.all(
    subscriptions.map(async (sub) => {
      const result =
        config.mode === 'direct'
          ? await deps.sendDirect(sub, payload, config)
          : await deps.sendRelay(sub, payload, config);
      if (result.ok) {
        summary.delivered += 1;
        deps.markSuccess(sub.device_token);
        return;
      }
      if (result.gone) {
        summary.removed += 1;
        deps.deleteSubscription(sub.device_token);
        return;
      }
      logger.warn(
        {
          userId,
          deviceToken: maskDeviceToken(sub.device_token),
          statusCode: result.statusCode,
          reason: result.reason,
        },
        'APNs push delivery failed',
      );
    }),
  );

  return summary;
}
