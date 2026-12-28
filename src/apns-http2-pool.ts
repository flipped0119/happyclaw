import crypto from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
export interface ApnsPoolDirectConfig {
  keyPem: string;
  keyId: string;
  teamId: string;
}

function sha256Short(input: string): string {
  return crypto
    .createHash('sha256')
    .update(input, 'utf8')
    .digest('hex')
    .slice(0, 12);
}

export function isBypassedByNoProxy(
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

export type ResolvedApnsProxy =
  | { kind: 'direct' }
  | { kind: 'proxy'; url: URL }
  | { kind: 'invalid'; reason: 'proxy_config_invalid' };

/**
 * Resolve HTTPS_PROXY for `targetOrigin`. Unlike legacy behavior, an invalid
 * configured HTTPS_PROXY NEVER silently degrades to direct!
 */
export function resolveApnsProxyStrict(
  targetOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedApnsProxy {
  const rawProxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  if (!rawProxy) return { kind: 'direct' };

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetOrigin);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }

  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (isBypassedByNoProxy(targetUrl.hostname, targetPort, noProxy)) {
    return { kind: 'direct' };
  }

  let proxyUrl: URL;
  try {
    proxyUrl = new URL(rawProxy);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  if (
    (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') ||
    !proxyUrl.hostname
  ) {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  // Validate percent-encoded credentials up front so malformed escapes (e.g.
  // literal `%` in password) return structured `proxy_config_invalid` instead
  // of throwing URIError outside the promise!
  try {
    if (proxyUrl.username) decodeURIComponent(proxyUrl.username);
    if (proxyUrl.password) decodeURIComponent(proxyUrl.password);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  return { kind: 'proxy', url: proxyUrl };
}

/**
 * Open an HTTP CONNECT tunnel through an HTTP/HTTPS proxy with zero credential
 * or header leakage in thrown errors.
 */
export function openSanitizedConnectTunnel(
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
    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.destroy();
      reject(new Error(reason));
    };
    const timer = setTimeout(() => {
      fail('proxy_connect_timeout');
    }, timeoutMs);
    timer.unref?.();

    const onError = () => fail('proxy_connect_transport_error');
    const onClose = () => fail('proxy_connect_closed');
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.length > 16_384) {
        fail('proxy_connect_header_too_large');
        return;
      }
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const statusLine = buf.slice(0, buf.indexOf('\r\n'));
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(statusLine);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode !== 200) {
        // Strictly sanitized error: statusCode only, never statusLine/URL/headers.
        fail(`proxy_connect_rejected(${statusCode})`);
        return;
      }
      settled = true;
      socket.pause();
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

const jwtCache = new Map<string, { issued: number; token: string }>();
export function buildApnsJwt(
  config: ApnsPoolDirectConfig,
  now = Math.floor(Date.now() / 1000),
) {
  const key = [config.teamId, config.keyId, sha256Short(config.keyPem)].join(
    ':',
  );
  const old = jwtCache.get(key);
  if (old && now >= old.issued && now - old.issued < 3000) return old.token;
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const input =
    encode({ alg: 'ES256', kid: config.keyId }) +
    '.' +
    encode({ iss: config.teamId, iat: now });
  const signature = crypto.sign('sha256', Buffer.from(input), {
    key: config.keyPem,
    dsaEncoding: 'ieee-p1363',
  });
  const token = input + '.' + signature.toString('base64url');
  jwtCache.set(key, { issued: now, token });
  return token;
}

async function connect(origin: string, proxy: URL | null) {
  const { hostname, port } = new URL(origin);
  const targetPort = Number(port || 443);
  const tunnel = proxy
    ? await openSanitizedConnectTunnel(proxy, hostname, targetPort, 10000)
    : undefined;
  const socket = tls.connect({
    host: hostname,
    port: targetPort,
    socket: tunnel,
    servername: hostname,
    ALPNProtocols: ['h2'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => socket.destroy(new Error('TLS timeout')),
      10000,
    );
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('TLS closed'));
    });
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      if (socket.alpnProtocol !== 'h2')
        return socket.destroy(new Error('ALPN failed'));
      resolve();
    });
  });
  return http2.connect(origin, { createConnection: () => socket });
}

