/**
 * Native iOS / macOS APNs push delivery (zero external dependencies).
 *
 * Implements RFC-0002 §2.1, §2.2, §2.4:
 * - Direct Apple APNs HTTP/2 via persistent connection pool (`apns-http2-pool.ts`);
 * - Stateless Relay compatibility mode (strict HTTP 410 + structured JSON
 *   `reason === 'Unregistered'` cleanup, pre-send DB verification);
 * - Decoupled `resolveGlobalHidePreview(env)` using `parseOptionalBool` so
 *   `APNS_HIDE_PREVIEW=true` is accurately reported even when no push transport
 *   is configured;
 * - Best-practice APNs headers (`apns-id`, `apns-topic`, `apns-push-type`,
 *   `apns-priority`, `apns-collapse-id`, `apns-expiration`), `interruption-level`,
 *   `badge`, `HC_WORK_ITEM_APPROVAL_V2` with self-contained HMAC `approvalToken`,
 *   and `background` silent widget sync payload;
 * - Independent config verification + NULL-safe 3-strike `BadDeviceToken`
 *   protection + 5m rolling circuit breaker.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';

import {
  closeSharedApnsHttp2Pool,
  getSharedApnsHttp2Pool,
  openSanitizedConnectTunnel,
  resolveApnsProxyStrict,
  type ApnsDeliveryState,
  type ApnsHttp2Pool,
  type ApnsPriorityClass,
} from './apns-http2-pool.js';
import {
  getDevicePolicy,
  isDeviceInForeground,
  isTokenRedactedAfterDowngrade,
  signApprovalToken,
  verifyDeviceBindingForDelivery,
  type ApnsDevicePolicyRow,
} from './apns-live-activity-store.js';
import { getRolloutRole } from './rollout.js';
import {
  deleteApnsPushSubscriptionOnUnregistered,
  getApnsPushSubscription,
  isUserSessionAlive,
  listApnsPushSubscriptions,
  markApnsPushSuccess,
  recordApnsBadDeviceToken,
  recordApnsSubscriptionDiagnosticError,
  type ApnsEnvironment,
  type ApnsPushSubscription,
} from './apns-push-store.js';
import { logger } from './logger.js';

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

export interface ApnsSendResult {
  ok: boolean;
  gone?: boolean;
  deliveryState?: ApnsDeliveryState;
  statusCode?: number;
  reason?: string;
  apnsId?: string;
  apnsTimestampMs?: number;
  retryAfterMs?: number;
  attemptStartedAtMs?: number;
  /** Actual badge count emitted on the physical wire (when `badge_enabled` is true). */
  deliveredBadgeCount?: number;
}

export interface ApnsDeliverySummary {
  attempted: number;
  delivered: number;
  removed: number;
  /** True if at least one successful delivery carried a nonzero badge count. */
  nonzeroBadgeDelivered?: boolean;
}

export const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
export const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
export const APNS_APPROVAL_CATEGORY_V2 = 'HC_WORK_ITEM_APPROVAL_V2';
export const APNS_REDACTED_THREAD_ID = 'hc-redacted';
export const APNS_MAX_PAYLOAD_BYTES = 3900;

const APNS_REQUEST_TIMEOUT_MS = 10_000;
const APNS_JWT_TTL_SECONDS = 50 * 60;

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

