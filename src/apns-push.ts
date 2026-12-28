import fs from 'node:fs';
import crypto from 'node:crypto';
import { getSharedApnsHttp2Pool, type ApnsRequest } from './apns-http2-pool.js';
import {
  effectiveHidePreview,
  getApnsPushSubscription,
  listApnsPushSubscriptions,
  ownedDevice,
  recordDelivery,
  sessionAlive,
  type ApnsPushSubscription,
  type ApnsDevice,
  type ApnsEnvironment,
} from './apns-push-store.js';
export { closeApnsHttp2Pool } from './apns-http2-pool.js';

export type ApnsAlertKind =
  | 'reply'
  | 'error'
  | 'approval'
  | 'question'
  | 'blocked'
  | 'test';

export interface ApnsPushPayload {
  title: string;
  body: string;
  workspaceJid?: string;
  sessionId?: string;
  kind?: ApnsAlertKind | string;
  threadId?: string;
  workItemId?: string;
  expectedVersion?: number;
  workflowTaskId?: string;
  /** Optional explicit badge count (0..999); only emitted when device policy badge_enabled=true. */
  badgeCount?: number;
  /** Optional live badge-count resolver evaluated on every physical write attempt. */
  resolveBadgeCount?: () => number;
  /** Optional caller-supplied synchronous pre-write authorization check (e.g. workspace ACL). */
  authorizeBeforeWrite?: () => boolean;
}

export interface ApnsDirectConfig {
  mode: 'direct';
  keyPem: string;
  keyId: string;
  teamId: string;
  defaultBundleId: string;
  allowedBundleIds?: string[];
  expectedEnvironment?: ApnsEnvironment;
  hidePreview?: boolean;
}

export interface ApnsRelayConfig {
  mode: 'relay';
  relayUrl: string;
  relayToken?: string;
  hidePreview?: boolean;
}

export type ApnsConfig = ApnsDirectConfig | ApnsRelayConfig;

export interface ApnsDeliverySummary {
  attempted: number;
  delivered: number;
  removed: number;
  /** True if at least one successful delivery carried a nonzero badge count. */
  nonzeroBadgeDelivered?: boolean;
}

export const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
export const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
export const APNS_APPROVAL_CATEGORY_V3 = 'HC_WORK_ITEM_APPROVAL_V3';
export const APNS_REDACTED_THREAD_ID = 'hc-redacted';
export const APNS_MAX_PAYLOAD_BYTES = 3900;
export function parseOptionalBool(raw: string | undefined): boolean | null {
  const value = raw?.trim().toLowerCase() ?? '';
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return null;
}

export function resolveGlobalHidePreview(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseOptionalBool(env.APNS_HIDE_PREVIEW) === true;
}

export function isLiveActivityGloballyEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return parseOptionalBool(env.APNS_LIVE_ACTIVITY_ENABLED) !== false;
}

export function resolveAllowedBundleIds(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.APNS_BUNDLE_ID?.trim();
  if (!raw) return ['io.happyclaw.ios'];
  const parsed = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return parsed.length > 0 ? parsed : ['io.happyclaw.ios'];
}

export function resolveExplicitApnsEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ApnsEnvironment | undefined {
  const raw = env.APNS_ENV?.trim().toLowerCase();
  if (raw === 'production' || raw === 'sandbox') return raw;
  return undefined;
}
/** Validate a bundle_id against the resolved server allowlist (default `io.happyclaw.ios`). */
export function isBundleIdAllowedByServer(
  bundleId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveAllowedBundleIds(env).includes(bundleId);
}

function readOptionalSecretFile(filePath: string): string | undefined {
  try {
    const val = fs.readFileSync(filePath, 'utf8').trim();
    return val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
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
        const allowedBundleIds = resolveAllowedBundleIds(env);
        return {
          mode: 'direct',
          keyPem,
          keyId,
          teamId,
          defaultBundleId: allowedBundleIds[0] ?? 'io.happyclaw.ios',
          allowedBundleIds,
          expectedEnvironment: resolveExplicitApnsEnvironment(env),
          hidePreview: hidePreviewOverride ?? false,
        };
      }
    } catch {
      // An explicitly configured relay can still be used.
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
      hidePreview: hidePreviewOverride ?? true,
    };
  }

  return null;
}