export interface ApnsRequest {
  token: string;
  topic: string;
  type: 'alert' | 'background' | 'liveactivity';
  priority: 5 | 10;
  expiration: number;
  collapseId?: string;
  json: string;
}
export interface ApnsResponse {
  status: number;
  reason: string;
}
const knownReasons = new Set([
  'Unregistered',
  'BadDeviceToken',
  'DeviceTokenNotForTopic',
  'ExpiredProviderToken',
  'InvalidProviderToken',
  'TooManyRequests',
  'BadTopic',
  'PayloadTooLarge',
  'TopicDisallowed',
  'BadPriority',
  'TooManyProviderTokenUpdates',
  'ServiceUnavailable',
  'InternalServerError',
]);

function sendStream(
  client: http2.ClientHttp2Session,
  jwt: string,
  req: ApnsRequest,
) {
  return new Promise<ApnsResponse>((resolve, reject) => {
    const stream = client.request({
      ':method': 'POST',
      ':path': '/3/device/' + encodeURIComponent(req.token),
      authorization: 'bearer ' + jwt,
      'apns-topic': req.topic,
      'apns-push-type': req.type,
      'apns-priority': String(req.priority),
      'apns-expiration': String(req.expiration),
      ...(req.collapseId ? { 'apns-collapse-id': req.collapseId } : {}),
    });
    let status = 0,
      body = '';
    stream.setTimeout(10000, () => stream.destroy(new Error('stream timeout')));
    stream.on('response', (headers) => {
      status = Number(headers[':status']);
    });
    stream.on('data', (chunk) => {
      if (body.length < 4096) body += chunk;
    });
    stream.on('error', reject);
    stream.once('close', () => reject(new Error('stream closed')));
    stream.once('end', () => {
      let reason = 'HTTP_' + status;
      try {
        const parsed = JSON.parse(body);
        if (knownReasons.has(parsed.reason)) reason = parsed.reason;
      } catch {
        /* Successful APNs responses have no body. */
      }
      resolve({ status, reason });
    });
    stream.end(req.json);
  });
}

export class ApnsHttp2Pool {
  private sessions = new Map<string, Promise<http2.ClientHttp2Session>>();
  private closed = false;
  constructor(
    private dial = connect,
    private sendRequest = sendStream,
  ) {}
  private connection(
    origin: string,
    proxy: URL | null,
    config: ApnsPoolDirectConfig,
  ) {
    const key = [
      origin,
      config.teamId,
      config.keyId,
      sha256Short(proxy?.href ?? ''),
    ].join('|');
    const current = this.sessions.get(key);
    if (current) return current;
    const forget = () => {
      if (this.sessions.get(key) === pending) this.sessions.delete(key);
    };
    const pending: Promise<http2.ClientHttp2Session> = this.dial(origin, proxy)
      .then((client) => {
        client.once('close', forget);
        client.on('error', () => {
          forget();
          client.destroy();
        });
        client.once('goaway', () => {
          forget();
          client.close();
        });
        client.setTimeout(300000, () => {
          forget();
          client.close();
        });
        if (this.closed) client.destroy();
        return client;
      })
      .catch((error) => {
        forget();
        throw error;
      });
    this.sessions.set(key, pending);
    return pending;
  }
  async send(
    origin: string,
    config: ApnsPoolDirectConfig,
    prepare: () => ApnsRequest | undefined,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<ApnsResponse> {
    const proxy = resolveApnsProxyStrict(origin, env);
    if (proxy.kind === 'invalid') return { status: 0, reason: proxy.reason };
    try {
      for (let attempt = 0; !this.closed; attempt++) {
        const client = await this.connection(
          origin,
          proxy.kind === 'proxy' ? proxy.url : null,
          config,
        );
        if (this.closed) break;
        const jwt = buildApnsJwt(config);
        const req = prepare();
        if (!req) return { status: 0, reason: 'cancelled' };
        const result = await this.sendRequest(client, jwt, req);
        if (attempt === 2 || (result.status !== 429 && result.status < 500))
          return result;
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    } catch {
      // Never forward socket errors, headers, proxy URLs or device tokens.
      return { status: 0, reason: 'transport_error' };
    }
    return { status: 0, reason: 'pool_closed' };
  }
  close() {
    this.closed = true;
    for (const pending of this.sessions.values())
      void pending.then(
        (c) => c.destroy(),
        () => {},
      );
    this.sessions.clear();
  }
}
let shared = new ApnsHttp2Pool();
export function getSharedApnsHttp2Pool() {
  return shared;
}
export function closeApnsHttp2Pool() {
  shared.close();
  shared = new ApnsHttp2Pool();
  jwtCache.clear();
}