export function parseOptionalBool(raw: string | undefined): boolean | null {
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

/**
 * Decoupled global preview privacy setting (RFC-0002 §2.4):
 * strictly independent of `resolveApnsConfig(env)` so explicit `APNS_HIDE_PREVIEW`
 * truthy values (`1`/`true`/`yes`/`on`, case-insensitive & trimmed) are NEVER
 * masked as `false` when no push transport is configured or `.p8` is unreadable.
 */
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

export const ALLOWED_APNS_REASON_CODES: ReadonlySet<string> = new Set([
  'BadCollapseId',
  'BadDeviceToken',
  'BadExpirationDate',
  'BadMessageId',
  'BadPriority',
  'BadTopic',
  'DeviceTokenNotForTopic',
  'DuplicateHeaders',
  'IdleTimeout',
  'InvalidPushType',
  'MissingDeviceToken',
  'MissingTopic',
  'PayloadEmpty',
  'TopicDisallowed',
  'BadCertificate',
  'BadCertificateEnvironment',
  'ExpiredProviderToken',
  'Forbidden',
  'InvalidProviderToken',
  'MissingProviderToken',
  'BadPath',
  'MethodNotAllowed',
  'ExpiredToken',
  'Unregistered',
  'PayloadTooLarge',
  'TooManyProviderTokenUpdates',
  'TooManyRequests',
  'InternalServerError',
  'ServiceUnavailable',
  'Shutdown',
]);

/**
 * Verify subscription `(environment, bundle_id)` against independent explicit
 * server configuration before permitting `BadDeviceToken` 3-strike counting
 * (RFC-0002 §2.1(5)). Fails CLOSED unless BOTH `APNS_ENV` (valid explicit
 * environment) and `APNS_BUNDLE_ID` (explicit bundle allowlist) are set and match!
 */
export function matchesIndependentApnsConfig(
  subscription: Pick<ApnsPushSubscription, 'environment' | 'bundle_id'>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const explicitEnv = resolveExplicitApnsEnvironment(env);
  if (!explicitEnv || subscription.environment !== explicitEnv) {
    return false;
  }
  const explicitBundles = env.APNS_BUNDLE_ID?.trim();
  if (!explicitBundles) {
    return false;
  }
  const parsedExplicit = explicitBundles
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parsedExplicit.length === 0) {
    return false;
  }
  return parsedExplicit.includes(subscription.bundle_id);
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

export function closeApnsHttp2Pool(): void {
  closeSharedApnsHttp2Pool();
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
      hidePreview: hidePreviewOverride ?? true,
    };
  }

  return null;
}