export function maskDeviceToken(token: string): string {
  if (token.length < 16) return '***';
  return `${token.slice(0, 8)}…${token.slice(-8)}`;
}

function sha1Hex16(input: string): string {
  return crypto
    .createHash('sha1')
    .update(input, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

/**
 * Strictly <= 64 UTF-8 ASCII bytes `apns-collapse-id` scoped with `accountHash`
 * prefix to avoid cross-account notification collapsing (RFC-0002 §2.2).
 */
export function buildApnsCollapseId(input: {
  kind: 'reply' | 'approval' | 'background' | string;
  accountHash?: string | null;
  chatJid?: string | null;
  workItemId?: string | null;
}): string | undefined {
  const acc8 = (input.accountHash || '00000000')
    .replace(/[^0-9a-f]/gi, '')
    .toLowerCase()
    .slice(0, 8)
    .padEnd(8, '0');
  if (input.kind === 'background') {
    return `w:${acc8}`;
  }
  if (input.kind === 'approval' && input.workItemId) {
    return `a:${acc8}:${sha1Hex16(input.workItemId)}`;
  }
  if (input.chatJid) {
    return `r:${acc8}:${sha1Hex16(input.chatJid)}`;
  }
  return undefined;
}

export function computeAlertExpirationSec(input: {
  kind?: string;
  nowSec: number;
  isPlaintext: boolean;
  fullPreviewLeaseUntilMs?: number | null;
}): number {
  let ttl = 86_400; // default reply: 24h
  if (
    input.kind === 'approval' ||
    input.kind === 'question' ||
    input.kind === 'blocked'
  ) {
    ttl = 21_600; // 6h
  } else if (input.kind === 'background') {
    ttl = 1_800; // 30m
  } else if (input.kind === 'test') {
    ttl = 300;
  }
  const defaultExp = input.nowSec + ttl;
  if (
    input.isPlaintext &&
    typeof input.fullPreviewLeaseUntilMs === 'number' &&
    Number.isFinite(input.fullPreviewLeaseUntilMs)
  ) {
    return Math.min(
      defaultExp,
      Math.floor(input.fullPreviewLeaseUntilMs / 1000),
    );
  }
  return defaultExp;
}

function truncateUtf8(str: string, maxBytes: number): string {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const chars = Array.from(str);
  let out = '';
  for (const ch of chars) {
    const next = out + ch;
    if (Buffer.byteLength(next + '…', 'utf8') > maxBytes) break;
    out = next;
  }
  return out + '…';
}

export interface BuildApnsBodyOptions {
  hidePreview?: boolean;
  timeSensitiveEnabled?: boolean;
  badgeEnabled?: boolean;
  badgeCount?: number;
  approvalActionsV3?: boolean;
  accountHash?: string;
}

export function buildApnsBody(
  payload: ApnsPushPayload,
  options?: BuildApnsBodyOptions,
): Record<string, unknown> {
  const suppressPreview =
    Boolean(options?.hidePreview) && payload.kind !== 'test';
  const alertTitle = suppressPreview ? 'HappyClaw' : payload.title;
  const alertBody = suppressPreview
    ? payload.kind === 'error'
      ? '任务执行失败'
      : payload.kind === 'approval' ||
          payload.kind === 'question' ||
          payload.kind === 'blocked'
        ? '有任务需要查看'
        : '收到一条新回复'
    : payload.body;

  const isTimeSensitiveKind =
    payload.kind === 'approval' || payload.kind === 'question';
  const interruptionLevel =
    options?.timeSensitiveEnabled === true && isTimeSensitiveKind
      ? 'time-sensitive'
      : 'active';

  const aps: Record<string, unknown> = {
    alert: {
      title: alertTitle,
      body: alertBody,
    },
    sound: 'default',
    'interruption-level': interruptionLevel,
  };

  if (options?.badgeEnabled === true) {
    const rawBadge = options.badgeCount ?? payload.badgeCount;
    if (typeof rawBadge === 'number' && Number.isFinite(rawBadge)) {
      aps.badge = Math.max(0, Math.min(999, Math.trunc(rawBadge)));
    }
  }

  if (suppressPreview) {
    // Strip sensitive identifiers & route thread to constant redacted bucket.
    aps['thread-id'] = APNS_REDACTED_THREAD_ID;
  } else if (payload.threadId) {
    aps['thread-id'] = payload.threadId;
  }

  const body: Record<string, unknown> = { aps };
  if (payload.kind) body.kind = payload.kind;

  if (!suppressPreview) {
    if (payload.workspaceJid) body.workspaceJid = payload.workspaceJid;
    if (payload.sessionId) body.sessionId = payload.sessionId;
    if (payload.workItemId) body.workItemId = payload.workItemId;
    if (payload.workflowTaskId) body.workflowTaskId = payload.workflowTaskId;

    // Independent V3 approval category ONLY when kind === 'approval',
    // device supports versioned work item actions, plaintext is allowed,
    // and all required approval context is present.
    if (
      payload.kind === 'approval' &&
      options?.approvalActionsV3 === true &&
      payload.workItemId &&
      typeof payload.expectedVersion === 'number' &&
      Number.isSafeInteger(payload.expectedVersion) &&
      payload.expectedVersion >= 1 &&
      options.accountHash
    ) {
      aps.category = APNS_APPROVAL_CATEGORY_V3;
      body.accountHash = options.accountHash;
      body.workItemId = payload.workItemId;
      body.expectedVersion = payload.expectedVersion;
    }
  }

  // Enforce <= 3900 B UTF-8 ceiling by trimming alert.body if necessary.
  let encoded = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (encoded > APNS_MAX_PAYLOAD_BYTES) {
    const alertObj = aps.alert as { title: string; body: string };
    const excess = encoded - APNS_MAX_PAYLOAD_BYTES;
    const targetBodyBytes = Math.max(
      16,
      Buffer.byteLength(alertObj.body, 'utf8') - excess - 16,
    );
    alertObj.body = truncateUtf8(alertObj.body, targetBodyBytes);
    encoded = Buffer.byteLength(JSON.stringify(body), 'utf8');
    if (encoded > APNS_MAX_PAYLOAD_BYTES) {
      alertObj.title = truncateUtf8(alertObj.title, 64);
      alertObj.body = truncateUtf8(alertObj.body, 64);
    }
  }

  return body;
}

export function buildApnsBackgroundBody(input: {
  accountHash: string;
  syncRev: number;
}): Record<string, unknown> {
  return {
    aps: {
      'content-available': 1,
    },
    hcBackgroundSync: 'widgets',
    accountHash: input.accountHash,
    syncRev: input.syncRev,
  };
}

export function getApnsStatus(env = process.env) {
  const config = resolveApnsConfig(env);
  return {
    mode: config?.mode ?? 'unconfigured',
    available: !!config,
    hidePreview: config?.hidePreview ?? resolveGlobalHidePreview(env),
  };
}
export function apnsOrigin(environment: ApnsEnvironment) {
  return environment === 'sandbox'
    ? APNS_SANDBOX_ORIGIN
    : APNS_PRODUCTION_ORIGIN;
}
export function allowedTarget(
  target: Pick<ApnsDevice, 'bundle_id' | 'environment'>,
  env = process.env,
) {
  const expected = resolveExplicitApnsEnvironment(env);
  return (
    isBundleIdAllowedByServer(target.bundle_id, env) &&
    (!expected || expected === target.environment)
  );
}

async function relay(
  config: ApnsRelayConfig,
  sub: ApnsPushSubscription,
  req: ApnsRequest,
) {
  try {
    const response = await fetch(config.relayUrl, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        ...(config.relayToken
          ? { Authorization: 'Bearer ' + config.relayToken }
          : {}),
      },
      body: JSON.stringify({
        device_token: sub.device_token,
        bundle_id: sub.bundle_id,
        environment: sub.environment,
        payload: JSON.parse(req.json),
      }),
    });
    if (response.ok) return { status: 200, reason: '' };
    const error = (await response.json().catch(() => null)) as {
      reason?: string;
    } | null;
    return {
      status: response.status,
      reason:
        response.status === 410 && error?.reason === 'Unregistered'
          ? 'Unregistered'
          : 'relay_error',
    };
  } catch {
    return { status: 0, reason: 'transport_error' };
  }
}