export function getApnsStatus(env: NodeJS.ProcessEnv = process.env): {
  available: boolean;
  mode: 'direct' | 'relay' | 'unconfigured';
  hidePreview: boolean;
  liveActivitySupported: boolean;
} {
  const globalHidePreview = resolveGlobalHidePreview(env);
  const cfg = resolveApnsConfig(env);
  if (!cfg) {
    return {
      available: false,
      mode: 'unconfigured',
      hidePreview: globalHidePreview,
      liveActivitySupported: false,
    };
  }
  return {
    available: true,
    mode: cfg.mode,
    hidePreview: globalHidePreview || (cfg.hidePreview ?? cfg.mode === 'relay'),
    liveActivitySupported:
      cfg.mode === 'direct' && isLiveActivityGloballyEnabled(env),
  };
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
  supportsVersionedWorkItemActions?: boolean;
  accountHash?: string;
  bindingTag?: string;
  approvalToken?: string;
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

    // Independent V2 approval category ONLY when kind === 'approval',
    // device supports versioned work item actions, plaintext is allowed,
    // and all required approval context is present.
    if (
      payload.kind === 'approval' &&
      options?.supportsVersionedWorkItemActions === true &&
      payload.workItemId &&
      typeof payload.expectedVersion === 'number' &&
      options.accountHash &&
      options.bindingTag &&
      options.approvalToken
    ) {
      aps.category = APNS_APPROVAL_CATEGORY_V2;
      body.accountHash = options.accountHash;
      body.bindingTag = options.bindingTag;
      body.workItemId = payload.workItemId;
      body.expectedVersion = payload.expectedVersion;
      body.approvalToken = options.approvalToken;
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

export function resolveApnsProxyUrl(
  targetOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): URL | null {
  const res = resolveApnsProxyStrict(targetOrigin, env);
  return res.kind === 'proxy' ? res.url : null;
}

export function openHttpConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<net.Socket> {
  return openSanitizedConnectTunnel(
    proxyUrl,
    targetHost,
    targetPort,
    timeoutMs,
  );
}

function resolvePriorityClass(payload: ApnsPushPayload): ApnsPriorityClass {
  if (payload.kind === 'approval') return 'P0';
  if (payload.kind === 'question') return 'P1';
  return 'P2';
}

function resolveEffectiveTopic(
  subscription: ApnsPushSubscription,
  config: ApnsDirectConfig,
): string {
  const requested = subscription.bundle_id || config.defaultBundleId;
  if (
    config.allowedBundleIds &&
    config.allowedBundleIds.length > 0 &&
    !config.allowedBundleIds.includes(requested)
  ) {
    return config.defaultBundleId;
  }
  return requested;
}

/**
 * True when a token carries a permanent APNs diagnostic quarantine reason
 * (`DeviceTokenNotForTopic` or non-standard `400:Unregistered`) that must
 * exclude the registration from delivery until explicitly corrected.
 */
export function isPermanentApnsQuarantineReason(
  reason: string | null | undefined,
): boolean {
  if (!reason) return false;
  return (
    reason.includes('DeviceTokenNotForTopic') || reason === '400:Unregistered'
  );
}

function verifySubscriptionBeforeSend(
  subscription: ApnsPushSubscription,
  config: ApnsConfig,
  env: NodeJS.ProcessEnv,
  nowMs: number,
):
  | {
      valid: false;
      reason: string;
    }
  | {
      valid: true;
      hidePreview: boolean;
      policy: ApnsDevicePolicyRow | null;
      fullPreviewLeaseUntilMs: number | null;
    } {
  const globalHide = resolveGlobalHidePreview(env);
  const currentSub = getApnsPushSubscription(subscription.device_token);
  if (!currentSub) {
    return { valid: false, reason: 'subscription_missing_before_send' };
  }
  if (
    currentSub.user_id !== subscription.user_id ||
    currentSub.session_id !== subscription.session_id ||
    currentSub.binding_id !== subscription.binding_id ||
    currentSub.registration_id !== subscription.registration_id ||
    currentSub.bundle_id !== subscription.bundle_id ||
    currentSub.environment !== subscription.environment
  ) {
    return { valid: false, reason: 'subscription_changed_before_send' };
  }
  if (isPermanentApnsQuarantineReason(currentSub.last_error_reason)) {
    return { valid: false, reason: 'token_permanently_quarantined' };
  }

  if (subscription.device_id && subscription.binding_id) {
    const bindingCheck = verifyDeviceBindingForDelivery({
      deviceId: subscription.device_id,
      bindingId: subscription.binding_id,
      userId: subscription.user_id,
      sessionId: subscription.session_id,
      nowMs,
    });
    if (!bindingCheck.valid || !bindingCheck.policy) {
      return { valid: false, reason: 'binding_invalid_before_send' };
    }
    const policy = bindingCheck.policy;
    const leaseValid =
      policy.privacy_mode === 'full' &&
      policy.full_preview_lease_until_ms !== null &&
      policy.full_preview_lease_until_ms - nowMs >= 1000;
    const hidePreview =
      globalHide ||
      Boolean(config.hidePreview) ||
      policy.privacy_mode !== 'full' ||
      !leaseValid;
    return {
      valid: true,
      hidePreview,
      policy,
      fullPreviewLeaseUntilMs: leaseValid
        ? policy.full_preview_lease_until_ms
        : null,
    };
  }

  // Legacy unbound subscription still MUST have a live, unexpired session!
  if (
    !isUserSessionAlive(subscription.user_id, subscription.session_id, nowMs)
  ) {
    return { valid: false, reason: 'session_invalid_before_send' };
  }

  // Subscriptions that survived a v98 -> v97 downgrade and re-upgrade remain
  // quarantined in `apns_reupgrade_redacted_cutoff_ms` even across legacy
  // `/register` confirmations until they explicitly bind under v98!
  const forceRedactedAfterDowngrade = isTokenRedactedAfterDowngrade(
    subscription.device_token,
  );

  const policy = subscription.device_id
    ? (getDevicePolicy(subscription.device_id) ?? null)
    : null;
  const hidePreview =
    globalHide ||
    forceRedactedAfterDowngrade ||
    (config.hidePreview ?? config.mode === 'relay');
  return {
    valid: true,
    hidePreview,
    policy,
    fullPreviewLeaseUntilMs: null,
  };
}

export async function sendApnsDirect(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsDirectConfig,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    pool?: ApnsHttp2Pool;
    nowMs?: () => number;
    skipDbVerify?: boolean;
  },
): Promise<ApnsSendResult> {
  const pool = options?.pool ?? getSharedApnsHttp2Pool();
  const nowFn = options?.nowMs ?? (() => Date.now());
  const origin =
    subscription.environment === 'sandbox'
      ? APNS_SANDBOX_ORIGIN
      : APNS_PRODUCTION_ORIGIN;
  const topic = resolveEffectiveTopic(subscription, config);
  const apnsId = crypto.randomUUID();
  let lastBuiltBadgeCount: number | undefined;

  const buildPayloadAndHeaders = (
    nowMs: number,
  ):
    | { ok: false; reason: string }
    | { ok: true; headers: Record<string, string>; bodyBytes: Buffer } => {
    const nowSec = Math.floor(nowMs / 1000);
    let hidePreview =
      resolveGlobalHidePreview(env) || Boolean(config.hidePreview);
    let policy: ApnsDevicePolicyRow | null = null;
    let leaseUntilMs: number | null = null;

    if (payload.authorizeBeforeWrite && !payload.authorizeBeforeWrite()) {
      return { ok: false, reason: 'workspace_authorization_revoked' };
    }
    if (!options?.skipDbVerify) {
      const check = verifySubscriptionBeforeSend(
        subscription,
        config,
        env,
        nowMs,
      );
      if (!check.valid) return { ok: false, reason: check.reason };
      hidePreview = check.hidePreview;
      policy = check.policy;
      leaseUntilMs = check.fullPreviewLeaseUntilMs;
    }

    const isPlaintext = !hidePreview && payload.kind !== 'test';
    const expirationSec = computeAlertExpirationSec({
      kind: payload.kind,
      nowSec,
      isPlaintext,
      fullPreviewLeaseUntilMs: leaseUntilMs,
    });
    // If plaintext lease already expired before write, immediately re-encode redacted!
    const effectiveHidePreview =
      hidePreview || (isPlaintext && expirationSec <= nowSec);
    const effectiveExp = effectiveHidePreview
      ? computeAlertExpirationSec({
          kind: payload.kind,
          nowSec,
          isPlaintext: false,
        })
      : expirationSec;

    let approvalToken: string | undefined;
    if (
      payload.kind === 'approval' &&
      !effectiveHidePreview &&
      policy &&
      policy.supports_versioned_work_item_actions === 1 &&
      payload.workItemId &&
      typeof payload.expectedVersion === 'number' &&
      leaseUntilMs !== null
    ) {
      const tokenExp = Math.min(
        nowSec + 21_600,
        Math.floor(leaseUntilMs / 1000),
      );
      if (tokenExp > nowSec) {
        approvalToken = signApprovalToken({
          accountHash: policy.account_hash,
          bindingId: policy.binding_id,
          deviceId: policy.device_id,
          expiresAtSec: tokenExp,
          userId: subscription.user_id,
          expectedVersion: payload.expectedVersion,
          workItemId: payload.workItemId,
        });
      }
    }

    const liveBadgeCount = payload.resolveBadgeCount
      ? payload.resolveBadgeCount()
      : payload.badgeCount;
    const badgeEnabled = policy ? policy.badge_enabled === 1 : false;
    lastBuiltBadgeCount =
      badgeEnabled && typeof liveBadgeCount === 'number'
        ? Math.max(0, Math.min(999, Math.floor(liveBadgeCount)))
        : undefined;

    const bodyObj = buildApnsBody(payload, {
      hidePreview: effectiveHidePreview,
      timeSensitiveEnabled: policy?.time_sensitive_enabled === 1,
      badgeEnabled,
      badgeCount: liveBadgeCount,
      supportsVersionedWorkItemActions:
        policy?.supports_versioned_work_item_actions === 1,
      accountHash: policy?.account_hash,
      bindingTag: policy?.binding_tag,
      approvalToken,
    });
    const bodyBytes = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    if (bodyBytes.length > APNS_MAX_PAYLOAD_BYTES) {
      return { ok: false, reason: 'payload_too_large' };
    }

    const headers: Record<string, string> = {
      'apns-id': apnsId,
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(effectiveExp),
    };
    const collapseId = buildApnsCollapseId({
      kind: payload.kind ?? 'reply',
      accountHash: policy?.account_hash,
      chatJid: payload.workspaceJid ?? payload.threadId,
      workItemId: payload.workItemId,
    });
    if (collapseId) {
      headers['apns-collapse-id'] = collapseId;
    }
    return { ok: true, headers, bodyBytes };
  };

  const initial = buildPayloadAndHeaders(nowFn());
  if (!initial.ok) {
    return {
      ok: false,
      deliveryState: 'not_sent',
      reason: initial.reason,
      attemptStartedAtMs: nowFn(),
    };
  }

  const res = await pool.send({
    origin,
    deviceToken: subscription.device_token,
    headers: initial.headers,
    bodyBytes: initial.bodyBytes,
    priorityClass: resolvePriorityClass(payload),
    config,
    env,
    beforeWrite: options?.skipDbVerify
      ? undefined
      : () => buildPayloadAndHeaders(nowFn()),
  });

  const gone = res.statusCode === 410 && res.reason === 'Unregistered';
  return {
    ok: res.ok,
    gone,
    deliveryState: res.deliveryState,
    statusCode: res.statusCode,
    reason: res.reason,
    apnsId: res.apnsId ?? apnsId,
    apnsTimestampMs: res.apnsTimestampMs,
    retryAfterMs: res.retryAfterMs,
    attemptStartedAtMs: res.attemptStartedAtMs,
    deliveredBadgeCount: res.ok ? lastBuiltBadgeCount : undefined,
  };
}

/**
 * Send a silent background widget sync push via Direct HTTP/2 pool.
 * `apns-push-type: background`, `apns-priority: 5`, `aps: { content-available: 1 }`.
 */
export async function sendApnsBackgroundSyncDirect(
  subscription: ApnsPushSubscription,
  input: { accountHash: string; syncRev: number },
  config: ApnsDirectConfig,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    pool?: ApnsHttp2Pool;
    nowMs?: () => number;
    skipDbVerify?: boolean;
  },
): Promise<ApnsSendResult> {
  const pool = options?.pool ?? getSharedApnsHttp2Pool();
  const nowFn = options?.nowMs ?? (() => Date.now());
  const nowMs = nowFn();
  const nowSec = Math.floor(nowMs / 1000);
  const origin =
    subscription.environment === 'sandbox'
      ? APNS_SANDBOX_ORIGIN
      : APNS_PRODUCTION_ORIGIN;
  const topic = resolveEffectiveTopic(subscription, config);
  const apnsId = crypto.randomUUID();
  const bodyBytes = Buffer.from(
    JSON.stringify(buildApnsBackgroundBody(input)),
    'utf8',
  );
  const headers: Record<string, string> = {
    'apns-id': apnsId,
    'apns-topic': topic,
    'apns-push-type': 'background',
    'apns-priority': '5',
    'apns-expiration': String(nowSec + 1800),
  };
  const collapseId = buildApnsCollapseId({
    kind: 'background',
    accountHash: input.accountHash,
  });
  if (collapseId) headers['apns-collapse-id'] = collapseId;

  const res = await pool.send({
    origin,
    deviceToken: subscription.device_token,
    headers,
    bodyBytes,
    priorityClass: 'P3',
    coalesceKey: `bg:${subscription.device_id ?? subscription.device_token}`,
    config,
    env,
    beforeWrite: options?.skipDbVerify
      ? undefined
      : () => {
          if (getRolloutRole() === 'draining') {
            return { ok: false, reason: 'rollout_draining' };
          }
          const writeNowMs = nowFn();
          if (
            subscription.device_id &&
            subscription.binding_id &&
            isDeviceInForeground(
              subscription.device_id,
              subscription.binding_id,
              writeNowMs,
            )
          ) {
            return { ok: false, reason: 'device_in_foreground' };
          }
          const check = verifySubscriptionBeforeSend(
            subscription,
            config,
            env,
            writeNowMs,
          );
          if (!check.valid) return { ok: false, reason: check.reason };
          return { ok: true };
        },
  });

  return {
    ok: res.ok,
    gone: res.statusCode === 410 && res.reason === 'Unregistered',
    deliveryState: res.deliveryState,
    statusCode: res.statusCode,
    reason: res.reason,
    apnsId: res.apnsId ?? apnsId,
    apnsTimestampMs: res.apnsTimestampMs,
    retryAfterMs: res.retryAfterMs,
    attemptStartedAtMs: res.attemptStartedAtMs,
  };
}

/**
 * Send an explicit badge=0 update (using `apns-push-type: alert`, priority 5,
 * NEVER on a `background` payload) to badge-enabled devices when the user's
 * last actionable item is resolved.
 */
export interface ApnsBadgeZeroResult {
  configured: boolean;
  eligible: number;
  delivered: number;
  removedOrQuarantined: number;
  failed: number;
}

export async function deliverApnsBadgeZeroToUser(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    pool?: ApnsHttp2Pool;
    nowMs?: () => number;
    verifyZeroActionable?: () => boolean;
  },
): Promise<ApnsBadgeZeroResult> {
  const cfg = resolveApnsConfig(env);
  if (!cfg || cfg.mode !== 'direct') {
    return {
      configured: false,
      eligible: 0,
      delivered: 0,
      removedOrQuarantined: 0,
      failed: 0,
    };
  }
  if (options?.verifyZeroActionable && !options.verifyZeroActionable()) {
    return {
      configured: true,
      eligible: 0,
      delivered: 0,
      removedOrQuarantined: 0,
      failed: 0,
    };
  }
  const subs = listApnsPushSubscriptions(userId);
  if (subs.length === 0) {
    return {
      configured: true,
      eligible: 0,
      delivered: 0,
      removedOrQuarantined: 0,
      failed: 0,
    };
  }
  const pool = options?.pool ?? getSharedApnsHttp2Pool();
  const nowFn = options?.nowMs ?? (() => Date.now());
  const nowMs = nowFn();
  const nowSec = Math.floor(nowMs / 1000);
  const bodyBytes = Buffer.from(JSON.stringify({ aps: { badge: 0 } }), 'utf8');

  const summary: ApnsBadgeZeroResult = {
    configured: true,
    eligible: 0,
    delivered: 0,
    removedOrQuarantined: 0,
    failed: 0,
  };

  await Promise.all(
    subs.map(async (sub) => {
      if (!sub.device_id || !sub.binding_id) return;
      const check = verifySubscriptionBeforeSend(sub, cfg, env, nowMs);
      if (!check.valid || !check.policy || check.policy.badge_enabled !== 1) {
        return;
      }
      summary.eligible += 1;
      const expectedConfig = {
        bundleId: sub.bundle_id,
        environment: sub.environment,
      };
      const origin =
        sub.environment === 'sandbox'
          ? APNS_SANDBOX_ORIGIN
          : APNS_PRODUCTION_ORIGIN;
      const topic = resolveEffectiveTopic(sub, cfg);
      const res = await pool.send({
        origin,
        deviceToken: sub.device_token,
        headers: {
          'apns-id': crypto.randomUUID(),
          'apns-topic': topic,
          'apns-push-type': 'alert',
          'apns-priority': '5',
          'apns-expiration': String(nowSec + 1800),
        },
        bodyBytes,
        priorityClass: 'P3',
        coalesceKey: `badge0:${sub.device_id}`,
        config: cfg,
        env,
        beforeWrite: () => {
          if (
            options?.verifyZeroActionable &&
            !options.verifyZeroActionable()
          ) {
            return { ok: false, reason: 'actionable_count_no_longer_zero' };
          }
          const fresh = verifySubscriptionBeforeSend(sub, cfg, env, nowFn());
          if (
            !fresh.valid ||
            !fresh.policy ||
            fresh.policy.badge_enabled !== 1
          ) {
            return { ok: false, reason: 'badge_disabled_or_unbound' };
          }
          return { ok: true };
        },
      });
      if (res.ok) {
        summary.delivered += 1;
        markApnsPushSuccess(sub.device_token, sub.registration_id, nowFn());
        return;
      }
      if (res.statusCode === 410 && res.reason === 'Unregistered') {
        const deleted = deleteApnsPushSubscriptionOnUnregistered(
          sub.device_token,
          sub.registration_id,
          res.apnsTimestampMs,
        );
        if (deleted > 0) {
          summary.removedOrQuarantined += 1;
        } else {
          // Guarded 410 timestamp predated reconfirmation: subscription is still
          // live and did NOT receive badge=0 → keep retry eligibility!
          summary.failed += 1;
        }
        return;
      }
      if (res.statusCode === 400 && res.reason === 'BadDeviceToken') {
        const feedbackNow = nowFn();
        const configMatches = matchesIndependentApnsConfig(sub, env);
        const breakerOpen = pool.badTokenBreaker.isOpen(feedbackNow);
        if (configMatches && !breakerOpen) {
          const badRes = recordApnsBadDeviceToken(
            sub.device_token,
            sub.registration_id,
            res.attemptStartedAtMs,
            expectedConfig,
          );
          if (badRes.removed) summary.removedOrQuarantined += 1;
          else summary.failed += 1;
        } else {
          recordApnsSubscriptionDiagnosticError(
            sub.device_token,
            sub.registration_id,
            breakerOpen
              ? 'BadDeviceToken_circuit_open'
              : 'BadDeviceToken_config_mismatch',
            expectedConfig,
          );
          summary.failed += 1;
        }
        return;
      }
      if (
        res.reason === 'DeviceTokenNotForTopic' ||
        (res.statusCode === 400 && res.reason === 'Unregistered')
      ) {
        recordApnsSubscriptionDiagnosticError(
          sub.device_token,
          sub.registration_id,
          `${res.statusCode ?? 0}:${res.reason}`,
          expectedConfig,
        );
        summary.removedOrQuarantined += 1;
        return;
      }
      if (
        res.reason === 'badge_disabled_or_unbound' ||
        res.reason === 'actionable_count_no_longer_zero'
      ) {
        return;
      }
      summary.failed += 1;
    }),
  );

  return summary;
}