export async function deliverApnsToUser(
  user: string,
  payload: ApnsPushPayload,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ApnsDeliverySummary> {
  const config = resolveApnsConfig(env);
  const summary: ApnsDeliverySummary = {
    attempted: 0,
    delivered: 0,
    removed: 0,
  };
  if (!config) return summary;
  await Promise.all(
    listApnsPushSubscriptions(user).map(async (sub) => {
      if (!allowedTarget(sub, env)) return;
      const token = sub.device_token;
      const session = sub.session_id;
      let started = Date.now(),
        badge = 0;
      function prepare(): ApnsRequest | undefined {
        started = Date.now();
        const live = getApnsPushSubscription(token);
        if (
          !live ||
          live.user_id !== user ||
          live.session_id !== session ||
          live.created_at !== sub.created_at ||
          live.device_id !== sub.device_id ||
          live.bundle_id !== sub.bundle_id ||
          live.environment !== sub.environment ||
          !allowedTarget(live, env) ||
          !sessionAlive(user, session) ||
          payload.authorizeBeforeWrite?.() === false
        )
          return;
        const d = sub.device_id
          ? ownedDevice(user, session, sub.device_id)
          : undefined;
        if (sub.device_id && !d) return;
        // The relay has no expiration contract for leased content.
        const hide =
          config?.mode === 'relay' ||
          effectiveHidePreview(d, resolveGlobalHidePreview(env), started);
        const body = buildApnsBody(payload, {
          hidePreview: hide,
          badgeEnabled: config?.mode === 'direct' && d?.badge_enabled === 1,
          badgeCount: payload.resolveBadgeCount?.() ?? payload.badgeCount,
          timeSensitiveEnabled: d?.time_sensitive_enabled === 1,
          accountHash: d?.account_hash,
          approvalActionsV3: d?.approval_actions_v3 === 1,
        });
        badge = Number((body.aps as { badge?: number }).badge ?? 0);
        const json = JSON.stringify(body);
        if (Buffer.byteLength(json) > APNS_MAX_PAYLOAD_BYTES) return;
        return {
          token,
          topic: sub.bundle_id,
          type: 'alert',
          priority: 10,
          json,
          collapseId: buildApnsCollapseId({
            kind: payload.kind ?? 'reply',
            accountHash: d?.account_hash,
            chatJid: payload.workspaceJid,
            workItemId: payload.workItemId,
          }),
          expiration: computeAlertExpirationSec({
            kind: payload.kind,
            nowSec: Math.floor(started / 1000),
            isPlaintext: !hide,
            fullPreviewLeaseUntilMs: d?.full_preview_lease_until_ms,
          }),
        };
      }
      const initial = prepare();
      if (!initial) return;
      summary.attempted++;
      const result =
        config.mode === 'relay'
          ? await relay(config, sub, initial)
          : await getSharedApnsHttp2Pool().send(
              apnsOrigin(sub.environment),
              config,
              prepare,
              env,
            );
      if (result.status === 200) {
        summary.delivered++;
        if (badge > 0) summary.nonzeroBadgeDelivered = true;
      }
      if (
        result.status &&
        recordDelivery(sub, result.status, result.reason, started)
      )
        summary.removed++;
    }),
  );
  return summary;
}

// Widget refresh and badge clearing use the same live subscription guard.
export async function sendWidgetSync(
  sub: ApnsPushSubscription,
  clearBadge: boolean,
  allowed: () => boolean,
) {
  const config = resolveApnsConfig();
  if (config?.mode !== 'direct' || !allowedTarget(sub) || !sub.device_id)
    return false;
  const result = await getSharedApnsHttp2Pool().send(
    apnsOrigin(sub.environment),
    config,
    () => {
      const current = getApnsPushSubscription(sub.device_token);
      const d = ownedDevice(sub.user_id, sub.session_id, sub.device_id!);
      if (
        !d ||
        current?.device_id !== d.device_id ||
        current.session_id !== d.session_id ||
        !allowed()
      )
        return;
      const body = buildApnsBackgroundBody({
        accountHash: d.account_hash,
        syncRev: Date.now(),
      });
      if (clearBadge) body.aps = { badge: 0 };
      return {
        token: sub.device_token,
        topic: sub.bundle_id,
        type: clearBadge ? 'alert' : 'background',
        priority: 5,
        expiration: Math.floor(Date.now() / 1000) + 1800,
        json: JSON.stringify(body),
        collapseId: buildApnsCollapseId({
          kind: 'background',
          accountHash: d.account_hash,
        }),
      };
    },
  );
  return result.status === 200;
}