export async function sendApnsViaRelay(
  subscription: ApnsPushSubscription,
  payload: ApnsPushPayload,
  config: ApnsRelayConfig,
  fetchImpl: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
  options?: { skipDbVerify?: boolean; nowMs?: () => number },
): Promise<ApnsSendResult> {
  const nowFn = options?.nowMs ?? (() => Date.now());
  const attemptStartedAtMs = nowFn();

  let hidePreview =
    resolveGlobalHidePreview(env) || (config.hidePreview ?? true);
  if (payload.authorizeBeforeWrite && !payload.authorizeBeforeWrite()) {
    return {
      ok: false,
      deliveryState: 'not_sent',
      reason: 'workspace_authorization_revoked',
      attemptStartedAtMs,
    };
  }
  if (!options?.skipDbVerify) {
    const check = verifySubscriptionBeforeSend(
      subscription,
      config,
      env,
      attemptStartedAtMs,
    );
    if (!check.valid) {
      return {
        ok: false,
        deliveryState: 'not_sent',
        reason: check.reason,
        attemptStartedAtMs,
      };
    }
    // Bound devices carry explicit plaintext lease deadlines that stateless
    // third-party Relays cannot enforce via APNs `apns-expiration`; fail closed
    // to redacted over Relay so expired plaintext can never be retained/delivered.
    hidePreview =
      subscription.device_id && subscription.binding_id
        ? true
        : check.hidePreview;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), APNS_REQUEST_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (config.relayToken) {
      headers.Authorization = `Bearer ${config.relayToken}`;
    }
    // Never issue APNs badge counts over stateless third-party Relay because
    // Relay does not support verified silent badge=0 clearing.
    const res = await fetchImpl(config.relayUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        device_token: subscription.device_token,
        bundle_id: subscription.bundle_id,
        environment: subscription.environment,
        payload: buildApnsBody(payload, {
          hidePreview,
          badgeEnabled: false,
        }),
      }),
    });
    if (res.ok) {
      return {
        ok: true,
        deliveryState: 'accepted',
        statusCode: res.status,
        attemptStartedAtMs,
      };
    }
    const text = await res.text().catch(() => '');
    // RFC-0002 §2.1(5): Relay deletes ONLY on explicit HTTP 410 + structured JSON
    // `reason === 'Unregistered'`; NEVER on substring `BadDeviceToken` or plain text!
    let parsedReason: string | undefined;
    let parsedTimestampMs: number | undefined;
    try {
      const parsed = JSON.parse(text) as {
        reason?: unknown;
        timestamp?: unknown;
      };
      if (typeof parsed.reason === 'string') parsedReason = parsed.reason;
      if (
        typeof parsed.timestamp === 'number' &&
        Number.isFinite(parsed.timestamp)
      ) {
        parsedTimestampMs = parsed.timestamp;
      }
    } catch {
      // non-JSON relay error body → never treat as confirmed Unregistered
    }
    const gone = res.status === 410 && parsedReason === 'Unregistered';
    // Strictly sanitize reason: only allowlisted APNs reason codes or fixed HTTP class.
    const sanitizedReason =
      parsedReason && ALLOWED_APNS_REASON_CODES.has(parsedReason)
        ? parsedReason
        : `relay_http_${res.status}`;
    return {
      ok: false,
      gone,
      deliveryState: 'rejected',
      statusCode: res.status,
      reason: sanitizedReason,
      apnsTimestampMs: parsedTimestampMs,
      attemptStartedAtMs,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      deliveryState: 'unknown',
      reason: isAbort ? 'relay_timeout' : 'relay_transport_error',
      attemptStartedAtMs,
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
  deleteOnUnregistered?: (
    deviceToken: string,
    registrationId: string,
    apnsTimestampMs?: number | null,
  ) => number;
  /** Legacy test seam fallback when `deleteOnUnregistered` is not overridden. */
  deleteSubscription?: (deviceToken: string) => void;
  recordBadDeviceToken?: (
    deviceToken: string,
    registrationId: string,
    attemptStartedAtMs: number,
    expected?: { bundleId: string; environment: ApnsEnvironment },
  ) => { incremented: boolean; removed: boolean; count: number };
  recordDiagnosticError?: (
    deviceToken: string,
    registrationId: string,
    reason: string,
    expected?: { bundleId: string; environment: ApnsEnvironment },
  ) => void;
  markSuccess: (
    deviceToken: string,
    registrationId?: string,
    nowMs?: number,
  ) => void;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  isBadTokenCircuitOpen?: (nowMs: number) => boolean;
}

const defaultApnsDeps: ApnsDeliveryDeps = {
  resolveConfig: () => resolveApnsConfig(),
  listSubscriptions: listApnsPushSubscriptions,
  sendDirect: sendApnsDirect,
  sendRelay: sendApnsViaRelay,
  deleteOnUnregistered: deleteApnsPushSubscriptionOnUnregistered,
  recordBadDeviceToken: recordApnsBadDeviceToken,
  recordDiagnosticError: recordApnsSubscriptionDiagnosticError,
  markSuccess: markApnsPushSuccess,
  isBadTokenCircuitOpen: (nowMs) =>
    getSharedApnsHttp2Pool().badTokenBreaker.isOpen(nowMs),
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
  const env = deps.env ?? process.env;
  const nowFn = deps.nowMs ?? (() => Date.now());

  const summary: ApnsDeliverySummary = {
    attempted: subscriptions.length,
    delivered: 0,
    removed: 0,
  };

  await Promise.all(
    subscriptions.map(async (sub) => {
      const attemptStartedAtMs = nowFn();
      const result =
        config.mode === 'direct'
          ? await deps.sendDirect(sub, payload, config, env)
          : await deps.sendRelay(sub, payload, config);
      const effectiveAttemptMs =
        result.attemptStartedAtMs ?? attemptStartedAtMs;

      if (result.ok) {
        summary.delivered += 1;
        if ((result.deliveredBadgeCount ?? 0) > 0) {
          summary.nonzeroBadgeDelivered = true;
        }
        deps.markSuccess(sub.device_token, sub.registration_id, nowFn());
        return;
      }

      // Confirmed 410 + structured JSON Unregistered → versioned delete.
      if (result.gone) {
        if (deps.deleteOnUnregistered) {
          const changes = deps.deleteOnUnregistered(
            sub.device_token,
            sub.registration_id,
            result.apnsTimestampMs,
          );
          if (changes > 0) summary.removed += 1;
        } else if (deps.deleteSubscription) {
          deps.deleteSubscription(sub.device_token);
          summary.removed += 1;
        }
        return;
      }

      // Strict 400 + BadDeviceToken → independent config verification + circuit breaker + 3-strike.
      if (
        config.mode === 'direct' &&
        result.statusCode === 400 &&
        result.reason === 'BadDeviceToken'
      ) {
        const configMatches = matchesIndependentApnsConfig(sub, env);
        const breakerOpen = deps.isBadTokenCircuitOpen?.(nowFn()) ?? false;
        if (!configMatches || breakerOpen) {
          logger.warn(
            {
              userId,
              deviceToken: maskDeviceToken(sub.device_token),
              configMatches,
              breakerOpen,
            },
            'APNs BadDeviceToken quarantined (config mismatch or circuit breaker open)',
          );
          deps.recordDiagnosticError?.(
            sub.device_token,
            sub.registration_id,
            breakerOpen
              ? 'BadDeviceToken_circuit_open'
              : 'BadDeviceToken_config_mismatch',
            { bundleId: sub.bundle_id, environment: sub.environment },
          );
          return;
        }
        const badRes = (deps.recordBadDeviceToken ?? recordApnsBadDeviceToken)(
          sub.device_token,
          sub.registration_id,
          effectiveAttemptMs,
          { bundleId: sub.bundle_id, environment: sub.environment },
        );
        if (badRes.removed) {
          summary.removed += 1;
        }
        return;
      }

      // Permanent diagnostic quarantine (NEVER auto-delete): DeviceTokenNotForTopic or 400 + Unregistered.
      if (
        result.reason === 'DeviceTokenNotForTopic' ||
        (result.statusCode === 400 && result.reason === 'Unregistered')
      ) {
        deps.recordDiagnosticError?.(
          sub.device_token,
          sub.registration_id,
          `${result.statusCode ?? 0}:${result.reason}`,
          { bundleId: sub.bundle_id, environment: sub.environment },
        );
        logger.warn(
          {
            userId,
            deviceToken: maskDeviceToken(sub.device_token),
            statusCode: result.statusCode,
            reason: result.reason,
          },
          'APNs token permanently quarantined for diagnostics (not auto-deleted)',
        );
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
