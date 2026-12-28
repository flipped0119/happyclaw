/**
 * Schema v98 persistence for APNs device binding, unified privacy policies,
 * Live Activity tokens/watermarks, persistent 5-state device state machine
 * (SQL CAS templates A / B1 / B2 / C with RETURNING), terminal tombstones,
 * 6-state transactional Outbox, and v2 self-contained approvalToken HMAC.
 *
 * Implements RFC-0002 §2.2, §2.3, §2.4, §2.5.
 */
import crypto from 'node:crypto';

import {
  ensureApnsPushV98Schema,
  moveApnsPushSubscriptionsToSession,
  type ApnsEnvironment,
  type SqliteDatabase,
  type SqliteStatement,
} from './apns-push-store.js';
import { ensureColumn } from './sqlite-columns.js';

export const MAX_PRIVACY_EPOCH = 999_999_999;
export const FULL_PREVIEW_LEASE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEVICE_PRESENCE_TTL_SECONDS = 90;
export const LOCAL_CLAIM_START_ATTEMPT_ID = '000000000000';
export const LOCAL_CLAIM_EXPIRES_MS = 60_000;
export const REMOTE_START_EXPIRES_MS = 600_000;
export const LATE_ACCEPT_WINDOW_MS = 300_000;
export const START_COOLDOWN_MS = 900_000;
export const TOMBSTONE_TTL_MS = 900_000;
export const END_UNCONFIRMED_QUARANTINE_MS = 900_000;
export const ACTIVITY_MAX_LIFETIME_MS = 8 * 60 * 60 * 1000;
export const OUTBOX_CLAIM_LEASE_MS = 30_000;
export const END_RETRY_BACKOFFS_MS = [5_000, 15_000, 45_000] as const;
/** Initial send (attempt 1) + 3 retries (attempts 2, 3, 4) with 5s/15s/45s backoffs. */
export const MAX_END_OUTBOX_ATTEMPTS = 4;

export function computeEndRetryBackoffMs(
  completedAttemptCount: number,
  retryAfterMs = 0,
): number {
  const idx = Math.max(
    0,
    Math.min(completedAttemptCount - 1, END_RETRY_BACKOFFS_MS.length - 1),
  );
  const base = END_RETRY_BACKOFFS_MS[idx] ?? 45_000;
  return Math.max(base, Math.max(0, retryAfterMs));
}

export const APPROVAL_HMAC_SECRET_KEY = 'apns_approval_hmac_secret';
export const APPROVAL_HMAC_KEY_GEN_KEY = 'apns_approval_hmac_key_gen';
export const DOWNGRADED_FROM_V98_AT_KEY = 'downgraded_from_v98_at';
export const REUPGRADE_REDACTED_CUTOFF_KEY =
  'apns_reupgrade_redacted_cutoff_ms';

export type PrivacyMode = 'full' | 'redacted';
export type LiveActivityTokenKind = 'push_to_start' | 'push_to_update';
export type LiveActivityDeviceLifecycleState =
  | 'idle'
  | 'start_pending'
  | 'active'
  | 'ending'
  | 'ended';
export type LiveActivityClaimSource = 'local' | 'remote';
export type LiveActivityOutboxEventKind = 'start' | 'update' | 'end';
export type LiveActivityOutboxStatus =
  | 'pending'
  | 'claimed'
  | 'sending'
  | 'accepted'
  | 'rejected'
  | 'unknown';

export interface ConfirmedDevicePolicy {
  policy_revision: number;
  privacy_epoch: number;
  privacy_mode: PrivacyMode;
  full_preview_lease_until_ms: number | null;
  global_hide_preview: boolean;
  badge_enabled: boolean;
  time_sensitive_enabled: boolean;
  live_activity_enabled: boolean;
  supports_versioned_work_item_actions: boolean;
}

export interface ApnsDeviceInstallationRow {
  device_id: string;
  device_secret_hash: string;
  max_binding_epoch: number;
  current_binding_id: string | null;
  start_token_op_seq: number;
  start_token_payload_hash: string | null;
  start_token_last_registration_id: string | null;
  start_token_deleted_at_ms: number | null;
  server_generation: number;
  revoked_at_ms: number | null;
  updated_at_ms: number;
}

export interface ApnsDevicePolicyRow {
  device_id: string;
  user_id: string;
  session_id: string;
  binding_id: string;
  binding_tag: string;
  binding_epoch: number;
  account_hash: string;
  policy_revision: number;
  privacy_epoch: number;
  binding_token_revision: number;
  reconciliation_gen: number;
  last_reconcile_payload_hash: string | null;
  last_reconcile_response_json: string | null;
  last_device_delete_op_id: string | null;
  last_device_delete_response_json: string | null;
  privacy_mode: PrivacyMode;
  full_preview_lease_until_ms: number | null;
  badge_enabled: number;
  time_sensitive_enabled: number;
  live_activity_enabled: number;
  supports_versioned_work_item_actions: number;
  updated_at_ms: number;
}

export interface ApnsLiveActivityTokenRow {
  token: string;
  token_kind: LiveActivityTokenKind;
  user_id: string;
  session_id: string;
  binding_id: string;
  device_id: string;
  account_hash: string;
  activity_id: string | null;
  fleet_instance_id: string | null;
  bundle_id: string;
  environment: ApnsEnvironment;
  registration_id: string;
  token_op_seq: number;
  registered_at_ms: number;
  last_success_at_ms: number | null;
  last_error_reason: string | null;
  consecutive_bad_token_count: number;
  last_bad_token_at_ms: number | null;
}

export interface ApnsLiveActivityTokenWatermarkRow {
  binding_id: string;
  activity_id: string;
  session_id: string;
  max_token_op_seq: number;
  last_payload_hash: string | null;
  last_registration_id: string | null;
  deleted_at_ms: number | null;
  updated_at_ms: number;
}

export interface ApnsLiveActivityDeviceStateRow {
  user_id: string;
  device_id: string;
  session_id: string;
  binding_id: string;
  state: LiveActivityDeviceLifecycleState;
  claim_source: LiveActivityClaimSource | null;
  fleet_instance_id: string;
  created_privacy_epoch: number;
  primary_activity_id: string | null;
  instance_started_at_ms: number;
  last_rev: number;
  last_event_ts: number;
  row_version: number;
  start_attempt_id: string | null;
  start_expires_at_ms: number | null;
  next_start_allowed_at_ms: number | null;
  start_retry_count_in_cycle: number;
  last_timed_out_instance_id: string | null;
  last_timed_out_attempt_id: string | null;
  late_accept_until_ms: number | null;
  pending_end: number;
  restart_after_end: number;
  end_retry_count: number;
  end_unconfirmed_until_ms: number | null;
  user_dismissed_instance_id: string | null;
  updated_at_ms: number;
}

export interface ApnsLiveActivityOutboxRow {
  id: string;
  user_id: string;
  device_id: string;
  session_id: string;
  binding_id: string;
  fleet_instance_id: string;
  start_attempt_id: string | null;
  event_kind: LiveActivityOutboxEventKind;
  target_rev: number;
  target_event_ts: number;
  payload_json: string;
  delivery_status: LiveActivityOutboxStatus;
  owner_token: string | null;
  lease_until_ms: number | null;
  attempt_count: number;
  next_attempt_at_ms: number;
  last_error_reason: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface CasReturningRow {
  row_version: number;
  last_rev: number;
  last_event_ts: number;
}

export interface DevicePresenceRecord {
  userId: string;
  sessionId: string;
  deviceId: string;
  bindingId: string;
  foreground: boolean;
  visibleChatJid: string | null;
  visibleAgentId: string | null;
  updatedAtMs: number;
  expiresAtMs: number;
}

export interface ApprovalTokenClaims {
  v: 2;
  userId: string;
  deviceId: string;
  bindingId: string;
  accountHash: string;
  workItemId: string;
  ver: number;
  keyGen: number;
  exp: number;
}

let database: SqliteDatabase | null = null;
const statements = new Map<string, SqliteStatement>();
const devicePresenceMap = new Map<string, DevicePresenceRecord>();

function requireDatabase(): SqliteDatabase {
  if (!database) {
    throw new Error('APNs Live Activity store is not initialized');
  }
  return database;
}

function stmt(sql: string): SqliteStatement {
  let statement = statements.get(sql);
  if (!statement) {
    statement = requireDatabase().prepare(sql);
    statements.set(sql, statement);
  }
  return statement;
}

export function getApnsLiveActivityDatabase(): SqliteDatabase | null {
  return database;
}

export function isApnsLiveActivityStoreReady(): boolean {
  return database !== null;
}

// ─── Crypto & identity helpers ──────────────────────────────────────────

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function hashDeviceSecret(secret: string): string {
  return sha256Hex(secret);
}

export function verifyDeviceSecret(
  presentedSecret: string,
  storedHash: string,
): boolean {
  if (!/^[0-9a-f]{64}$/.test(presentedSecret)) return false;
  const computed = hashDeviceSecret(presentedSecret);
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * RFC-0002 §2.5: `lowercaseHex(SHA256(UTF8(normalizedServerURL + "\n" + userId))[0..<8])`.
 * Test vector: `computeAccountHash("https://example.com", "u42") === "096ef27f70ecc78e"`.
 */
export function computeAccountHash(
  normalizedServerUrl: string,
  userId: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${normalizedServerUrl}\n${userId.trim()}`, 'utf8')
    .digest()
    .subarray(0, 8)
    .toString('hex');
}

/**
 * RFC-0002 §2.5: `lowercaseHex(SHA256(UTF8(binding_id))[0..<8])`.
 * Test vector: `computeBindingTag("11111111-2222-4333-8444-555555555555") === "cf4c4732fd3b8f8a"`.
 */
export function computeBindingTag(bindingId: string): string {
  return crypto
    .createHash('sha256')
    .update(bindingId, 'utf8')
    .digest()
    .subarray(0, 8)
    .toString('hex');
}

export function randomHex16(): string {
  return crypto.randomBytes(8).toString('hex');
}

export function randomNonZeroHex12(): string {
  let hex = crypto.randomBytes(6).toString('hex');
  if (hex === LOCAL_CLAIM_START_ATTEMPT_ID) {
    hex = '000000000001';
  }
  return hex;
}

export function toConfirmedDevicePolicy(
  row: ApnsDevicePolicyRow,
  globalHidePreview: boolean,
): ConfirmedDevicePolicy {
  return {
    policy_revision: row.policy_revision,
    privacy_epoch: row.privacy_epoch,
    privacy_mode: row.privacy_mode,
    full_preview_lease_until_ms: row.full_preview_lease_until_ms,
    global_hide_preview: globalHidePreview,
    badge_enabled: row.badge_enabled === 1,
    time_sensitive_enabled: row.time_sensitive_enabled === 1,
    live_activity_enabled: row.live_activity_enabled === 1,
    supports_versioned_work_item_actions:
      row.supports_versioned_work_item_actions === 1,
  };
}

// ─── Self-contained V2 Approval Token (RFC-0002 §2.2) ───────────────────

export function getApprovalHmacState(db: SqliteDatabase = requireDatabase()): {
  secret: string;
  keyGen: number;
} {
  const secretRow = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(APPROVAL_HMAC_SECRET_KEY) as { value: string } | undefined;
  const genRow = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(APPROVAL_HMAC_KEY_GEN_KEY) as { value: string } | undefined;
  let secret = secretRow?.value;
  let keyGen = genRow ? Number.parseInt(genRow.value, 10) : NaN;
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    db.prepare(
      'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
    ).run(APPROVAL_HMAC_SECRET_KEY, secret);
  }
  if (!Number.isInteger(keyGen) || keyGen < 1) {
    keyGen = 1;
    db.prepare(
      'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
    ).run(APPROVAL_HMAC_KEY_GEN_KEY, String(keyGen));
  }
  return { secret, keyGen };
}

export function signApprovalToken(
  input: {
    accountHash: string;
    bindingId: string;
    deviceId: string;
    expiresAtSec: number;
    userId: string;
    expectedVersion: number;
    workItemId: string;
  },
  db: SqliteDatabase = requireDatabase(),
): string {
  const { secret, keyGen } = getApprovalHmacState(db);
  const claims: ApprovalTokenClaims = {
    accountHash: input.accountHash,
    bindingId: input.bindingId,
    deviceId: input.deviceId,
    exp: Math.floor(input.expiresAtSec),
    keyGen,
    userId: input.userId,
    v: 2,
    ver: input.expectedVersion,
    workItemId: input.workItemId,
  };
  const claimsB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString(
    'base64url',
  );
  const sigB64 = crypto
    .createHmac('sha256', secret)
    .update(`v2|${claimsB64}`, 'utf8')
    .digest('base64url');
  return `${claimsB64}.${sigB64}`;
}

export function parseApprovalToken(token: string): {
  claimsB64: string;
  sigB64: string;
  claims: ApprovalTokenClaims;
} | null {
  if (typeof token !== 'string' || token.length < 10 || token.length > 2048) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [claimsB64, sigB64] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(claimsB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return null;
  }
  try {
    const raw = Buffer.from(claimsB64, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    if (
      parsed.v !== 2 ||
      typeof parsed.accountHash !== 'string' ||
      typeof parsed.bindingId !== 'string' ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.workItemId !== 'string' ||
      typeof parsed.exp !== 'number' ||
      !Number.isInteger(parsed.exp) ||
      typeof parsed.keyGen !== 'number' ||
      !Number.isInteger(parsed.keyGen) ||
      parsed.keyGen < 1 ||
      typeof parsed.ver !== 'number' ||
      !Number.isInteger(parsed.ver) ||
      parsed.ver < 1
    ) {
      return null;
    }
    return {
      claimsB64,
      sigB64,
      claims: parsed as unknown as ApprovalTokenClaims,
    };
  } catch {
    return null;
  }
}

export function verifyApprovalTokenSignature(
  parsed: { claimsB64: string; sigB64: string; claims: ApprovalTokenClaims },
  secret: string,
  currentKeyGen: number,
  nowSec: number,
):
  | { ok: true }
  | {
      ok: false;
      reason: 'invalid_signature' | 'key_gen_mismatch' | 'expired';
    } {
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(`v2|${parsed.claimsB64}`, 'utf8')
    .digest('base64url');
  const a = Buffer.from(parsed.sigB64, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  if (parsed.claims.keyGen !== currentKeyGen) {
    return { ok: false, reason: 'key_gen_mismatch' };
  }
  if (nowSec > parsed.claims.exp) {
    return { ok: false, reason: 'expired' };
  }
  return { ok: true };
}

// ─── DDL & Atomic v97 → v98 Migration ───────────────────────────────────

const V98_TABLES_AND_INDEXES_DDL = `
-- 1) Independent device installation identity & high-watermark table
CREATE TABLE IF NOT EXISTS apns_device_installations (
  device_id TEXT PRIMARY KEY NOT NULL,
  device_secret_hash TEXT NOT NULL,
  max_binding_epoch INTEGER NOT NULL CHECK (max_binding_epoch >= 1),
  current_binding_id TEXT,
  start_token_op_seq INTEGER NOT NULL DEFAULT 0 CHECK (start_token_op_seq >= 0),
  start_token_payload_hash TEXT,
  start_token_last_registration_id TEXT,
  start_token_deleted_at_ms INTEGER,
  server_generation INTEGER NOT NULL DEFAULT 1 CHECK (server_generation >= 1),
  revoked_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);

-- 2) Unified device policy table
CREATE TABLE IF NOT EXISTS apns_device_policies (
  device_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL UNIQUE,
  binding_tag TEXT NOT NULL,
  binding_epoch INTEGER NOT NULL CHECK (binding_epoch >= 1),
  account_hash TEXT NOT NULL,
  policy_revision INTEGER NOT NULL DEFAULT 0 CHECK (policy_revision >= 0),
  privacy_epoch INTEGER NOT NULL DEFAULT 1 CHECK (typeof(privacy_epoch) = 'integer' AND privacy_epoch BETWEEN 1 AND 999999999),
  binding_token_revision INTEGER NOT NULL DEFAULT 0 CHECK (binding_token_revision >= 0),
  reconciliation_gen INTEGER NOT NULL DEFAULT 0 CHECK (reconciliation_gen >= 0),
  last_reconcile_payload_hash TEXT,
  last_reconcile_response_json TEXT,
  last_device_delete_op_id TEXT,
  last_device_delete_response_json TEXT,
  privacy_mode TEXT NOT NULL DEFAULT 'redacted' CHECK (privacy_mode IN ('full', 'redacted')),
  full_preview_lease_until_ms INTEGER,
  badge_enabled INTEGER NOT NULL DEFAULT 1 CHECK (badge_enabled IN (0, 1)),
  time_sensitive_enabled INTEGER NOT NULL DEFAULT 0 CHECK (time_sensitive_enabled IN (0, 1)),
  live_activity_enabled INTEGER NOT NULL DEFAULT 1 CHECK (live_activity_enabled IN (0, 1)),
  supports_versioned_work_item_actions INTEGER NOT NULL DEFAULT 0 CHECK (supports_versioned_work_item_actions IN (0, 1)),
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_apns_device_policies_user ON apns_device_policies(user_id);
CREATE INDEX IF NOT EXISTS idx_apns_device_policies_session ON apns_device_policies(session_id);

-- 3) Live Activity tokens table
CREATE TABLE IF NOT EXISTS apns_live_activity_tokens (
  token TEXT PRIMARY KEY NOT NULL,
  token_kind TEXT NOT NULL CHECK (token_kind IN ('push_to_start', 'push_to_update')),
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  account_hash TEXT NOT NULL,
  activity_id TEXT,
  fleet_instance_id TEXT,
  bundle_id TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT 'production' CHECK (environment IN ('production', 'sandbox')),
  registration_id TEXT NOT NULL,
  token_op_seq INTEGER NOT NULL DEFAULT 0 CHECK (token_op_seq >= 0),
  registered_at_ms INTEGER NOT NULL,
  last_success_at_ms INTEGER,
  last_error_reason TEXT,
  consecutive_bad_token_count INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_bad_token_count >= 0),
  last_bad_token_at_ms INTEGER,
  CHECK (
    (token_kind = 'push_to_start' AND activity_id IS NULL)
    OR (
      token_kind = 'push_to_update'
      AND activity_id IS NOT NULL AND length(activity_id) > 0
      AND fleet_instance_id IS NOT NULL AND length(fleet_instance_id) > 0
    )
  )
);
CREATE INDEX IF NOT EXISTS idx_apns_la_tokens_user_device
  ON apns_live_activity_tokens(user_id, device_id, token_kind);
CREATE INDEX IF NOT EXISTS idx_apns_la_tokens_session
  ON apns_live_activity_tokens(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_apns_la_tokens_device_start
  ON apns_live_activity_tokens(device_id, token_kind)
  WHERE token_kind = 'push_to_start';
CREATE UNIQUE INDEX IF NOT EXISTS idx_apns_la_tokens_device_activity
  ON apns_live_activity_tokens(device_id, activity_id)
  WHERE token_kind = 'push_to_update';

-- 4) Per-activity op-seq high-watermark table
CREATE TABLE IF NOT EXISTS apns_live_activity_token_watermarks (
  binding_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  max_token_op_seq INTEGER NOT NULL CHECK (max_token_op_seq >= 0),
  last_payload_hash TEXT,
  last_registration_id TEXT,
  deleted_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (binding_id, activity_id)
);
CREATE INDEX IF NOT EXISTS idx_apns_la_token_watermarks_session
  ON apns_live_activity_token_watermarks(session_id);

-- 5) Persistent Live Activity device state machine
CREATE TABLE IF NOT EXISTS apns_live_activity_device_state (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('idle', 'start_pending', 'active', 'ending', 'ended')),
  claim_source TEXT CHECK (claim_source IN ('local', 'remote')),
  fleet_instance_id TEXT NOT NULL,
  created_privacy_epoch INTEGER NOT NULL DEFAULT 1 CHECK (typeof(created_privacy_epoch) = 'integer' AND created_privacy_epoch BETWEEN 1 AND 999999999),
  primary_activity_id TEXT,
  instance_started_at_ms INTEGER NOT NULL,
  last_rev INTEGER NOT NULL DEFAULT 0 CHECK (last_rev >= 0),
  last_event_ts INTEGER NOT NULL DEFAULT 0 CHECK (last_event_ts >= 0),
  row_version INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  start_attempt_id TEXT,
  start_expires_at_ms INTEGER,
  next_start_allowed_at_ms INTEGER,
  start_retry_count_in_cycle INTEGER NOT NULL DEFAULT 0 CHECK (start_retry_count_in_cycle >= 0),
  last_timed_out_instance_id TEXT,
  last_timed_out_attempt_id TEXT,
  late_accept_until_ms INTEGER,
  pending_end INTEGER NOT NULL DEFAULT 0 CHECK (pending_end IN (0, 1)),
  restart_after_end INTEGER NOT NULL DEFAULT 0 CHECK (restart_after_end IN (0, 1)),
  end_retry_count INTEGER NOT NULL DEFAULT 0 CHECK (end_retry_count >= 0),
  end_unconfirmed_until_ms INTEGER,
  user_dismissed_instance_id TEXT,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_apns_la_device_state_session
  ON apns_live_activity_device_state(session_id);

-- 6) Terminal instance tombstones (15m TTL)
CREATE TABLE IF NOT EXISTS apns_live_activity_tombstones (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  fleet_instance_id TEXT NOT NULL,
  ended_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (user_id, device_id, fleet_instance_id)
);
CREATE INDEX IF NOT EXISTS idx_apns_la_tombstones_expires
  ON apns_live_activity_tombstones(expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_apns_la_tombstones_session
  ON apns_live_activity_tombstones(session_id);

-- 7) Transactional delivery Outbox (6-state machine)
CREATE TABLE IF NOT EXISTS apns_live_activity_outbox (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  fleet_instance_id TEXT NOT NULL,
  start_attempt_id TEXT,
  event_kind TEXT NOT NULL CHECK (event_kind IN ('start', 'update', 'end')),
  target_rev INTEGER NOT NULL CHECK (target_rev >= 1),
  target_event_ts INTEGER NOT NULL CHECK (target_event_ts >= 1),
  payload_json TEXT NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'claimed', 'sending', 'accepted', 'rejected', 'unknown')),
  owner_token TEXT,
  lease_until_ms INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  next_attempt_at_ms INTEGER NOT NULL,
  last_error_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  UNIQUE (user_id, device_id, fleet_instance_id, event_kind, target_rev)
);
CREATE INDEX IF NOT EXISTS idx_apns_la_outbox_due
  ON apns_live_activity_outbox(delivery_status, next_attempt_at_ms);
CREATE INDEX IF NOT EXISTS idx_apns_la_outbox_session
  ON apns_live_activity_outbox(session_id);
`;

function ensureSessionCleanupTrigger(db: SqliteDatabase): void {
  const hasSessions = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'",
    )
    .get();
  if (!hasSessions) return;
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_apns_live_activity_session_end
    AFTER DELETE ON user_sessions
    BEGIN
      UPDATE apns_device_installations
      SET current_binding_id = NULL,
          revoked_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE current_binding_id IN (
        SELECT binding_id FROM apns_device_policies WHERE session_id = OLD.id
      );
      DELETE FROM apns_live_activity_outbox WHERE session_id = OLD.id;
      DELETE FROM apns_live_activity_tombstones WHERE session_id = OLD.id;
      DELETE FROM apns_live_activity_device_state WHERE session_id = OLD.id;
      DELETE FROM apns_live_activity_token_watermarks WHERE session_id = OLD.id;
      DELETE FROM apns_live_activity_tokens WHERE session_id = OLD.id;
      DELETE FROM apns_device_policies WHERE session_id = OLD.id;
    END;
  `);
}

/**
 * Single atomic `BEGIN IMMEDIATE ... COMMIT` migration from v97 → v98
 * (and safe re-upgrade after `scripts/downgrade-v98-to-v97.ts`).
 */
export function runSchemaV98Migration(
  db: SqliteDatabase,
  options?: {
    nowMs?: number;
    /** Test-only fault-injection callback invoked before commit to verify full rollback. */
    beforeCommitHook?: () => void;
  },
): { reupgradedAfterDowngrade: boolean } {
  const nowMs = options?.nowMs ?? Date.now();
  return db
    .transaction(() => {
      const downgradedRow = db
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(DOWNGRADED_FROM_V98_AT_KEY) as { value: string } | undefined;
      const isReupgrade = Boolean(downgradedRow);

      db.exec(V98_TABLES_AND_INDEXES_DDL);
      ensureApnsPushV98Schema(db, { forceReissue: isReupgrade });

      const hasWorkItems = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_items'",
        )
        .get();
      if (hasWorkItems) {
        ensureColumn(db, 'work_items', 'version', 'INTEGER NOT NULL DEFAULT 1');
      }

      const secretRow = db
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(APPROVAL_HMAC_SECRET_KEY) as { value: string } | undefined;
      const genRow = db
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(APPROVAL_HMAC_KEY_GEN_KEY) as { value: string } | undefined;

      if (!secretRow?.value) {
        db.prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        ).run(APPROVAL_HMAC_SECRET_KEY, crypto.randomBytes(32).toString('hex'));
      }
      if (!genRow?.value) {
        db.prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        ).run(APPROVAL_HMAC_KEY_GEN_KEY, '1');
      }

      if (isReupgrade) {
        db.prepare(
          `UPDATE apns_device_installations
         SET server_generation = server_generation + 1,
             current_binding_id = NULL,
             revoked_at_ms = ?,
             updated_at_ms = ?`,
        ).run(nowMs, nowMs);

        if (hasWorkItems) {
          db.exec('UPDATE work_items SET version = version + 1000');
        }

        const currentGen = Number.parseInt(genRow?.value ?? '1', 10);
        const nextGen =
          Number.isInteger(currentGen) && currentGen >= 1 ? currentGen + 1 : 2;
        db.prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        ).run(APPROVAL_HMAC_SECRET_KEY, crypto.randomBytes(32).toString('hex'));
        db.prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        ).run(APPROVAL_HMAC_KEY_GEN_KEY, String(nextGen));
        db.prepare('DELETE FROM router_state WHERE key = ?').run(
          DOWNGRADED_FROM_V98_AT_KEY,
        );
        // Record SHA-256 hashes of all surviving downgraded device tokens so
        // they stay fail-closed redacted even across repeated legacy `/register`
        // calls until they explicitly bind under v98!
        const survivingRows = db
          .prepare('SELECT device_token FROM apns_push_subscriptions')
          .all() as Array<{ device_token: string }>;
        const existingJson = db
          .prepare('SELECT value FROM router_state WHERE key = ?')
          .get(REUPGRADE_REDACTED_CUTOFF_KEY) as { value: string } | undefined;
        const tokenHashSet = new Set<string>();
        if (existingJson?.value) {
          try {
            const parsed = JSON.parse(existingJson.value) as unknown;
            if (Array.isArray(parsed)) {
              for (const entry of parsed) {
                if (typeof entry === 'string') tokenHashSet.add(entry);
              }
            }
          } catch {
            /* ignore legacy format */
          }
        }
        for (const r of survivingRows) {
          tokenHashSet.add(sha256Hex(r.device_token));
        }
        db.prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        ).run(REUPGRADE_REDACTED_CUTOFF_KEY, JSON.stringify([...tokenHashSet]));
      }

      ensureSessionCleanupTrigger(db);

      if (options?.beforeCommitHook) {
        options.beforeCommitHook();
      }

      db.prepare(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run('schema_version', '98');

      return { reupgradedAfterDowngrade: isReupgrade };
    })
    .immediate();
}

export function initApnsLiveActivityStore(
  db: SqliteDatabase | null,
  options?: { skipEnsureSchema?: boolean },
): void {
  database = db;
  statements.clear();
  if (!db) {
    devicePresenceMap.clear();
    return;
  }
  if (!options?.skipEnsureSchema) {
    db.exec(V98_TABLES_AND_INDEXES_DDL);
    ensureSessionCleanupTrigger(db);
  }
}

/**
 * Migrate all 7 session-scoped APNs tables in the same password-change
 * transaction before old `user_sessions` rows are deleted.
 */
export function moveApnsSessionDataToSession(
  userId: string,
  fromSessionId: string,
  toSessionId: string,
): void {
  if (!database) return;
  moveApnsPushSubscriptionsToSession(userId, fromSessionId, toSessionId);
  // Move watermarks first while apns_device_policies still carries fromSessionId.
  stmt(
    `UPDATE apns_live_activity_token_watermarks
     SET session_id = ?
     WHERE session_id = ?
       AND binding_id IN (
         SELECT binding_id FROM apns_device_policies
         WHERE user_id = ? AND session_id = ?
       )`,
  ).run(toSessionId, fromSessionId, userId, fromSessionId);
  stmt(
    `UPDATE apns_device_policies SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId);
  stmt(
    `UPDATE apns_live_activity_tokens SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId);
  stmt(
    `UPDATE apns_live_activity_device_state SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId);
  stmt(
    `UPDATE apns_live_activity_tombstones SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId);
  stmt(
    `UPDATE apns_live_activity_outbox SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId);
  for (const record of devicePresenceMap.values()) {
    if (record.userId === userId && record.sessionId === fromSessionId) {
      record.sessionId = toSessionId;
    }
  }
}

// ─── Binding & Policy Accessors ─────────────────────────────────────────

export function isTokenRedactedAfterDowngrade(deviceToken: string): boolean {
  if (!database) return false;
  const row = stmt('SELECT value FROM router_state WHERE key = ?').get(
    REUPGRADE_REDACTED_CUTOFF_KEY,
  ) as { value: string } | undefined;
  if (!row?.value) return false;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.includes(sha256Hex(deviceToken));
    }
  } catch {
    return false;
  }
  return false;
}

export function clearTokenRedactedAfterDowngrade(deviceToken: string): void {
  if (!database) return;
  const row = stmt('SELECT value FROM router_state WHERE key = ?').get(
    REUPGRADE_REDACTED_CUTOFF_KEY,
  ) as { value: string } | undefined;
  if (!row?.value) return;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return;
    const targetHash = sha256Hex(deviceToken);
    const next = parsed.filter((v) => v !== targetHash);
    if (next.length === parsed.length) return;
    if (next.length === 0) {
      stmt('DELETE FROM router_state WHERE key = ?').run(
        REUPGRADE_REDACTED_CUTOFF_KEY,
      );
    } else {
      stmt(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run(REUPGRADE_REDACTED_CUTOFF_KEY, JSON.stringify(next));
    }
  } catch {
    /* ignore */
  }
}

export function getDeviceInstallation(
  deviceId: string,
): ApnsDeviceInstallationRow | undefined {
  if (!database) return undefined;
  return stmt(
    'SELECT * FROM apns_device_installations WHERE device_id = ?',
  ).get(deviceId) as ApnsDeviceInstallationRow | undefined;
}

export function getDevicePolicy(
  deviceId: string,
): ApnsDevicePolicyRow | undefined {
  if (!database) return undefined;
  return stmt('SELECT * FROM apns_device_policies WHERE device_id = ?').get(
    deviceId,
  ) as ApnsDevicePolicyRow | undefined;
}

export function getDevicePolicyByBindingId(
  bindingId: string,
): ApnsDevicePolicyRow | undefined {
  if (!database) return undefined;
  return stmt('SELECT * FROM apns_device_policies WHERE binding_id = ?').get(
    bindingId,
  ) as ApnsDevicePolicyRow | undefined;
}

export function hasDevicePoliciesForUser(userId: string): boolean {
  if (!database) return false;
  return Boolean(
    stmt('SELECT 1 FROM apns_device_policies WHERE user_id = ? LIMIT 1').get(
      userId,
    ),
  );
}

export function listUsersWithDevicePolicies(): string[] {
  if (!database) return [];
  return (
    stmt('SELECT DISTINCT user_id FROM apns_device_policies').all() as Array<{
      user_id: string;
    }>
  ).map((r) => r.user_id);
}

export function listDevicePoliciesForUser(
  userId: string,
): ApnsDevicePolicyRow[] {
  if (!database) return [];
  return stmt(
    'SELECT * FROM apns_device_policies WHERE user_id = ? ORDER BY updated_at_ms DESC',
  ).all(userId) as ApnsDevicePolicyRow[];
}

/**
 * Atomically check & reserve a silent background widget sync slot in SQLite
 * (`router_state`) so 20m min interval, 2-per-rolling-hour cap, and monotonic
 * `syncRev` persist across restarts and rollout slots.
 */
export function reservePersistentBackgroundSyncSlot(input: {
  userId: string;
  deviceId: string;
  nowMs?: number;
  minIntervalMs: number;
  rollingWindowMs: number;
  maxPerWindow: number;
  peekOnly?: boolean;
}): { allowed: boolean; syncRev?: number } {
  const db = requireDatabase();
  const budgetKey = `apns_bg_budget:${input.userId}:${input.deviceId}`;
  const revKey = 'apns_bg_sync_rev';

  return db
    .transaction((): { allowed: boolean; syncRev?: number } => {
      const effectiveNowMs = input.nowMs ?? Date.now();
      const row = db
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(budgetKey) as { value: string } | undefined;
      let timestamps: number[] = [];
      if (row?.value) {
        try {
          const parsed = JSON.parse(row.value) as unknown;
          if (Array.isArray(parsed)) {
            // Retain future-dated timestamps on backward clock jumps or when an
            // older caller acquires the lock after a newer reservation!
            timestamps = parsed
              .filter(
                (v): v is number =>
                  typeof v === 'number' &&
                  Number.isFinite(v) &&
                  effectiveNowMs - v < input.rollingWindowMs,
              )
              .sort((a, b) => a - b);
          }
        } catch {
          timestamps = [];
        }
      }

      if (timestamps.some((v) => v > effectiveNowMs)) {
        return { allowed: false };
      }
      if (timestamps.length >= input.maxPerWindow) {
        return { allowed: false };
      }
      const last = timestamps.at(-1);
      if (last !== undefined && effectiveNowMs - last < input.minIntervalMs) {
        return { allowed: false };
      }
      if (input.peekOnly) {
        return { allowed: true };
      }

      timestamps.push(effectiveNowMs);
      db.prepare(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run(budgetKey, JSON.stringify(timestamps));

      const revRow = db
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(revKey) as { value: string } | undefined;
      const prevRev = revRow ? Number.parseInt(revRow.value, 10) : 0;
      const nextRev =
        Number.isInteger(prevRev) && prevRev >= 0 ? prevRev + 1 : 1;
      db.prepare(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run(revKey, String(nextRev));

      return { allowed: true, syncRev: nextRev };
    })
    .immediate();
}

export function clearPersistentBackgroundSyncStateForTests(): void {
  if (!database) return;
  database
    .prepare(
      "DELETE FROM router_state WHERE key LIKE 'apns_bg_budget:%' OR key = 'apns_bg_sync_rev'",
    )
    .run();
}

export function verifyActiveDeviceBinding(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  userId: string;
  sessionId: string;
  nowMs?: number;
}):
  | {
      ok: true;
      installation: ApnsDeviceInstallationRow;
      policy: ApnsDevicePolicyRow;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code: 'session_invalid' | 'invalid_device_secret' | 'binding_mismatch';
    } {
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const sessionRow = stmt(
    'SELECT id, user_id, expires_at FROM user_sessions WHERE id = ? AND user_id = ?',
  ).get(input.sessionId, input.userId) as
    | { id: string; user_id: string; expires_at: string }
    | undefined;
  if (!sessionRow || sessionRow.expires_at < nowIso) {
    return { ok: false, status: 401, code: 'session_invalid' };
  }

  const installation = getDeviceInstallation(input.deviceId);
  if (!installation) {
    return { ok: false, status: 409, code: 'binding_mismatch' };
  }
  if (
    !verifyDeviceSecret(input.deviceSecret, installation.device_secret_hash)
  ) {
    return { ok: false, status: 403, code: 'invalid_device_secret' };
  }
  if (installation.current_binding_id !== input.bindingId) {
    return { ok: false, status: 409, code: 'binding_mismatch' };
  }
  const policy = getDevicePolicy(input.deviceId);
  if (
    !policy ||
    policy.user_id !== input.userId ||
    policy.session_id !== input.sessionId ||
    policy.binding_id !== input.bindingId
  ) {
    return { ok: false, status: 409, code: 'binding_mismatch' };
  }
  return { ok: true, installation, policy };
}

/**
 * Lightweight check without secret (used for WS/pre-send DB re-verification
 * where session and binding were already authenticated).
 */
export function verifyDeviceBindingForDelivery(input: {
  deviceId: string;
  bindingId: string;
  userId: string;
  sessionId: string;
  nowMs?: number;
}): {
  valid: boolean;
  policy?: ApnsDevicePolicyRow;
  installation?: ApnsDeviceInstallationRow;
} {
  if (!database) return { valid: false };
  const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
  const sessionRow = stmt(
    'SELECT id, expires_at FROM user_sessions WHERE id = ? AND user_id = ?',
  ).get(input.sessionId, input.userId) as
    | { id: string; expires_at: string }
    | undefined;
  if (!sessionRow || sessionRow.expires_at < nowIso) {
    return { valid: false };
  }
  const installation = getDeviceInstallation(input.deviceId);
  if (!installation || installation.current_binding_id !== input.bindingId) {
    return { valid: false };
  }
  const policy = getDevicePolicy(input.deviceId);
  if (
    !policy ||
    policy.user_id !== input.userId ||
    policy.session_id !== input.sessionId ||
    policy.binding_id !== input.bindingId
  ) {
    return { valid: false };
  }
  return { valid: true, policy, installation };
}

export type DeviceBindResult =
  | {
      ok: true;
      reused: boolean;
      binding_id: string;
      binding_tag: string;
      binding_epoch: number;
      server_generation: number;
      binding_token_revision: number;
      policy: ConfirmedDevicePolicy;
      previousBindingId: string | null;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code:
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'stale_binding_epoch'
        | 'rebind_required';
      min_next_epoch?: number;
      server_generation?: number;
    };

/**
 * `POST /api/push/apns/device-bind` transactional implementation (RFC-0002 §2.3 & §2.4).
 */
export function bindApnsDevice(input: {
  deviceId: string;
  deviceSecret: string;
  accountHash: string;
  bindingEpoch: number;
  expectedServerGeneration?: number;
  supportsVersionedWorkItemActions?: boolean;
  userId: string;
  sessionId: string;
  globalHidePreview: boolean;
  nowMs?: number;
}): DeviceBindResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return db
    .transaction((): DeviceBindResult => {
      // Re-query user_sessions inside transaction to eliminate 30s session cache TOCTOU.
      const sessionRow = stmt(
        'SELECT id, user_id, expires_at FROM user_sessions WHERE id = ? AND user_id = ?',
      ).get(input.sessionId, input.userId) as
        | { id: string; user_id: string; expires_at: string }
        | undefined;
      if (!sessionRow || sessionRow.expires_at < nowIso) {
        return { ok: false, status: 401, code: 'session_invalid' };
      }

      const existingInst = getDeviceInstallation(input.deviceId);
      const existingPolicy = getDevicePolicy(input.deviceId);

      if (existingInst) {
        if (
          !verifyDeviceSecret(
            input.deviceSecret,
            existingInst.device_secret_hash,
          )
        ) {
          return { ok: false, status: 403, code: 'invalid_device_secret' };
        }

        if (input.bindingEpoch < existingInst.max_binding_epoch) {
          return {
            ok: false,
            status: 409,
            code: 'stale_binding_epoch',
            min_next_epoch: existingInst.max_binding_epoch + 1,
            server_generation: existingInst.server_generation,
          };
        }

        if (input.bindingEpoch === existingInst.max_binding_epoch) {
          const generationMismatch =
            input.expectedServerGeneration !== undefined &&
            input.expectedServerGeneration !== existingInst.server_generation;
          const hasActiveSameOwnerPolicy =
            existingInst.current_binding_id !== null &&
            existingPolicy !== undefined &&
            existingPolicy.binding_id === existingInst.current_binding_id &&
            existingPolicy.user_id === input.userId &&
            existingPolicy.session_id === input.sessionId &&
            existingPolicy.account_hash === input.accountHash;

          if (hasActiveSameOwnerPolicy && !generationMismatch) {
            // Idempotent cold-recovery reuse: preserve all 7 session tables & policy_revision!
            return {
              ok: true,
              reused: true,
              binding_id: existingPolicy.binding_id,
              binding_tag: existingPolicy.binding_tag,
              binding_epoch: existingPolicy.binding_epoch,
              server_generation: existingInst.server_generation,
              binding_token_revision: existingPolicy.binding_token_revision,
              policy: toConfirmedDevicePolicy(
                existingPolicy,
                input.globalHidePreview,
              ),
              previousBindingId: null,
            };
          }

          // Another user/session currently owns this exact epoch → stale_binding_epoch.
          if (
            existingInst.current_binding_id !== null &&
            existingPolicy !== undefined &&
            (existingPolicy.user_id !== input.userId ||
              existingPolicy.session_id !== input.sessionId)
          ) {
            return {
              ok: false,
              status: 409,
              code: 'stale_binding_epoch',
              min_next_epoch: existingInst.max_binding_epoch + 1,
              server_generation: existingInst.server_generation,
            };
          }

          // Revoked (`current_binding_id IS NULL`), server_generation changed,
          // or account_hash drifted on the same epoch → controlled rebind_required.
          return {
            ok: false,
            status: 409,
            code: 'rebind_required',
            min_next_epoch: existingInst.max_binding_epoch + 1,
            server_generation: existingInst.server_generation,
          };
        }
      }

      // First bind or strictly higher binding_epoch: clean all 7 session tables for device_id.
      const previousBindingId =
        existingInst?.current_binding_id ?? existingPolicy?.binding_id ?? null;
      if (previousBindingId) {
        stmt(
          'DELETE FROM apns_live_activity_token_watermarks WHERE binding_id = ?',
        ).run(previousBindingId);
      }
      if (existingPolicy && existingPolicy.binding_id !== previousBindingId) {
        stmt(
          'DELETE FROM apns_live_activity_token_watermarks WHERE binding_id = ?',
        ).run(existingPolicy.binding_id);
      }
      stmt('DELETE FROM apns_live_activity_outbox WHERE device_id = ?').run(
        input.deviceId,
      );
      stmt('DELETE FROM apns_live_activity_tombstones WHERE device_id = ?').run(
        input.deviceId,
      );
      stmt(
        'DELETE FROM apns_live_activity_device_state WHERE device_id = ?',
      ).run(input.deviceId);
      stmt('DELETE FROM apns_live_activity_tokens WHERE device_id = ?').run(
        input.deviceId,
      );
      stmt('DELETE FROM apns_device_policies WHERE device_id = ?').run(
        input.deviceId,
      );
      stmt('DELETE FROM apns_push_subscriptions WHERE device_id = ?').run(
        input.deviceId,
      );
      deleteDevicePresenceRecord(input.deviceId);

      const bindingId = crypto.randomUUID();
      const bindingTag = computeBindingTag(bindingId);
      const serverGeneration = existingInst?.server_generation ?? 1;

      if (existingInst) {
        stmt(
          `UPDATE apns_device_installations
         SET max_binding_epoch = ?,
             current_binding_id = ?,
             start_token_op_seq = 0,
             start_token_payload_hash = NULL,
             start_token_last_registration_id = NULL,
             start_token_deleted_at_ms = NULL,
             revoked_at_ms = NULL,
             updated_at_ms = ?
         WHERE device_id = ?`,
        ).run(input.bindingEpoch, bindingId, nowMs, input.deviceId);
      } else {
        stmt(
          `INSERT INTO apns_device_installations (
           device_id, device_secret_hash, max_binding_epoch, current_binding_id,
           start_token_op_seq, start_token_payload_hash, start_token_last_registration_id,
           start_token_deleted_at_ms, server_generation, revoked_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, 1, NULL, ?)`,
        ).run(
          input.deviceId,
          hashDeviceSecret(input.deviceSecret),
          input.bindingEpoch,
          bindingId,
          nowMs,
        );
      }

      stmt(
        `INSERT INTO apns_device_policies (
         device_id, user_id, session_id, binding_id, binding_tag, binding_epoch,
         account_hash, policy_revision, privacy_epoch, binding_token_revision,
         reconciliation_gen, privacy_mode, full_preview_lease_until_ms,
         badge_enabled, time_sensitive_enabled, live_activity_enabled,
         supports_versioned_work_item_actions, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, 0, 0, 'redacted', NULL, 1, 0, 1, ?, ?)`,
      ).run(
        input.deviceId,
        input.userId,
        input.sessionId,
        bindingId,
        bindingTag,
        input.bindingEpoch,
        input.accountHash,
        input.supportsVersionedWorkItemActions ? 1 : 0,
        nowMs,
      );

      // Enforce per-user 20-device limit transactionally (RFC-0002 §2.5),
      // excluding the newly bound device so timestamp ties NEVER leave 21 rows!
      const staleDevices = stmt(
        `SELECT device_id, binding_id
         FROM apns_device_policies
         WHERE user_id = ? AND device_id <> ?
         ORDER BY updated_at_ms DESC, device_id DESC
         LIMIT -1 OFFSET 19`,
      ).all(input.userId, input.deviceId) as Array<{
        device_id: string;
        binding_id: string;
      }>;
      for (const stale of staleDevices) {
        stmt(
          `UPDATE apns_device_installations
           SET current_binding_id = NULL, revoked_at_ms = ?, updated_at_ms = ?
           WHERE device_id = ? AND current_binding_id = ?`,
        ).run(nowMs, nowMs, stale.device_id, stale.binding_id);
        stmt(
          'DELETE FROM apns_live_activity_token_watermarks WHERE binding_id = ?',
        ).run(stale.binding_id);
        stmt('DELETE FROM apns_live_activity_outbox WHERE device_id = ?').run(
          stale.device_id,
        );
        stmt(
          'DELETE FROM apns_live_activity_tombstones WHERE device_id = ?',
        ).run(stale.device_id);
        stmt(
          'DELETE FROM apns_live_activity_device_state WHERE device_id = ?',
        ).run(stale.device_id);
        stmt('DELETE FROM apns_live_activity_tokens WHERE device_id = ?').run(
          stale.device_id,
        );
        stmt('DELETE FROM apns_device_policies WHERE device_id = ?').run(
          stale.device_id,
        );
        stmt('DELETE FROM apns_push_subscriptions WHERE device_id = ?').run(
          stale.device_id,
        );
        deleteDevicePresenceRecord(stale.device_id);
      }

      const createdPolicy = getDevicePolicy(input.deviceId)!;
      return {
        ok: true,
        reused: false,
        binding_id: bindingId,
        binding_tag: bindingTag,
        binding_epoch: input.bindingEpoch,
        server_generation: serverGeneration,
        binding_token_revision: 0,
        policy: toConfirmedDevicePolicy(createdPolicy, input.globalHidePreview),
        previousBindingId,
      };
    })
    .immediate();
}

// ─── Four SQL CAS Templates (A / B1 / B2 / C) with RETURNING ────────────

export function getDeviceState(
  userId: string,
  deviceId: string,
): ApnsLiveActivityDeviceStateRow | undefined {
  if (!database) return undefined;
  return stmt(
    'SELECT * FROM apns_live_activity_device_state WHERE user_id = ? AND device_id = ?',
  ).get(userId, deviceId) as ApnsLiveActivityDeviceStateRow | undefined;
}

export function listAllDeviceStates(): ApnsLiveActivityDeviceStateRow[] {
  if (!database) return [];
  return stmt(
    'SELECT * FROM apns_live_activity_device_state',
  ).all() as ApnsLiveActivityDeviceStateRow[];
}

export function listDeviceStatesForUser(
  userId: string,
): ApnsLiveActivityDeviceStateRow[] {
  if (!database) return [];
  return stmt(
    'SELECT * FROM apns_live_activity_device_state WHERE user_id = ?',
  ).all(userId) as ApnsLiveActivityDeviceStateRow[];
}

/**
 * Template A — Same-instance content publication CAS (RFC-0002 §2.5).
 */
export function casTemplateA(params: {
  userId: string;
  deviceId: string;
  sessionId: string;
  bindingId: string;
  expectedInstance: string;
  expectedState: LiveActivityDeviceLifecycleState;
  expectedActivityId: string | null;
  expectedRowVersion: number;
  nextState: LiveActivityDeviceLifecycleState;
  primaryActivityId: string | null;
  nextRestartAfterEnd: 0 | 1;
  nextRev: number;
  nextTs: number;
  nowMs: number;
}): CasReturningRow | null {
  const row = stmt(
    `UPDATE apns_live_activity_device_state
     SET state = @next_state,
         primary_activity_id = COALESCE(@primary_activity_id, primary_activity_id),
         restart_after_end = @next_restart_after_end,
         start_retry_count_in_cycle = CASE
           WHEN state IN ('idle', 'start_pending')
             AND (@next_state = 'active' OR (@next_state = 'ending' AND @next_restart_after_end = 1))
           THEN 0
           ELSE start_retry_count_in_cycle
         END,
         next_start_allowed_at_ms = CASE
           WHEN state IN ('idle', 'start_pending')
             AND (@next_state = 'active' OR (@next_state = 'ending' AND @next_restart_after_end = 1))
           THEN NULL
           ELSE next_start_allowed_at_ms
         END,
         last_rev = @next_rev,
         last_event_ts = @next_ts,
         row_version = row_version + 1,
         updated_at_ms = @now
     WHERE user_id = @user AND device_id = @device AND session_id = @session AND binding_id = @binding
       AND fleet_instance_id = @expected_instance AND state = @expected_state
       AND (@expected_activity_id IS NULL OR primary_activity_id IS NULL OR primary_activity_id = @expected_activity_id)
       AND row_version = @expected_row_version AND last_rev < @next_rev AND last_event_ts < @next_ts
     RETURNING row_version, last_rev, last_event_ts`,
  ).get({
    user: params.userId,
    device: params.deviceId,
    session: params.sessionId,
    binding: params.bindingId,
    expected_instance: params.expectedInstance,
    expected_state: params.expectedState,
    expected_activity_id: params.expectedActivityId,
    expected_row_version: params.expectedRowVersion,
    next_state: params.nextState,
    primary_activity_id: params.primaryActivityId,
    next_restart_after_end: params.nextRestartAfterEnd,
    next_rev: params.nextRev,
    next_ts: params.nextTs,
    now: params.nowMs,
  }) as CasReturningRow | undefined;
  return row ?? null;
}

/**
 * Template B1 — Initial row creation CAS (when no row exists yet, `expected_row_version === 0`).
 */
export function casTemplateB1(params: {
  userId: string;
  deviceId: string;
  sessionId: string;
  bindingId: string;
  claimSource: LiveActivityClaimSource;
  newInstance: string;
  policyPrivacyEpoch: number;
  nextTs: number;
  startAttemptId: string;
  startExpiresAtMs: number;
  nowMs: number;
}): CasReturningRow | null {
  const row = stmt(
    `INSERT OR IGNORE INTO apns_live_activity_device_state (
       user_id, device_id, session_id, binding_id, state, claim_source,
       fleet_instance_id, created_privacy_epoch, primary_activity_id, instance_started_at_ms,
       last_rev, last_event_ts, row_version, start_attempt_id, start_expires_at_ms,
       next_start_allowed_at_ms, start_retry_count_in_cycle, last_timed_out_instance_id,
       last_timed_out_attempt_id, late_accept_until_ms, pending_end, restart_after_end,
       end_retry_count, end_unconfirmed_until_ms, user_dismissed_instance_id, updated_at_ms
     ) VALUES (
       @user, @device, @session, @binding, 'start_pending', @claim_source,
       @new_instance, @policy_privacy_epoch, NULL, @now,
       1, @next_ts, 1, @start_attempt_id, @start_expires_at_ms,
       NULL, 0, NULL, NULL, NULL, 0, 0,
       0, NULL, NULL, @now
     )
     RETURNING row_version, last_rev, last_event_ts`,
  ).get({
    user: params.userId,
    device: params.deviceId,
    session: params.sessionId,
    binding: params.bindingId,
    claim_source: params.claimSource,
    new_instance: params.newInstance,
    policy_privacy_epoch: params.policyPrivacyEpoch,
    next_ts: params.nextTs,
    start_attempt_id: params.startAttemptId,
    start_expires_at_ms: params.startExpiresAtMs,
    now: params.nowMs,
  }) as CasReturningRow | undefined;
  return row ?? null;
}

/**
 * Template B2 — Start new instance from existing `idle` row CAS (RFC-0002 §2.5).
 */
export function casTemplateB2(params: {
  userId: string;
  deviceId: string;
  sessionId: string;
  bindingId: string;
  claimSource: LiveActivityClaimSource;
  newInstance: string;
  policyPrivacyEpoch: number;
  nextTs: number;
  startAttemptId: string;
  startExpiresAtMs: number;
  isTimeoutRetry: 0 | 1;
  expectedRowVersion: number;
  nowMs: number;
}): CasReturningRow | null {
  const row = stmt(
    `UPDATE apns_live_activity_device_state
     SET state = 'start_pending',
         claim_source = @claim_source,
         fleet_instance_id = @new_instance,
         created_privacy_epoch = @policy_privacy_epoch,
         primary_activity_id = NULL,
         instance_started_at_ms = @now,
         last_rev = 1,
         last_event_ts = MAX(@next_ts, last_event_ts + 1),
         row_version = row_version + 1,
         start_attempt_id = @start_attempt_id,
         start_expires_at_ms = @start_expires_at_ms,
         start_retry_count_in_cycle = CASE
           WHEN @is_timeout_retry = 1
             OR (@claim_source = 'remote' AND next_start_allowed_at_ms IS NOT NULL AND next_start_allowed_at_ms <= @now)
             THEN start_retry_count_in_cycle + 1
           ELSE start_retry_count_in_cycle
         END,
         last_timed_out_instance_id = NULL,
         last_timed_out_attempt_id = NULL,
         late_accept_until_ms = NULL,
         pending_end = 0,
         restart_after_end = 0,
         end_retry_count = 0,
         end_unconfirmed_until_ms = NULL,
         updated_at_ms = @now
     WHERE user_id = @user AND device_id = @device AND session_id = @session AND binding_id = @binding
       AND state = 'idle' AND row_version = @expected_row_version
       AND (end_unconfirmed_until_ms IS NULL OR end_unconfirmed_until_ms <= @now)
       AND (
         @claim_source = 'local'
         OR (
           (next_start_allowed_at_ms IS NULL OR next_start_allowed_at_ms <= @now)
           AND start_retry_count_in_cycle < 1
         )
       )
     RETURNING row_version, last_rev, last_event_ts`,
  ).get({
    user: params.userId,
    device: params.deviceId,
    session: params.sessionId,
    binding: params.bindingId,
    claim_source: params.claimSource,
    new_instance: params.newInstance,
    policy_privacy_epoch: params.policyPrivacyEpoch,
    next_ts: params.nextTs,
    start_attempt_id: params.startAttemptId,
    start_expires_at_ms: params.startExpiresAtMs,
    is_timeout_retry: params.isTimeoutRetry,
    expected_row_version: params.expectedRowVersion,
    now: params.nowMs,
  }) as CasReturningRow | undefined;
  return row ?? null;
}

/**
 * Template C — Pure metadata / reset transition CAS (RFC-0002 §2.5).
 * Preserves `last_rev` and `last_event_ts`.
 */
export function casTemplateC(params: {
  userId: string;
  deviceId: string;
  sessionId: string;
  bindingId: string;
  expectedState: LiveActivityDeviceLifecycleState;
  expectedRowVersion: number;
  expectedInstance: string | null;
  nextState: LiveActivityDeviceLifecycleState;
  nextClaimSource: LiveActivityClaimSource | null;
  nextPrimaryActivityId: string | null;
  nextStartAttemptId: string | null;
  nextStartExpiresAtMs: number | null;
  nextPendingEnd: 0 | 1;
  nextRestartAfterEnd: 0 | 1;
  nextEndRetryCount: number;
  nextEndUnconfirmedUntilMs: number | null;
  nextStartAllowedAtMs: number | null;
  nextRetryCountInCycle: number;
  nextTimedOutInstanceId: string | null;
  nextTimedOutAttemptId: string | null;
  nextLateAcceptUntilMs: number | null;
  nextDismissedId: string | null;
  nowMs: number;
}): CasReturningRow | null {
  const row = stmt(
    `UPDATE apns_live_activity_device_state
     SET state = @next_state,
         claim_source = @next_claim_source,
         primary_activity_id = @next_primary_activity_id,
         start_attempt_id = @next_start_attempt_id,
         start_expires_at_ms = @next_start_expires_at_ms,
         pending_end = @next_pending_end,
         restart_after_end = @next_restart_after_end,
         end_retry_count = @next_end_retry_count,
         end_unconfirmed_until_ms = @next_end_unconfirmed_until_ms,
         next_start_allowed_at_ms = @next_start_allowed_at_ms,
         start_retry_count_in_cycle = @next_retry_count_in_cycle,
         last_timed_out_instance_id = @next_timed_out_instance_id,
         last_timed_out_attempt_id = @next_timed_out_attempt_id,
         late_accept_until_ms = @next_late_accept_until_ms,
         user_dismissed_instance_id = @next_dismissed_id,
         row_version = row_version + 1,
         updated_at_ms = @now
     WHERE user_id = @user AND device_id = @device AND session_id = @session AND binding_id = @binding
       AND state = @expected_state AND row_version = @expected_row_version
       AND (@expected_instance IS NULL OR fleet_instance_id = @expected_instance)
     RETURNING row_version, last_rev, last_event_ts`,
  ).get({
    user: params.userId,
    device: params.deviceId,
    session: params.sessionId,
    binding: params.bindingId,
    expected_state: params.expectedState,
    expected_row_version: params.expectedRowVersion,
    expected_instance: params.expectedInstance,
    next_state: params.nextState,
    next_claim_source: params.nextClaimSource,
    next_primary_activity_id: params.nextPrimaryActivityId,
    next_start_attempt_id: params.nextStartAttemptId,
    next_start_expires_at_ms: params.nextStartExpiresAtMs,
    next_pending_end: params.nextPendingEnd,
    next_restart_after_end: params.nextRestartAfterEnd,
    next_end_retry_count: params.nextEndRetryCount,
    next_end_unconfirmed_until_ms: params.nextEndUnconfirmedUntilMs,
    next_start_allowed_at_ms: params.nextStartAllowedAtMs,
    next_retry_count_in_cycle: params.nextRetryCountInCycle,
    next_timed_out_instance_id: params.nextTimedOutInstanceId,
    next_timed_out_attempt_id: params.nextTimedOutAttemptId,
    next_late_accept_until_ms: params.nextLateAcceptUntilMs,
    next_dismissed_id: params.nextDismissedId,
    now: params.nowMs,
  }) as CasReturningRow | undefined;
  return row ?? null;
}

// ─── Tombstones ─────────────────────────────────────────────────────────

export function insertTombstone(
  userId: string,
  deviceId: string,
  sessionId: string,
  fleetInstanceId: string,
  nowMs = Date.now(),
): void {
  stmt(
    `INSERT OR REPLACE INTO apns_live_activity_tombstones (
       user_id, device_id, session_id, fleet_instance_id, ended_at_ms, expires_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    userId,
    deviceId,
    sessionId,
    fleetInstanceId,
    nowMs,
    nowMs + TOMBSTONE_TTL_MS,
  );
}

export function isTombstoned(
  userId: string,
  deviceId: string,
  fleetInstanceId: string,
  nowMs = Date.now(),
): boolean {
  const row = stmt(
    `SELECT 1 FROM apns_live_activity_tombstones
     WHERE user_id = ? AND device_id = ? AND fleet_instance_id = ? AND expires_at_ms > ?
     LIMIT 1`,
  ).get(userId, deviceId, fleetInstanceId, nowMs);
  return Boolean(row);
}

export function pruneExpiredTombstones(nowMs = Date.now()): number {
  if (!database) return 0;
  return stmt(
    'DELETE FROM apns_live_activity_tombstones WHERE expires_at_ms <= ?',
  ).run(nowMs).changes;
}

// ─── Outbox 6-State Machine (RFC-0002 §2.5) ─────────────────────────────

export function enqueueOutboxEvent(input: {
  id?: string;
  userId: string;
  deviceId: string;
  sessionId: string;
  bindingId: string;
  fleetInstanceId: string;
  startAttemptId?: string | null;
  eventKind: LiveActivityOutboxEventKind;
  targetRev: number;
  targetEventTs: number;
  payloadJson: string;
  nextAttemptAtMs?: number;
  nowMs?: number;
}): string {
  const nowMs = input.nowMs ?? Date.now();
  const id = input.id ?? crypto.randomUUID();
  stmt(
    `INSERT OR REPLACE INTO apns_live_activity_outbox (
       id, user_id, device_id, session_id, binding_id, fleet_instance_id,
       start_attempt_id, event_kind, target_rev, target_event_ts, payload_json,
       delivery_status, owner_token, lease_until_ms, attempt_count,
       next_attempt_at_ms, last_error_reason, created_at_ms, updated_at_ms
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, 0, ?, NULL, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.deviceId,
    input.sessionId,
    input.bindingId,
    input.fleetInstanceId,
    input.startAttemptId ?? null,
    input.eventKind,
    input.targetRev,
    input.targetEventTs,
    input.payloadJson,
    input.nextAttemptAtMs ?? nowMs,
    nowMs,
    nowMs,
  );
  return id;
}

export function listOutboxRowsForInstance(
  userId: string,
  deviceId: string,
  fleetInstanceId: string,
): ApnsLiveActivityOutboxRow[] {
  if (!database) return [];
  return stmt(
    `SELECT * FROM apns_live_activity_outbox
     WHERE user_id = ? AND device_id = ? AND fleet_instance_id = ?`,
  ).all(userId, deviceId, fleetInstanceId) as ApnsLiveActivityOutboxRow[];
}

export function deleteOutboxRowsByStatus(
  userId: string,
  deviceId: string,
  fleetInstanceId: string,
  statuses: readonly LiveActivityOutboxStatus[],
  eventKind?: LiveActivityOutboxEventKind,
): number {
  if (statuses.length === 0) return 0;
  const placeholders = statuses.map(() => '?').join(', ');
  if (eventKind) {
    return requireDatabase()
      .prepare(
        `DELETE FROM apns_live_activity_outbox
         WHERE user_id = ? AND device_id = ? AND fleet_instance_id = ?
           AND event_kind = ? AND delivery_status IN (${placeholders})`,
      )
      .run(userId, deviceId, fleetInstanceId, eventKind, ...statuses).changes;
  }
  return requireDatabase()
    .prepare(
      `DELETE FROM apns_live_activity_outbox
       WHERE user_id = ? AND device_id = ? AND fleet_instance_id = ?
         AND delivery_status IN (${placeholders})`,
    )
    .run(userId, deviceId, fleetInstanceId, ...statuses).changes;
}

export function getOutboxRow(
  id: string,
): ApnsLiveActivityOutboxRow | undefined {
  if (!database) return undefined;
  return stmt('SELECT * FROM apns_live_activity_outbox WHERE id = ?').get(
    id,
  ) as ApnsLiveActivityOutboxRow | undefined;
}

export function listDueOutboxCandidates(
  nowMs = Date.now(),
  limit = 64,
): ApnsLiveActivityOutboxRow[] {
  if (!database) return [];
  return stmt(
    `SELECT * FROM apns_live_activity_outbox
     WHERE (delivery_status = 'pending' AND next_attempt_at_ms <= ?)
        OR (delivery_status = 'claimed' AND lease_until_ms <= ?)
     ORDER BY next_attempt_at_ms ASC, created_at_ms ASC
     LIMIT ?`,
  ).all(nowMs, nowMs, limit) as ApnsLiveActivityOutboxRow[];
}

/**
 * Atomic claim of one due Outbox row with a fresh unique UUIDv4 `claim_token`.
 */
export function claimOutboxRow(
  id: string,
  nowMs = Date.now(),
  claimToken = crypto.randomUUID(),
): { id: string; owner_token: string; lease_until_ms: number } | null {
  const row = stmt(
    `UPDATE apns_live_activity_outbox
     SET delivery_status = 'claimed',
         owner_token = @claim_token,
         lease_until_ms = @lease_until,
         updated_at_ms = @now
     WHERE id = @id
       AND ((delivery_status = 'pending' AND next_attempt_at_ms <= @now)
            OR (delivery_status = 'claimed' AND lease_until_ms <= @now))
     RETURNING id, owner_token, lease_until_ms`,
  ).get({
    id,
    claim_token: claimToken,
    lease_until: nowMs + OUTBOX_CLAIM_LEASE_MS,
    now: nowMs,
  }) as { id: string; owner_token: string; lease_until_ms: number } | undefined;
  return row ?? null;
}

/**
 * Atomic pre-send ownership + business-validity gate (`BEGIN IMMEDIATE`):
 * transitions `claimed → sending` ONLY when all `EXISTS` guards pass;
 * otherwise deletes the stale `claimed` row in the same transaction and
 * returns `{ allowed: false }`.
 */
export function acquireOutboxSendingRights(
  id: string,
  claimToken: string,
  nowMs = Date.now(),
): { allowed: boolean; row?: ApnsLiveActivityOutboxRow } {
  const db = requireDatabase();
  return db
    .transaction(() => {
      const current = getOutboxRow(id);
      if (
        !current ||
        current.delivery_status !== 'claimed' ||
        current.owner_token !== claimToken ||
        (current.lease_until_ms ?? 0) <= nowMs
      ) {
        return { allowed: false };
      }

      let acquired: { id: string } | undefined;
      const sendingLeaseUntil = nowMs + OUTBOX_CLAIM_LEASE_MS;
      if (current.event_kind === 'start') {
        acquired = stmt(
          `UPDATE apns_live_activity_outbox
         SET delivery_status = 'sending',
             attempt_count = attempt_count + 1,
             lease_until_ms = @sending_lease_until,
             updated_at_ms = @now
         WHERE id = @id
           AND delivery_status = 'claimed'
           AND owner_token = @claim_token
           AND lease_until_ms > @now
           AND event_kind = 'start'
           AND EXISTS (
             SELECT 1 FROM apns_live_activity_device_state s
             JOIN apns_device_policies p
               ON p.device_id = s.device_id AND p.binding_id = s.binding_id
             WHERE s.user_id = apns_live_activity_outbox.user_id
               AND s.device_id = apns_live_activity_outbox.device_id
               AND s.session_id = apns_live_activity_outbox.session_id
               AND s.binding_id = apns_live_activity_outbox.binding_id
               AND s.state = 'start_pending'
               AND s.claim_source = 'remote'
               AND s.pending_end = 0
               AND s.fleet_instance_id = apns_live_activity_outbox.fleet_instance_id
               AND s.start_attempt_id = apns_live_activity_outbox.start_attempt_id
               AND s.start_expires_at_ms > @now
               AND p.live_activity_enabled = 1
               AND s.created_privacy_epoch = p.privacy_epoch
           )
           AND NOT EXISTS (
             SELECT 1 FROM apns_live_activity_tombstones t
             WHERE t.user_id = apns_live_activity_outbox.user_id
               AND t.device_id = apns_live_activity_outbox.device_id
               AND t.fleet_instance_id = apns_live_activity_outbox.fleet_instance_id
               AND t.expires_at_ms > @now
           )
         RETURNING id`,
        ).get({
          id,
          claim_token: claimToken,
          now: nowMs,
          sending_lease_until: sendingLeaseUntil,
        }) as { id: string } | undefined;
      } else if (current.event_kind === 'update') {
        acquired = stmt(
          `UPDATE apns_live_activity_outbox
         SET delivery_status = 'sending',
             attempt_count = attempt_count + 1,
             lease_until_ms = @sending_lease_until,
             updated_at_ms = @now
         WHERE id = @id
           AND delivery_status = 'claimed'
           AND owner_token = @claim_token
           AND lease_until_ms > @now
           AND event_kind = 'update'
           AND EXISTS (
             SELECT 1 FROM apns_live_activity_device_state s
             JOIN apns_device_policies p
               ON p.device_id = s.device_id AND p.binding_id = s.binding_id
             WHERE s.user_id = apns_live_activity_outbox.user_id
               AND s.device_id = apns_live_activity_outbox.device_id
               AND s.session_id = apns_live_activity_outbox.session_id
               AND s.binding_id = apns_live_activity_outbox.binding_id
               AND s.state = 'active'
               AND s.fleet_instance_id = apns_live_activity_outbox.fleet_instance_id
               AND s.last_rev = apns_live_activity_outbox.target_rev
               AND p.live_activity_enabled = 1
           )
         RETURNING id`,
        ).get({
          id,
          claim_token: claimToken,
          now: nowMs,
          sending_lease_until: sendingLeaseUntil,
        }) as { id: string } | undefined;
      } else {
        acquired = stmt(
          `UPDATE apns_live_activity_outbox
         SET delivery_status = 'sending',
             attempt_count = attempt_count + 1,
             lease_until_ms = @sending_lease_until,
             updated_at_ms = @now
         WHERE id = @id
           AND delivery_status = 'claimed'
           AND owner_token = @claim_token
           AND lease_until_ms > @now
           AND event_kind = 'end'
           AND EXISTS (
             SELECT 1 FROM apns_live_activity_device_state s
             WHERE s.user_id = apns_live_activity_outbox.user_id
               AND s.device_id = apns_live_activity_outbox.device_id
               AND s.session_id = apns_live_activity_outbox.session_id
               AND s.binding_id = apns_live_activity_outbox.binding_id
               AND s.state = 'ending'
               AND s.fleet_instance_id = apns_live_activity_outbox.fleet_instance_id
               AND s.last_rev = apns_live_activity_outbox.target_rev
           )
         RETURNING id`,
        ).get({
          id,
          claim_token: claimToken,
          now: nowMs,
          sending_lease_until: sendingLeaseUntil,
        }) as { id: string } | undefined;
      }

      if (!acquired) {
        stmt(
          `DELETE FROM apns_live_activity_outbox
         WHERE id = ? AND delivery_status = 'claimed' AND owner_token = ?`,
        ).run(id, claimToken);
        return { allowed: false };
      }

      return { allowed: true, row: getOutboxRow(id) };
    })
    .immediate();
}

/**
 * Settle an in-flight `sending` Outbox row atomically in the same
 * `BEGIN IMMEDIATE` transaction as business state machine updates.
 */
export function settleOutboxSendingRow<T>(
  input: {
    id: string;
    claimToken: string;
    nextStatus: 'accepted' | 'rejected' | 'unknown' | 'pending';
    lastErrorReason?: string | null;
    nextAttemptAtMs?: number;
    deleteAfterTransition?: boolean;
    nowMs?: number;
  },
  onTransition?: (row: ApnsLiveActivityOutboxRow) => T,
): { settled: boolean; result?: T } {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  return db
    .transaction(() => {
      const current = getOutboxRow(input.id);
      if (
        !current ||
        current.delivery_status !== 'sending' ||
        current.owner_token !== input.claimToken
      ) {
        return { settled: false };
      }

      const res = stmt(
        `UPDATE apns_live_activity_outbox
       SET delivery_status = ?,
           owner_token = CASE WHEN ? = 'pending' THEN NULL ELSE owner_token END,
           lease_until_ms = CASE WHEN ? = 'pending' THEN NULL ELSE lease_until_ms END,
           next_attempt_at_ms = COALESCE(?, next_attempt_at_ms),
           last_error_reason = ?,
           updated_at_ms = ?
       WHERE id = ? AND delivery_status = 'sending' AND owner_token = ?`,
      ).run(
        input.nextStatus,
        input.nextStatus,
        input.nextStatus,
        input.nextAttemptAtMs ?? null,
        input.lastErrorReason ?? null,
        nowMs,
        input.id,
        input.claimToken,
      );
      if (res.changes === 0) return { settled: false };

      const updatedRow = getOutboxRow(input.id)!;
      const result = onTransition ? onTransition(updatedRow) : undefined;

      if (
        input.deleteAfterTransition &&
        (input.nextStatus === 'accepted' || input.nextStatus === 'rejected')
      ) {
        stmt('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(
          input.id,
        );
      }
      return { settled: true, result };
    })
    .immediate();
}

/**
 * Full 6-state Outbox startup / periodic recovery (RFC-0002 §2.5 table):
 * - `sending` + `start` → `unknown` (NEVER blindly resend `start`!)
 * - `sending` + `end` → `pending` (idempotent retry up to 3 attempts)
 * - `sending` + `update` → deleted (superseded or wait for next coalesce)
 * - `unknown`: keep while start attempt active or within `late_accept_until_ms`;
 *   clean once transitioned to `active`, replaced by new instance, expired past
 *   late window, revoked, or LA disabled
 * - `accepted` / `rejected`: run idempotent completion hook and delete.
 */
export function recoverOutboxStates(
  nowMs = Date.now(),
  options?: {
    onTerminalRow?: (row: ApnsLiveActivityOutboxRow) => void;
    /** Skip resetting `sending` rows when recovering while live sends are running. */
    startup?: boolean;
  },
): {
  sendingStartToUnknown: number;
  sendingEndToPending: number;
  sendingUpdateDropped: number;
  unknownCleaned: number;
  terminalCleaned: number;
} {
  const db = requireDatabase();
  const stats = {
    sendingStartToUnknown: 0,
    sendingEndToPending: 0,
    sendingUpdateDropped: 0,
    unknownCleaned: 0,
    terminalCleaned: 0,
  };

  db.transaction(() => {
    // On cold startup recover ALL `sending` rows; on periodic patrol (including
    // after rollout handover) recover abandoned `sending` rows whose lease expired!
    const sendingRows = (
      options?.startup
        ? stmt(
            "SELECT * FROM apns_live_activity_outbox WHERE delivery_status = 'sending'",
          ).all()
        : stmt(
            "SELECT * FROM apns_live_activity_outbox WHERE delivery_status = 'sending' AND (lease_until_ms IS NULL OR lease_until_ms <= ?)",
          ).all(nowMs)
    ) as ApnsLiveActivityOutboxRow[];

    for (const row of sendingRows) {
      if (row.event_kind === 'start') {
        stmt(
          `UPDATE apns_live_activity_outbox
           SET delivery_status = 'unknown',
               owner_token = NULL,
               lease_until_ms = NULL,
               last_error_reason = COALESCE(last_error_reason, 'sending_lease_abandoned'),
               updated_at_ms = ?
           WHERE id = ? AND delivery_status = 'sending'`,
        ).run(nowMs, row.id);
        stats.sendingStartToUnknown += 1;
      } else if (row.event_kind === 'end') {
        const curState = getDeviceState(row.user_id, row.device_id);
        // Drop obsolete `end` rows superseded by a higher revision (e.g. token rotation).
        if (
          !curState ||
          curState.binding_id !== row.binding_id ||
          curState.fleet_instance_id !== row.fleet_instance_id ||
          curState.state !== 'ending' ||
          curState.last_rev > row.target_rev
        ) {
          stmt('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(
            row.id,
          );
        } else if (row.attempt_count < MAX_END_OUTBOX_ATTEMPTS) {
          const backoff = computeEndRetryBackoffMs(row.attempt_count);
          stmt(
            `UPDATE apns_live_activity_outbox
             SET delivery_status = 'pending',
                 owner_token = NULL,
                 lease_until_ms = NULL,
                 next_attempt_at_ms = ?,
                 updated_at_ms = ?
             WHERE id = ? AND delivery_status = 'sending'`,
          ).run(nowMs + backoff, nowMs, row.id);
          stats.sendingEndToPending += 1;
        } else {
          stmt(
            `UPDATE apns_live_activity_outbox
             SET delivery_status = 'rejected',
                 owner_token = NULL,
                 lease_until_ms = NULL,
                 last_error_reason = 'end_retry_exhausted_after_recovery',
                 updated_at_ms = ?
             WHERE id = ? AND delivery_status = 'sending'`,
          ).run(nowMs, row.id);
        }
      } else {
        stmt('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(row.id);
        stats.sendingUpdateDropped += 1;
      }
    }

    const unknownRows = stmt(
      "SELECT * FROM apns_live_activity_outbox WHERE delivery_status = 'unknown'",
    ).all() as ApnsLiveActivityOutboxRow[];

    for (const row of unknownRows) {
      const policy = getDevicePolicy(row.device_id);
      const state = getDeviceState(row.user_id, row.device_id);
      const bindingValid =
        policy !== undefined &&
        policy.binding_id === row.binding_id &&
        policy.live_activity_enabled === 1;
      const stillPendingThisAttempt =
        state !== undefined &&
        state.binding_id === row.binding_id &&
        state.state === 'start_pending' &&
        state.fleet_instance_id === row.fleet_instance_id &&
        state.start_attempt_id === row.start_attempt_id &&
        (state.start_expires_at_ms ?? 0) > nowMs;
      const inLateAcceptWindow =
        state !== undefined &&
        state.binding_id === row.binding_id &&
        state.state === 'idle' &&
        state.last_timed_out_instance_id === row.fleet_instance_id &&
        state.last_timed_out_attempt_id === row.start_attempt_id &&
        (state.late_accept_until_ms ?? 0) > nowMs;

      if (!bindingValid || (!stillPendingThisAttempt && !inLateAcceptWindow)) {
        stmt('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(row.id);
        stats.unknownCleaned += 1;
      }
    }

    // Finalize terminal `accepted` / `rejected` rows transactionally BEFORE deleting!
    const terminalRows = stmt(
      "SELECT * FROM apns_live_activity_outbox WHERE delivery_status IN ('accepted', 'rejected')",
    ).all() as ApnsLiveActivityOutboxRow[];
    for (const row of terminalRows) {
      const state = getDeviceState(row.user_id, row.device_id);
      if (
        state &&
        state.binding_id === row.binding_id &&
        state.fleet_instance_id === row.fleet_instance_id
      ) {
        if (
          row.event_kind === 'end' &&
          state.state === 'ending' &&
          state.last_rev === row.target_rev
        ) {
          if (row.delivery_status === 'accepted') {
            insertTombstone(
              row.user_id,
              row.device_id,
              row.session_id,
              row.fleet_instance_id,
              nowMs,
            );
            casTemplateC({
              userId: row.user_id,
              deviceId: row.device_id,
              sessionId: row.session_id,
              bindingId: row.binding_id,
              expectedState: 'ending',
              expectedRowVersion: state.row_version,
              expectedInstance: state.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: state.next_start_allowed_at_ms,
              nextRetryCountInCycle: state.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: state.user_dismissed_instance_id,
              nowMs,
            });
          } else {
            const quarantineUntil = Math.min(
              state.instance_started_at_ms + ACTIVITY_MAX_LIFETIME_MS,
              nowMs + END_UNCONFIRMED_QUARANTINE_MS,
            );
            casTemplateC({
              userId: row.user_id,
              deviceId: row.device_id,
              sessionId: row.session_id,
              bindingId: row.binding_id,
              expectedState: 'ending',
              expectedRowVersion: state.row_version,
              expectedInstance: state.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: row.attempt_count,
              nextEndUnconfirmedUntilMs: quarantineUntil,
              nextStartAllowedAtMs: state.next_start_allowed_at_ms,
              nextRetryCountInCycle: state.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: state.user_dismissed_instance_id,
              nowMs,
            });
          }
        } else if (
          row.event_kind === 'start' &&
          row.delivery_status === 'rejected' &&
          state.state === 'start_pending'
        ) {
          casTemplateC({
            userId: row.user_id,
            deviceId: row.device_id,
            sessionId: row.session_id,
            bindingId: row.binding_id,
            expectedState: 'start_pending',
            expectedRowVersion: state.row_version,
            expectedInstance: state.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: state.next_start_allowed_at_ms,
            nextRetryCountInCycle: state.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: state.user_dismissed_instance_id,
            nowMs,
          });
        }
      }
      options?.onTerminalRow?.(row);
      stmt('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(row.id);
      stats.terminalCleaned += 1;
    }
  }).immediate();

  return stats;
}

// ─── Token Table Accessors & Versioned Error Handling ───────────────────

export function getStartTokenForDevice(
  deviceId: string,
): ApnsLiveActivityTokenRow | undefined {
  if (!database) return undefined;
  return stmt(
    `SELECT * FROM apns_live_activity_tokens
     WHERE device_id = ? AND token_kind = 'push_to_start'`,
  ).get(deviceId) as ApnsLiveActivityTokenRow | undefined;
}

export function getUpdateTokenForActivity(
  deviceId: string,
  activityId: string,
): ApnsLiveActivityTokenRow | undefined {
  if (!database) return undefined;
  return stmt(
    `SELECT * FROM apns_live_activity_tokens
     WHERE device_id = ? AND token_kind = 'push_to_update' AND activity_id = ?`,
  ).get(deviceId, activityId) as ApnsLiveActivityTokenRow | undefined;
}

export function listLiveActivityTokensForUser(
  userId: string,
  deviceId?: string,
): ApnsLiveActivityTokenRow[] {
  if (!database) return [];
  if (deviceId) {
    return stmt(
      'SELECT * FROM apns_live_activity_tokens WHERE user_id = ? AND device_id = ?',
    ).all(userId, deviceId) as ApnsLiveActivityTokenRow[];
  }
  return stmt('SELECT * FROM apns_live_activity_tokens WHERE user_id = ?').all(
    userId,
  ) as ApnsLiveActivityTokenRow[];
}

export function getLiveActivityTokenByValue(
  token: string,
): ApnsLiveActivityTokenRow | undefined {
  if (!database) return undefined;
  return stmt('SELECT * FROM apns_live_activity_tokens WHERE token = ?').get(
    token,
  ) as ApnsLiveActivityTokenRow | undefined;
}

export function markLiveActivityTokenSuccess(
  token: string,
  registrationId: string,
  nowMs = Date.now(),
): void {
  stmt(
    `UPDATE apns_live_activity_tokens
     SET last_success_at_ms = ?,
         last_error_reason = NULL,
         consecutive_bad_token_count = 0,
         last_bad_token_at_ms = NULL
     WHERE token = ? AND registration_id = ?`,
  ).run(nowMs, token, registrationId);
}

export function deleteLiveActivityTokenOnUnregistered(
  token: string,
  registrationId: string,
  apnsTimestampMs?: number | null,
  nowMs = Date.now(),
): number {
  const db = requireDatabase();
  return db
    .transaction(() => {
      const existing = getLiveActivityTokenByValue(token);
      if (!existing || existing.registration_id !== registrationId) return 0;

      const changes =
        typeof apnsTimestampMs === 'number' &&
        Number.isFinite(apnsTimestampMs) &&
        apnsTimestampMs > 0
          ? stmt(
              `DELETE FROM apns_live_activity_tokens
             WHERE token = ? AND registration_id = ? AND registered_at_ms <= ?`,
            ).run(token, registrationId, Math.trunc(apnsTimestampMs)).changes
          : stmt(
              `DELETE FROM apns_live_activity_tokens
             WHERE token = ? AND registration_id = ?`,
            ).run(token, registrationId).changes;

      if (changes > 0) {
        stmt(
          `UPDATE apns_device_policies
         SET binding_token_revision = binding_token_revision + 1,
             updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ?`,
        ).run(nowMs, existing.device_id, existing.binding_id);
      }
      return changes;
    })
    .immediate();
}

export function recordLiveActivityBadDeviceToken(
  token: string,
  registrationId: string,
  attemptStartedAtMs: number,
): { incremented: boolean; removed: boolean; count: number } {
  const db = requireDatabase();
  return db
    .transaction(() => {
      const existing = getLiveActivityTokenByValue(token);
      if (!existing || existing.registration_id !== registrationId) {
        return { incremented: false, removed: false, count: 0 };
      }
      const upd = stmt(
        `UPDATE apns_live_activity_tokens
       SET consecutive_bad_token_count = consecutive_bad_token_count + 1,
           last_bad_token_at_ms = ?,
           last_error_reason = 'BadDeviceToken'
       WHERE token = ?
         AND registration_id = ?
         AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
         AND (last_bad_token_at_ms IS NULL OR (? - last_bad_token_at_ms) >= 600000)`,
      ).run(
        attemptStartedAtMs,
        token,
        registrationId,
        attemptStartedAtMs,
        attemptStartedAtMs,
      );

      const row = stmt(
        `SELECT consecutive_bad_token_count
       FROM apns_live_activity_tokens
       WHERE token = ? AND registration_id = ?`,
      ).get(token, registrationId) as
        | { consecutive_bad_token_count: number }
        | undefined;
      const count = row?.consecutive_bad_token_count ?? 0;
      if (count >= 3) {
        const del = stmt(
          `DELETE FROM apns_live_activity_tokens
         WHERE token = ?
           AND registration_id = ?
           AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
           AND consecutive_bad_token_count >= 3`,
        ).run(token, registrationId, attemptStartedAtMs);
        if (del.changes > 0) {
          stmt(
            `UPDATE apns_device_policies
           SET binding_token_revision = binding_token_revision + 1,
               updated_at_ms = ?
           WHERE device_id = ? AND binding_id = ?`,
          ).run(attemptStartedAtMs, existing.device_id, existing.binding_id);
        }
        return {
          incremented: upd.changes > 0,
          removed: del.changes > 0,
          count,
        };
      }
      return { incremented: upd.changes > 0, removed: false, count };
    })
    .immediate();
}

export function recordLiveActivityDiagnosticError(
  token: string,
  registrationId: string,
  reason: string,
): void {
  stmt(
    `UPDATE apns_live_activity_tokens
     SET last_error_reason = ?
     WHERE token = ? AND registration_id = ?`,
  ).run(reason.slice(0, 200), token, registrationId);
}

// ─── Policy, Presence & Token Protocol Transactions ─────────────────────

export type UpdateDevicePolicyResult =
  | {
      ok: true;
      applied: boolean;
      binding_id: string;
      policy: ConfirmedDevicePolicy;
      privacyEpochAdvanced: boolean;
      liveActivityDisabledTransition: boolean;
      resetPendingStartToIdle: boolean;
      shouldReevaluateStart: boolean;
      shouldTriggerEnd: boolean;
      shouldTriggerRedactedUpdate: boolean;
      shouldRestartForFull: boolean;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 409;
      code:
        | 'invalid_minimum_privacy_epoch'
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'rebind_required';
    };

/**
 * `PUT /api/push/apns/device-policy` atomic transaction (RFC-0002 §2.4).
 * Synchronously handles `privacy_epoch` advancement against `start_pending`
 * and `active` instances in the SAME `BEGIN IMMEDIATE` transaction.
 */
export function updateApnsDevicePolicy(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  policyRevision: number;
  minimumPrivacyEpoch?: number;
  privacyMode: PrivacyMode;
  badgeEnabled: boolean;
  timeSensitiveEnabled: boolean;
  liveActivityEnabled: boolean;
  supportsVersionedWorkItemActions?: boolean;
  userId: string;
  sessionId: string;
  globalHidePreview: boolean;
  hasActiveWork: boolean;
  /** Optional transactional payload builders so active state CAS + Outbox commit atomically with policy! */
  buildRedactedUpdatePayloadJson?: (meta: {
    rev: number;
    eventTs: number;
  }) => string;
  buildEndPayloadJson?: (meta: {
    rev: number;
    eventTs: number;
    redacted: boolean;
  }) => string;
  nowMs?: number;
}): UpdateDevicePolicyResult {
  if (
    input.minimumPrivacyEpoch !== undefined &&
    (!Number.isInteger(input.minimumPrivacyEpoch) ||
      input.minimumPrivacyEpoch < 1 ||
      input.minimumPrivacyEpoch > MAX_PRIVACY_EPOCH)
  ) {
    return { ok: false, status: 400, code: 'invalid_minimum_privacy_epoch' };
  }

  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();

  return db
    .transaction((): UpdateDevicePolicyResult => {
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;

      const current = auth.policy;
      if (input.policyRevision <= current.policy_revision) {
        return {
          ok: true,
          applied: false,
          binding_id: current.binding_id,
          policy: toConfirmedDevicePolicy(current, input.globalHidePreview),
          privacyEpochAdvanced: false,
          liveActivityDisabledTransition: false,
          resetPendingStartToIdle: false,
          shouldReevaluateStart: false,
          shouldTriggerEnd: false,
          shouldTriggerRedactedUpdate: false,
          shouldRestartForFull: false,
        };
      }

      const privacyModeChanged = input.privacyMode !== current.privacy_mode;
      const nextPrivacyEpoch = Math.max(
        current.privacy_epoch + (privacyModeChanged ? 1 : 0),
        input.minimumPrivacyEpoch ?? current.privacy_epoch,
      );
      if (nextPrivacyEpoch > MAX_PRIVACY_EPOCH) {
        return { ok: false, status: 409, code: 'rebind_required' };
      }

      const nextLease =
        input.privacyMode === 'full' ? nowMs + FULL_PREVIEW_LEASE_MS : null;

      const nextSupportsV2 =
        input.supportsVersionedWorkItemActions !== undefined
          ? input.supportsVersionedWorkItemActions
            ? 1
            : 0
          : current.supports_versioned_work_item_actions;

      stmt(
        `UPDATE apns_device_policies
       SET policy_revision = ?,
           privacy_epoch = ?,
           privacy_mode = ?,
           full_preview_lease_until_ms = ?,
           badge_enabled = ?,
           time_sensitive_enabled = ?,
           live_activity_enabled = ?,
           supports_versioned_work_item_actions = ?,
           updated_at_ms = ?
       WHERE device_id = ? AND binding_id = ? AND policy_revision < ?`,
      ).run(
        input.policyRevision,
        nextPrivacyEpoch,
        input.privacyMode,
        nextLease,
        input.badgeEnabled ? 1 : 0,
        input.timeSensitiveEnabled ? 1 : 0,
        input.liveActivityEnabled ? 1 : 0,
        nextSupportsV2,
        nowMs,
        input.deviceId,
        input.bindingId,
        input.policyRevision,
      );

      const updated = getDevicePolicy(input.deviceId)!;
      const privacyEpochAdvanced = nextPrivacyEpoch > current.privacy_epoch;
      const liveActivityDisabledTransition =
        current.live_activity_enabled === 1 && !input.liveActivityEnabled;

      let resetPendingStartToIdle = false;
      let shouldReevaluateStart = false;
      let shouldTriggerEnd = false;
      let shouldTriggerRedactedUpdate = false;
      let shouldRestartForFull = false;

      const state = getDeviceState(input.userId, input.deviceId);

      if (liveActivityDisabledTransition && state) {
        if (state.state === 'start_pending') {
          insertTombstone(
            input.userId,
            input.deviceId,
            input.sessionId,
            state.fleet_instance_id,
            nowMs,
          );
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            state.fleet_instance_id,
            ['pending', 'claimed', 'unknown'],
          );
          casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            expectedState: 'start_pending',
            expectedRowVersion: state.row_version,
            expectedInstance: state.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: state.next_start_allowed_at_ms,
            nextRetryCountInCycle: state.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: state.user_dismissed_instance_id,
            nowMs,
          });
        } else if (
          state.state === 'idle' &&
          state.last_timed_out_instance_id !== null
        ) {
          // Revoke late-takeover credentials & tombstone the canceled timed-out
          // instance so disable -> re-enable -> old update-token can NEVER resurrect it!
          insertTombstone(
            input.userId,
            input.deviceId,
            input.sessionId,
            state.last_timed_out_instance_id,
            nowMs,
          );
          casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            expectedState: 'idle',
            expectedRowVersion: state.row_version,
            expectedInstance: state.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: state.next_start_allowed_at_ms,
            nextRetryCountInCycle: state.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: state.user_dismissed_instance_id,
            nowMs,
          });
        } else if (state.state === 'active') {
          if (input.buildEndPayloadJson) {
            const nextRev = state.last_rev + 1;
            const nextTs = Math.max(
              Math.floor(nowMs / 1000),
              state.last_event_ts + 1,
            );
            const cas = casTemplateA({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedInstance: state.fleet_instance_id,
              expectedState: 'active',
              expectedActivityId: state.primary_activity_id,
              expectedRowVersion: state.row_version,
              nextState: 'ending',
              primaryActivityId: state.primary_activity_id,
              nextRestartAfterEnd: 0,
              nextRev,
              nextTs,
              nowMs,
            });
            if (cas) {
              deleteOutboxRowsByStatus(
                input.userId,
                input.deviceId,
                state.fleet_instance_id,
                ['pending', 'claimed'],
                'update',
              );
              enqueueOutboxEvent({
                userId: input.userId,
                deviceId: input.deviceId,
                sessionId: input.sessionId,
                bindingId: input.bindingId,
                fleetInstanceId: state.fleet_instance_id,
                eventKind: 'end',
                targetRev: cas.last_rev,
                targetEventTs: cas.last_event_ts,
                payloadJson: input.buildEndPayloadJson({
                  rev: cas.last_rev,
                  eventTs: cas.last_event_ts,
                  redacted:
                    input.privacyMode !== 'full' || input.globalHidePreview,
                }),
                nowMs,
              });
            }
          } else {
            shouldTriggerEnd = true;
          }
        }
      } else if (
        privacyEpochAdvanced &&
        state &&
        state.created_privacy_epoch !== nextPrivacyEpoch
      ) {
        if (state.state === 'start_pending') {
          const outboxRows = listOutboxRowsForInstance(
            input.userId,
            input.deviceId,
            state.fleet_instance_id,
          );
          const remoteUnsentOutbox =
            state.claim_source === 'remote' &&
            outboxRows.length > 0 &&
            outboxRows.every(
              (r) =>
                r.delivery_status === 'pending' ||
                r.delivery_status === 'claimed',
            );
          if (remoteUnsentOutbox) {
            // ① Remote start_pending with unsent Outbox → cancel Outbox & reset idle.
            // Refund any consumed cooldown retry & clear cooldown so the immediate
            // replacement in the new privacy_epoch is not blocked by B2's `< 1` guard!
            deleteOutboxRowsByStatus(
              input.userId,
              input.deviceId,
              state.fleet_instance_id,
              ['pending', 'claimed'],
            );
            casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: 'start_pending',
              expectedRowVersion: state.row_version,
              expectedInstance: state.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
              nextStartAllowedAtMs: null,
              nextRetryCountInCycle: Math.max(
                0,
                state.start_retry_count_in_cycle - 1,
              ),
              nextTimedOutInstanceId: state.last_timed_out_instance_id,
              nextTimedOutAttemptId: state.last_timed_out_attempt_id,
              nextLateAcceptUntilMs: state.late_accept_until_ms,
              nextDismissedId: state.user_dismissed_instance_id,
              nowMs,
            });
            resetPendingStartToIdle = true;
            if (input.hasActiveWork && input.liveActivityEnabled) {
              shouldReevaluateStart = true;
            }
          } else {
            // ② Remote sending/unknown/accepted/cleaned or local claim → mark pending_end=1 (+ restart_after_end if active work).
            casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: 'start_pending',
              expectedRowVersion: state.row_version,
              expectedInstance: state.fleet_instance_id,
              nextState: 'start_pending',
              nextClaimSource: state.claim_source,
              nextPrimaryActivityId: state.primary_activity_id,
              nextStartAttemptId: state.start_attempt_id,
              nextStartExpiresAtMs: state.start_expires_at_ms,
              nextPendingEnd: 1,
              nextRestartAfterEnd:
                input.hasActiveWork && input.liveActivityEnabled
                  ? 1
                  : state.restart_after_end
                    ? 1
                    : 0,
              nextEndRetryCount: state.end_retry_count,
              nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
              nextStartAllowedAtMs: state.next_start_allowed_at_ms,
              nextRetryCountInCycle: state.start_retry_count_in_cycle,
              nextTimedOutInstanceId: state.last_timed_out_instance_id,
              nextTimedOutAttemptId: state.last_timed_out_attempt_id,
              nextLateAcceptUntilMs: state.late_accept_until_ms,
              nextDismissedId: state.user_dismissed_instance_id,
              nowMs,
            });
          }
        } else if (state.state === 'active') {
          const nextRev = state.last_rev + 1;
          const nextTs = Math.max(
            Math.floor(nowMs / 1000),
            state.last_event_ts + 1,
          );
          if (input.privacyMode === 'redacted') {
            if (input.buildRedactedUpdatePayloadJson) {
              const cas = casTemplateA({
                userId: input.userId,
                deviceId: input.deviceId,
                sessionId: input.sessionId,
                bindingId: input.bindingId,
                expectedInstance: state.fleet_instance_id,
                expectedState: 'active',
                expectedActivityId: state.primary_activity_id,
                expectedRowVersion: state.row_version,
                nextState: 'active',
                primaryActivityId: state.primary_activity_id,
                nextRestartAfterEnd: state.restart_after_end ? 1 : 0,
                nextRev,
                nextTs,
                nowMs,
              });
              if (cas) {
                deleteOutboxRowsByStatus(
                  input.userId,
                  input.deviceId,
                  state.fleet_instance_id,
                  ['pending'],
                  'update',
                );
                enqueueOutboxEvent({
                  userId: input.userId,
                  deviceId: input.deviceId,
                  sessionId: input.sessionId,
                  bindingId: input.bindingId,
                  fleetInstanceId: state.fleet_instance_id,
                  eventKind: 'update',
                  targetRev: cas.last_rev,
                  targetEventTs: cas.last_event_ts,
                  payloadJson: input.buildRedactedUpdatePayloadJson({
                    rev: cas.last_rev,
                    eventTs: cas.last_event_ts,
                  }),
                  nowMs,
                });
              }
            } else {
              shouldTriggerRedactedUpdate = true;
            }
          } else if (
            input.privacyMode === 'full' &&
            input.liveActivityEnabled
          ) {
            if (input.buildEndPayloadJson) {
              const cas = casTemplateA({
                userId: input.userId,
                deviceId: input.deviceId,
                sessionId: input.sessionId,
                bindingId: input.bindingId,
                expectedInstance: state.fleet_instance_id,
                expectedState: 'active',
                expectedActivityId: state.primary_activity_id,
                expectedRowVersion: state.row_version,
                nextState: 'ending',
                primaryActivityId: state.primary_activity_id,
                nextRestartAfterEnd: input.hasActiveWork ? 1 : 0,
                nextRev,
                nextTs,
                nowMs,
              });
              if (cas) {
                deleteOutboxRowsByStatus(
                  input.userId,
                  input.deviceId,
                  state.fleet_instance_id,
                  ['pending', 'claimed'],
                  'update',
                );
                enqueueOutboxEvent({
                  userId: input.userId,
                  deviceId: input.deviceId,
                  sessionId: input.sessionId,
                  bindingId: input.bindingId,
                  fleetInstanceId: state.fleet_instance_id,
                  eventKind: 'end',
                  targetRev: cas.last_rev,
                  targetEventTs: cas.last_event_ts,
                  payloadJson: input.buildEndPayloadJson({
                    rev: cas.last_rev,
                    eventTs: cas.last_event_ts,
                    redacted: true,
                  }),
                  nowMs,
                });
              }
            } else {
              shouldRestartForFull = true;
            }
          }
        }
      }

      return {
        ok: true,
        applied: true,
        binding_id: updated.binding_id,
        policy: toConfirmedDevicePolicy(updated, input.globalHidePreview),
        privacyEpochAdvanced,
        liveActivityDisabledTransition,
        resetPendingStartToIdle,
        shouldReevaluateStart,
        shouldTriggerEnd,
        shouldTriggerRedactedUpdate,
        shouldRestartForFull,
      };
    })
    .immediate();
}

export type UpdateDevicePresenceResult =
  | {
      ok: true;
      ttl_seconds: number;
      full_preview_lease_until_ms: number | null;
      global_hide_preview: boolean;
      transitionedFgToBg: boolean;
      leaseRenewed: boolean;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code: 'session_invalid' | 'invalid_device_secret' | 'binding_mismatch';
    };

/**
 * `POST /api/push/apns/device-presence` (RFC-0002 §2.4).
 * Default ONLY refreshes 90s presence TTL — NEVER implicitly renews plaintext lease!
 */
export function updateApnsDevicePresence(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  foreground: boolean;
  visibleChatJid?: string | null;
  visibleAgentId?: string | null;
  renewFullPreview?: boolean;
  expectedPolicyRevision?: number;
  userId: string;
  sessionId: string;
  globalHidePreview: boolean;
  nowMs?: number;
}): UpdateDevicePresenceResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();

  return db
    .transaction((): UpdateDevicePresenceResult => {
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;

      const prev = readDevicePresenceRecord(input.deviceId);
      // Treat ANY prior foreground record for the same binding as a foreground->background
      // transition even if its 90s TTL just elapsed before patrol consumed it!
      const wasForeground =
        Boolean(prev) &&
        prev!.bindingId === input.bindingId &&
        prev!.foreground;

      const nextPresence: DevicePresenceRecord = {
        userId: input.userId,
        sessionId: input.sessionId,
        deviceId: input.deviceId,
        bindingId: input.bindingId,
        foreground: input.foreground,
        visibleChatJid: input.visibleChatJid ?? null,
        visibleAgentId: input.visibleAgentId ?? null,
        updatedAtMs: nowMs,
        expiresAtMs: nowMs + DEVICE_PRESENCE_TTL_SECONDS * 1000,
      };
      writeDevicePresenceRecord(nextPresence);

      let leaseUntilMs = auth.policy.full_preview_lease_until_ms;
      let leaseRenewed = false;
      if (
        input.renewFullPreview === true &&
        !input.globalHidePreview &&
        auth.policy.privacy_mode === 'full' &&
        input.expectedPolicyRevision !== undefined &&
        auth.policy.policy_revision === input.expectedPolicyRevision
      ) {
        leaseUntilMs = nowMs + FULL_PREVIEW_LEASE_MS;
        stmt(
          `UPDATE apns_device_policies
         SET full_preview_lease_until_ms = ?, updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ? AND policy_revision = ?`,
        ).run(
          leaseUntilMs,
          nowMs,
          input.deviceId,
          input.bindingId,
          input.expectedPolicyRevision,
        );
        leaseRenewed = true;
      }

      return {
        ok: true,
        ttl_seconds: DEVICE_PRESENCE_TTL_SECONDS,
        full_preview_lease_until_ms: leaseUntilMs,
        global_hide_preview: input.globalHidePreview,
        transitionedFgToBg: wasForeground && !input.foreground,
        leaseRenewed,
      };
    })
    .immediate();
}

const DEVICE_PRESENCE_STATE_PREFIX = 'apns_presence:';

function readDevicePresenceRecord(
  deviceId: string,
): DevicePresenceRecord | null {
  if (database) {
    try {
      const row = database
        .prepare('SELECT value FROM router_state WHERE key = ? LIMIT 1')
        .get(`${DEVICE_PRESENCE_STATE_PREFIX}${deviceId}`) as
        | { value: string }
        | undefined;
      if (row?.value) {
        const parsed = JSON.parse(row.value) as DevicePresenceRecord;
        if (
          parsed &&
          typeof parsed.deviceId === 'string' &&
          typeof parsed.bindingId === 'string' &&
          typeof parsed.expiresAtMs === 'number'
        ) {
          devicePresenceMap.set(deviceId, parsed);
          return parsed;
        }
      }
      devicePresenceMap.delete(deviceId);
      return null;
    } catch {
      /* fall back to in-memory cache */
    }
  }
  return devicePresenceMap.get(deviceId) ?? null;
}

function deleteDevicePresenceRecord(deviceId: string): void {
  devicePresenceMap.delete(deviceId);
  if (database) {
    try {
      database
        .prepare('DELETE FROM router_state WHERE key = ?')
        .run(`${DEVICE_PRESENCE_STATE_PREFIX}${deviceId}`);
    } catch {
      /* best effort */
    }
  }
}

function writeDevicePresenceRecord(rec: DevicePresenceRecord): void {
  devicePresenceMap.set(rec.deviceId, rec);
  if (database) {
    try {
      database
        .prepare(
          'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
        )
        .run(
          `${DEVICE_PRESENCE_STATE_PREFIX}${rec.deviceId}`,
          JSON.stringify(rec),
        );
    } catch {
      /* best effort */
    }
  }
}

export function getDevicePresence(
  deviceId: string,
  nowMs = Date.now(),
): DevicePresenceRecord | null {
  const rec = readDevicePresenceRecord(deviceId);
  if (!rec) return null;
  if (rec.expiresAtMs <= nowMs) {
    // Do NOT delete here: leave expired foreground records for patrol's
    // `consumeExpiredForegroundPresences()` to observe and trigger Push-to-Start!
    return null;
  }
  return rec;
}

export function isDeviceInForeground(
  deviceId: string,
  bindingId: string,
  nowMs = Date.now(),
): boolean {
  const rec = getDevicePresence(deviceId, nowMs);
  return Boolean(rec && rec.bindingId === bindingId && rec.foreground);
}

/**
 * Consume & delete foreground presence leases that have expired (`expiresAtMs <= nowMs`),
 * reading from shared SQLite state so promoted rollout slots observe leases created
 * on the draining peer!
 */
export function consumeExpiredForegroundPresences(
  nowMs = Date.now(),
): Array<{ userId: string; deviceId: string; bindingId: string }> {
  const expired: Array<{
    userId: string;
    deviceId: string;
    bindingId: string;
  }> = [];
  if (database) {
    try {
      const rows = database
        .prepare(
          "SELECT key, value FROM router_state WHERE key LIKE 'apns_presence:%'",
        )
        .all() as Array<{ key: string; value: string }>;
      for (const row of rows) {
        try {
          const rec = JSON.parse(row.value) as DevicePresenceRecord;
          if (
            !rec ||
            typeof rec.expiresAtMs !== 'number' ||
            rec.expiresAtMs <= nowMs
          ) {
            const del = database
              .prepare('DELETE FROM router_state WHERE key = ? AND value = ?')
              .run(row.key, row.value);
            if (rec?.deviceId) devicePresenceMap.delete(rec.deviceId);
            if (del.changes > 0 && rec?.foreground) {
              expired.push({
                userId: rec.userId,
                deviceId: rec.deviceId,
                bindingId: rec.bindingId,
              });
            }
          }
        } catch {
          database
            .prepare('DELETE FROM router_state WHERE key = ?')
            .run(row.key);
        }
      }
      return expired;
    } catch {
      /* fallback to in-memory map */
    }
  }
  for (const [deviceId, rec] of devicePresenceMap.entries()) {
    if (rec.expiresAtMs <= nowMs) {
      devicePresenceMap.delete(deviceId);
      if (rec.foreground) {
        expired.push({
          userId: rec.userId,
          deviceId: rec.deviceId,
          bindingId: rec.bindingId,
        });
      }
    }
  }
  return expired;
}

export function clearDevicePresenceForTests(): void {
  devicePresenceMap.clear();
  if (database) {
    try {
      database
        .prepare("DELETE FROM router_state WHERE key LIKE 'apns_presence:%'")
        .run();
    } catch {
      /* ignore */
    }
  }
}

// ─── Start Token & Update Token Registration (§2.3 Exact Order) ─────────

export type RegisterStartTokenResult =
  | {
      ok: true;
      registration_id: string;
      token_invalidated?: boolean;
      start_token_op_seq: number;
      binding_token_revision: number;
      replayed: boolean;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code:
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'stale_token_op_seq'
        | 'live_activity_disabled';
    };

export function registerLiveActivityStartToken(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  startTokenOpSeq: number;
  pushToStartToken: string;
  bundleId: string;
  environment: ApnsEnvironment;
  userId: string;
  sessionId: string;
  nowMs?: number;
}): RegisterStartTokenResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const normalizedToken = input.pushToStartToken.toLowerCase();
  const payloadHash = sha256Hex(
    JSON.stringify({
      op: 'start-token',
      token: normalizedToken,
      bundleId: input.bundleId,
      environment: input.environment,
    }),
  );

  return db
    .transaction((): RegisterStartTokenResult => {
      // Step 0: Verify active binding BEFORE any idempotency shortcut.
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;

      const { installation, policy } = auth;

      // Step 1: Exact replay (same seq + same payloadHash) → do NOT rewrite or bump revision.
      if (
        input.startTokenOpSeq === installation.start_token_op_seq &&
        installation.start_token_payload_hash === payloadHash
      ) {
        const currentRow = getStartTokenForDevice(input.deviceId);
        const tokenInvalidated =
          !currentRow ||
          currentRow.registration_id !==
            installation.start_token_last_registration_id;
        return {
          ok: true,
          registration_id:
            currentRow?.registration_id ??
            installation.start_token_last_registration_id ??
            '',
          ...(tokenInvalidated ? { token_invalidated: true } : {}),
          start_token_op_seq: installation.start_token_op_seq,
          binding_token_revision: policy.binding_token_revision,
          replayed: true,
        };
      }

      // Step 2: Reject lower seq or same seq with different payload.
      if (input.startTokenOpSeq <= installation.start_token_op_seq) {
        return { ok: false, status: 409, code: 'stale_token_op_seq' };
      }

      // Step 4: Recoverable start token lifecycle check.
      if (
        installation.start_token_deleted_at_ms !== null &&
        policy.live_activity_enabled !== 1
      ) {
        return { ok: false, status: 409, code: 'live_activity_disabled' };
      }

      const registrationId = crypto.randomUUID();

      // Update watermark & clear start_token_deleted_at_ms if re-enabling.
      stmt(
        `UPDATE apns_device_installations
       SET start_token_op_seq = ?,
           start_token_payload_hash = ?,
           start_token_last_registration_id = ?,
           start_token_deleted_at_ms = NULL,
           updated_at_ms = ?
       WHERE device_id = ?`,
      ).run(
        input.startTokenOpSeq,
        payloadHash,
        registrationId,
        nowMs,
        input.deviceId,
      );

      // Clear any PK conflict on `token` owned by a stale/different row.
      stmt(
        `DELETE FROM apns_live_activity_tokens
       WHERE token = ? AND NOT (device_id = ? AND token_kind = 'push_to_start')`,
      ).run(normalizedToken, input.deviceId);

      stmt(
        `INSERT INTO apns_live_activity_tokens (
         token, token_kind, user_id, session_id, binding_id, device_id,
         account_hash, activity_id, fleet_instance_id, bundle_id, environment,
         registration_id, token_op_seq, registered_at_ms,
         last_success_at_ms, last_error_reason, consecutive_bad_token_count, last_bad_token_at_ms
       ) VALUES (?, 'push_to_start', ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL)
       ON CONFLICT(device_id, token_kind) WHERE token_kind = 'push_to_start'
       DO UPDATE SET
         token = excluded.token,
         user_id = excluded.user_id,
         session_id = excluded.session_id,
         binding_id = excluded.binding_id,
         account_hash = excluded.account_hash,
         bundle_id = excluded.bundle_id,
         environment = excluded.environment,
         registration_id = excluded.registration_id,
         token_op_seq = excluded.token_op_seq,
         registered_at_ms = excluded.registered_at_ms,
         last_success_at_ms = NULL,
         last_error_reason = NULL,
         consecutive_bad_token_count = 0,
         last_bad_token_at_ms = NULL
       WHERE excluded.token_op_seq > apns_live_activity_tokens.token_op_seq`,
      ).run(
        normalizedToken,
        input.userId,
        input.sessionId,
        input.bindingId,
        input.deviceId,
        policy.account_hash,
        input.bundleId,
        input.environment,
        registrationId,
        input.startTokenOpSeq,
        nowMs,
      );

      // Step 7: Atomically increment binding_token_revision.
      const revRow = stmt(
        `UPDATE apns_device_policies
       SET binding_token_revision = binding_token_revision + 1,
           updated_at_ms = ?
       WHERE device_id = ? AND binding_id = ?
       RETURNING binding_token_revision`,
      ).get(nowMs, input.deviceId, input.bindingId) as {
        binding_token_revision: number;
      };

      return {
        ok: true,
        registration_id: registrationId,
        start_token_op_seq: input.startTokenOpSeq,
        binding_token_revision: revRow.binding_token_revision,
        replayed: false,
      };
    })
    .immediate();
}

export type ClaimLiveActivityResult =
  | {
      ok: true;
      fleet_instance_id: string;
      binding_tag: string;
      privacy_epoch: number;
      start_attempt_id: string;
      rev: number;
      event_ts: number;
      row_version: number;
      state: LiveActivityDeviceLifecycleState;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code:
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'live_activity_disabled'
        | 'claim_conflict';
      current_state?: LiveActivityDeviceLifecycleState;
      row_version?: number;
    };

/**
 * `POST /api/push/apns/live-activity/claim` — foreground exclusive start claim
 * using Template B1/B2 (`idle → start_pending(local, expires=+60s)`).
 */
export function claimLiveActivity(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  userId: string;
  sessionId: string;
  nowMs?: number;
}): ClaimLiveActivityResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  return db
    .transaction((): ClaimLiveActivityResult => {
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;
      const { policy } = auth;
      if (policy.live_activity_enabled !== 1) {
        return { ok: false, status: 409, code: 'live_activity_disabled' };
      }

      const existing = getDeviceState(input.userId, input.deviceId);
      const newInstance = randomHex16();

      let cas: CasReturningRow | null = null;
      if (!existing) {
        cas = casTemplateB1({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          claimSource: 'local',
          newInstance,
          policyPrivacyEpoch: policy.privacy_epoch,
          nextTs: Math.max(1, nowSec),
          startAttemptId: LOCAL_CLAIM_START_ATTEMPT_ID,
          startExpiresAtMs: nowMs + LOCAL_CLAIM_EXPIRES_MS,
          nowMs,
        });
      } else if (existing.state === 'idle') {
        cas = casTemplateB2({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          claimSource: 'local',
          newInstance,
          policyPrivacyEpoch: policy.privacy_epoch,
          nextTs: Math.max(1, nowSec),
          startAttemptId: LOCAL_CLAIM_START_ATTEMPT_ID,
          startExpiresAtMs: nowMs + LOCAL_CLAIM_EXPIRES_MS,
          isTimeoutRetry: 0,
          expectedRowVersion: existing.row_version,
          nowMs,
        });
      }

      if (!cas) {
        const latest = getDeviceState(input.userId, input.deviceId);
        return {
          ok: false,
          status: 409,
          code: 'claim_conflict',
          current_state: latest?.state,
          row_version: latest?.row_version,
        };
      }

      return {
        ok: true,
        fleet_instance_id: newInstance,
        binding_tag: policy.binding_tag,
        privacy_epoch: policy.privacy_epoch,
        start_attempt_id: LOCAL_CLAIM_START_ATTEMPT_ID,
        rev: cas.last_rev,
        event_ts: cas.last_event_ts,
        row_version: cas.row_version,
        state: 'start_pending',
      };
    })
    .immediate();
}

export type RegisterUpdateTokenResult =
  | {
      ok: true;
      registration_id: string;
      token_invalidated?: boolean;
      fleet_instance_id: string;
      created_privacy_epoch: number;
      rev: number;
      event_ts: number;
      row_version: number;
      binding_token_revision: number;
      state: LiveActivityDeviceLifecycleState;
      should_end: boolean;
      replayed: boolean;
      /** Caller should enqueue/send an immediate end push if true. */
      transitionedToEnding: boolean;
      acceptedActive: boolean;
    }
  | {
      ok: false;
      status: 401 | 403 | 409;
      code:
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'stale_token_op_seq'
        | 'activity_deleted';
    };

/**
 * `POST /api/push/apns/live-activity/update-token` (RFC-0002 §2.3 & §2.4):
 * - Enforces §2.3 exact ordering (binding check → idempotent replay with LIVE
 *   `should_end` recomputation → strict seq reject → permanent `activity_deleted`);
 * - Implements the exact 4-way classification so stale/non-primary activities
 *   NEVER mutate the authoritative device_state row or Outbox!
 */
export function registerLiveActivityUpdateToken(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  activityId: string;
  fleetInstanceId: string;
  startAttemptId: string;
  pushToken: string;
  tokenOpSeq: number;
  bundleId: string;
  environment: ApnsEnvironment;
  userId: string;
  sessionId: string;
  hasActiveWork: boolean;
  /** Optional builder for immediate `outbox('end')` payload when transitioning to `ending`. */
  buildEndPayloadJson?: (meta: {
    rev: number;
    eventTs: number;
    redacted: boolean;
  }) => string;
  nowMs?: number;
}): RegisterUpdateTokenResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const normalizedToken = input.pushToken.toLowerCase();
  const payloadHash = sha256Hex(
    JSON.stringify({
      op: 'update-token',
      activityId: input.activityId,
      fleetInstanceId: input.fleetInstanceId,
      startAttemptId: input.startAttemptId,
      token: normalizedToken,
      bundleId: input.bundleId,
      environment: input.environment,
    }),
  );

  return db
    .transaction((): RegisterUpdateTokenResult => {
      // Step 0: Verify active binding BEFORE any idempotency shortcut.
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;
      const { policy } = auth;

      const watermark = stmt(
        `SELECT * FROM apns_live_activity_token_watermarks
       WHERE binding_id = ? AND activity_id = ?`,
      ).get(input.bindingId, input.activityId) as
        | ApnsLiveActivityTokenWatermarkRow
        | undefined;

      const evaluateLiveShouldEnd = (): {
        shouldEnd: boolean;
        state: LiveActivityDeviceLifecycleState;
        rev: number;
        eventTs: number;
        rowVersion: number;
        createdPrivacyEpoch: number;
      } => {
        const s = getDeviceState(input.userId, input.deviceId);
        if (!s || s.binding_id !== input.bindingId) {
          return {
            shouldEnd: true,
            state: 'idle',
            rev: 0,
            eventTs: 0,
            rowVersion: 0,
            createdPrivacyEpoch: policy.privacy_epoch,
          };
        }
        const tombstoned = isTombstoned(
          input.userId,
          input.deviceId,
          input.fleetInstanceId,
          nowMs,
        );
        if (tombstoned || policy.live_activity_enabled !== 1) {
          return {
            shouldEnd: true,
            state: s.state,
            rev: s.last_rev,
            eventTs: s.last_event_ts,
            rowVersion: s.row_version,
            createdPrivacyEpoch: s.created_privacy_epoch,
          };
        }
        const isAuthoritativeInstance =
          s.fleet_instance_id === input.fleetInstanceId &&
          (s.state === 'active' || s.state === 'start_pending') &&
          (s.state !== 'start_pending' ||
            s.start_attempt_id === input.startAttemptId);
        const isPrimaryActivity =
          s.primary_activity_id === null ||
          s.primary_activity_id === input.activityId;
        const epochMatches =
          s.created_privacy_epoch === policy.privacy_epoch ||
          (s.state === 'active' && policy.privacy_mode === 'redacted');
        const valid =
          isAuthoritativeInstance &&
          isPrimaryActivity &&
          epochMatches &&
          s.pending_end === 0;
        return {
          shouldEnd: !valid,
          state: s.state,
          rev: s.last_rev,
          eventTs: s.last_event_ts,
          rowVersion: s.row_version,
          createdPrivacyEpoch: s.created_privacy_epoch,
        };
      };

      // Step 1: Exact replay → do NOT rewrite token or bump binding_token_revision,
      // BUT recompute authoritative `should_end` and `token_invalidated` LIVE from DB!
      if (
        watermark &&
        input.tokenOpSeq === watermark.max_token_op_seq &&
        watermark.last_payload_hash === payloadHash
      ) {
        const currentTokenRow = getUpdateTokenForActivity(
          input.deviceId,
          input.activityId,
        );
        const tokenInvalidated =
          !currentTokenRow ||
          currentTokenRow.registration_id !== watermark.last_registration_id;
        const live = evaluateLiveShouldEnd();
        return {
          ok: true,
          registration_id:
            currentTokenRow?.registration_id ??
            watermark.last_registration_id ??
            '',
          ...(tokenInvalidated ? { token_invalidated: true } : {}),
          fleet_instance_id: input.fleetInstanceId,
          created_privacy_epoch: live.createdPrivacyEpoch,
          rev: live.rev,
          event_ts: live.eventTs,
          row_version: live.rowVersion,
          binding_token_revision: policy.binding_token_revision,
          state: live.state,
          should_end: live.shouldEnd,
          replayed: true,
          transitionedToEnding: false,
          acceptedActive: false,
        };
      }

      // Step 2: Strict seq rejection (lower or same seq with different payload).
      if (watermark && input.tokenOpSeq <= watermark.max_token_op_seq) {
        return { ok: false, status: 409, code: 'stale_token_op_seq' };
      }

      // Step 3: Per-activity permanent termination.
      if (watermark && watermark.deleted_at_ms !== null) {
        return { ok: false, status: 409, code: 'activity_deleted' };
      }

      // Step 5–7: Classify into 4 exact branches BEFORE touching device_state.
      const stateRow = getDeviceState(input.userId, input.deviceId);
      const tombstoned = isTombstoned(
        input.userId,
        input.deviceId,
        input.fleetInstanceId,
        nowMs,
      );

      const isExpiredPendingStart =
        !tombstoned &&
        stateRow !== undefined &&
        stateRow.binding_id === input.bindingId &&
        stateRow.fleet_instance_id === input.fleetInstanceId &&
        stateRow.state === 'start_pending' &&
        stateRow.start_attempt_id === input.startAttemptId &&
        stateRow.start_expires_at_ms !== null &&
        stateRow.start_expires_at_ms <= nowMs;

      const isLateTakeoverEligible =
        !tombstoned &&
        stateRow !== undefined &&
        stateRow.binding_id === input.bindingId &&
        input.hasActiveWork &&
        policy.live_activity_enabled === 1 &&
        stateRow.created_privacy_epoch === policy.privacy_epoch &&
        stateRow.pending_end === 0 &&
        stateRow.user_dismissed_instance_id !== input.fleetInstanceId &&
        ((stateRow.state === 'idle' &&
          stateRow.last_timed_out_instance_id === input.fleetInstanceId &&
          stateRow.last_timed_out_attempt_id === input.startAttemptId &&
          (stateRow.late_accept_until_ms ?? 0) >= nowMs) ||
          (isExpiredPendingStart &&
            nowMs <= stateRow.start_expires_at_ms! + LATE_ACCEPT_WINDOW_MS));

      const isEndingPrimaryRotation =
        !tombstoned &&
        stateRow !== undefined &&
        stateRow.binding_id === input.bindingId &&
        stateRow.fleet_instance_id === input.fleetInstanceId &&
        stateRow.state === 'ending' &&
        stateRow.primary_activity_id === input.activityId;

      const isCurrentAuthoritative =
        !tombstoned &&
        stateRow !== undefined &&
        stateRow.binding_id === input.bindingId &&
        stateRow.fleet_instance_id === input.fleetInstanceId &&
        (stateRow.state === 'start_pending' || stateRow.state === 'active') &&
        (stateRow.state !== 'start_pending' ||
          (stateRow.start_attempt_id === input.startAttemptId &&
            !isExpiredPendingStart));

      const registrationId = crypto.randomUUID();

      // Record watermark & bump binding_token_revision for valid non-deleted update-token op.
      stmt(
        `INSERT INTO apns_live_activity_token_watermarks (
         binding_id, activity_id, session_id, max_token_op_seq,
         last_payload_hash, last_registration_id, deleted_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(binding_id, activity_id) DO UPDATE SET
         session_id = excluded.session_id,
         max_token_op_seq = excluded.max_token_op_seq,
         last_payload_hash = excluded.last_payload_hash,
         last_registration_id = excluded.last_registration_id,
         updated_at_ms = excluded.updated_at_ms`,
      ).run(
        input.bindingId,
        input.activityId,
        input.sessionId,
        input.tokenOpSeq,
        payloadHash,
        registrationId,
        nowMs,
      );

      const bumpTokenRev = (): number => {
        const revRow = stmt(
          `UPDATE apns_device_policies
         SET binding_token_revision = binding_token_revision + 1,
             updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ?
         RETURNING binding_token_revision`,
        ).get(nowMs, input.deviceId, input.bindingId) as {
          binding_token_revision: number;
        };
        return revRow.binding_token_revision;
      };

      // Ending-specific primary token rotation: store new token, keep `ending`,
      // and enqueue replacement `end` push to the latest registration_id!
      if (isEndingPrimaryRotation && stateRow) {
        stmt(
          `DELETE FROM apns_live_activity_tokens
           WHERE token = ? AND NOT (device_id = ? AND token_kind = 'push_to_update' AND activity_id = ?)`,
        ).run(normalizedToken, input.deviceId, input.activityId);
        stmt(
          `INSERT INTO apns_live_activity_tokens (
             token, token_kind, user_id, session_id, binding_id, device_id,
             account_hash, activity_id, fleet_instance_id, bundle_id, environment,
             registration_id, token_op_seq, registered_at_ms,
             last_success_at_ms, last_error_reason, consecutive_bad_token_count, last_bad_token_at_ms
           ) VALUES (?, 'push_to_update', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL)
           ON CONFLICT(device_id, activity_id) WHERE token_kind = 'push_to_update'
           DO UPDATE SET
             token = excluded.token,
             fleet_instance_id = excluded.fleet_instance_id,
             bundle_id = excluded.bundle_id,
             environment = excluded.environment,
             registration_id = excluded.registration_id,
             token_op_seq = excluded.token_op_seq,
             registered_at_ms = excluded.registered_at_ms,
             last_success_at_ms = NULL,
             last_error_reason = NULL,
             consecutive_bad_token_count = 0,
             last_bad_token_at_ms = NULL
           WHERE excluded.token_op_seq > apns_live_activity_tokens.token_op_seq`,
        ).run(
          normalizedToken,
          input.userId,
          input.sessionId,
          input.bindingId,
          input.deviceId,
          policy.account_hash,
          input.activityId,
          input.fleetInstanceId,
          input.bundleId,
          input.environment,
          registrationId,
          input.tokenOpSeq,
          nowMs,
        );
        const bindingTokenRev = bumpTokenRev();
        const nextRev = stateRow.last_rev + 1;
        const nextTs = Math.max(nowSec, stateRow.last_event_ts + 1);
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedInstance: stateRow.fleet_instance_id,
          expectedState: 'ending',
          expectedActivityId: input.activityId,
          expectedRowVersion: stateRow.row_version,
          nextState: 'ending',
          primaryActivityId: input.activityId,
          nextRestartAfterEnd: stateRow.restart_after_end ? 1 : 0,
          nextRev,
          nextTs,
          nowMs,
        });
        if (cas && input.buildEndPayloadJson) {
          // Remove superseded unsent `end` rows before enqueuing the replacement `end`.
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            stateRow.fleet_instance_id,
            ['pending', 'claimed'],
            'end',
          );
          enqueueOutboxEvent({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            fleetInstanceId: stateRow.fleet_instance_id,
            eventKind: 'end',
            targetRev: cas.last_rev,
            targetEventTs: cas.last_event_ts,
            payloadJson: input.buildEndPayloadJson({
              rev: cas.last_rev,
              eventTs: cas.last_event_ts,
              redacted: policy.privacy_mode !== 'full',
            }),
            nowMs,
          });
        }
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: stateRow.fleet_instance_id,
          created_privacy_epoch: stateRow.created_privacy_epoch,
          rev: cas?.last_rev ?? stateRow.last_rev,
          event_ts: cas?.last_event_ts ?? stateRow.last_event_ts,
          row_version: cas?.row_version ?? stateRow.row_version,
          binding_token_revision: bindingTokenRev,
          state: 'ending',
          should_end: true,
          replayed: false,
          transitionedToEnding: false,
          acceptedActive: false,
        };
      }

      // Branch ①: Non-authoritative instance (and not late-takeover eligible).
      // If this was an expired `start_pending` claim that is ineligible for late
      // takeover (e.g. no active work, disabled, epoch advanced, or >5m late),
      // settle the expired pending row to `idle` + tombstone it transactionally!
      if (!isCurrentAuthoritative && !isLateTakeoverEligible) {
        let settledRowVersion = stateRow?.row_version ?? 0;
        let settledState: ApnsLiveActivityDeviceStateRow['state'] =
          stateRow?.state ?? 'idle';
        if (isExpiredPendingStart && stateRow) {
          insertTombstone(
            input.userId,
            input.deviceId,
            input.sessionId,
            input.fleetInstanceId,
            nowMs,
          );
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            input.fleetInstanceId,
            ['pending', 'claimed', 'unknown'],
          );
          const cas = casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            expectedState: 'start_pending',
            expectedRowVersion: stateRow.row_version,
            expectedInstance: stateRow.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: stateRow.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: stateRow.next_start_allowed_at_ms,
            nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: stateRow.user_dismissed_instance_id,
            nowMs,
          });
          if (cas) {
            settledRowVersion = cas.row_version;
            settledState = 'idle';
          }
        }
        const bindingTokenRev = bumpTokenRev();
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: input.fleetInstanceId,
          created_privacy_epoch:
            stateRow?.created_privacy_epoch ?? policy.privacy_epoch,
          rev: stateRow?.last_rev ?? 0,
          event_ts: stateRow?.last_event_ts ?? 0,
          row_version: settledRowVersion,
          binding_token_revision: bindingTokenRev,
          state: settledState,
          should_end: true,
          replayed: false,
          transitionedToEnding: false,
          acceptedActive: false,
        };
      }

      // Branch ②: Current authoritative instance, but non-primary activity_id →
      // NEVER mutate primary activity's device_state, row_version, primary_activity_id, or Outbox!
      if (
        isCurrentAuthoritative &&
        stateRow!.primary_activity_id !== null &&
        stateRow!.primary_activity_id !== input.activityId
      ) {
        const bindingTokenRev = bumpTokenRev();
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: stateRow!.fleet_instance_id,
          created_privacy_epoch: stateRow!.created_privacy_epoch,
          rev: stateRow!.last_rev,
          event_ts: stateRow!.last_event_ts,
          row_version: stateRow!.row_version,
          binding_token_revision: bindingTokenRev,
          state: stateRow!.state,
          should_end: true,
          replayed: false,
          transitionedToEnding: false,
          acceptedActive: false,
        };
      }

      // Persist the token row for the legitimate primary activity (needed even for Branch ③ so `end` push has a token!).
      stmt(
        `DELETE FROM apns_live_activity_tokens
       WHERE token = ? AND NOT (device_id = ? AND token_kind = 'push_to_update' AND activity_id = ?)`,
      ).run(normalizedToken, input.deviceId, input.activityId);

      stmt(
        `INSERT INTO apns_live_activity_tokens (
         token, token_kind, user_id, session_id, binding_id, device_id,
         account_hash, activity_id, fleet_instance_id, bundle_id, environment,
         registration_id, token_op_seq, registered_at_ms,
         last_success_at_ms, last_error_reason, consecutive_bad_token_count, last_bad_token_at_ms
       ) VALUES (?, 'push_to_update', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL)
       ON CONFLICT(device_id, activity_id) WHERE token_kind = 'push_to_update'
       DO UPDATE SET
         token = excluded.token,
         fleet_instance_id = excluded.fleet_instance_id,
         bundle_id = excluded.bundle_id,
         environment = excluded.environment,
         registration_id = excluded.registration_id,
         token_op_seq = excluded.token_op_seq,
         registered_at_ms = excluded.registered_at_ms,
         last_success_at_ms = NULL,
         last_error_reason = NULL,
         consecutive_bad_token_count = 0,
         last_bad_token_at_ms = NULL
       WHERE excluded.token_op_seq > apns_live_activity_tokens.token_op_seq`,
      ).run(
        normalizedToken,
        input.userId,
        input.sessionId,
        input.bindingId,
        input.deviceId,
        policy.account_hash,
        input.activityId,
        input.fleetInstanceId,
        input.bundleId,
        input.environment,
        registrationId,
        input.tokenOpSeq,
        nowMs,
      );
      // Enforce per-device 2-update-token cap (RFC-0002 §2.5), keeping the
      // current authoritative activity and all watermarks intact.
      const excessUpdateTokens = stmt(
        `SELECT token FROM apns_live_activity_tokens
         WHERE device_id = ? AND binding_id = ? AND token_kind = 'push_to_update'
           AND activity_id <> ?
         ORDER BY registered_at_ms DESC
         LIMIT -1 OFFSET 1`,
      ).all(input.deviceId, input.bindingId, input.activityId) as Array<{
        token: string;
      }>;
      for (const ex of excessUpdateTokens) {
        stmt('DELETE FROM apns_live_activity_tokens WHERE token = ?').run(
          ex.token,
        );
      }
      const bindingTokenRev = bumpTokenRev();

      // Branch ③: Authoritative primary activity, but epoch changed / LA disabled / pending_end=1 →
      // transition to `ending` via Template A (+ enqueue `outbox('end')`) and return should_end: true.
      const mustEndNow =
        isCurrentAuthoritative &&
        ((stateRow!.created_privacy_epoch !== policy.privacy_epoch &&
          !(
            stateRow!.state === 'active' && policy.privacy_mode === 'redacted'
          )) ||
          policy.live_activity_enabled !== 1 ||
          stateRow!.pending_end === 1);

      if (mustEndNow && stateRow) {
        const nextRev = stateRow.last_rev + 1;
        const nextTs = Math.max(nowSec, stateRow.last_event_ts + 1);
        const nextRestart: 0 | 1 =
          (input.hasActiveWork && policy.live_activity_enabled === 1) ||
          stateRow.restart_after_end === 1
            ? 1
            : 0;
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedInstance: stateRow.fleet_instance_id,
          expectedState: stateRow.state,
          expectedActivityId: input.activityId,
          expectedRowVersion: stateRow.row_version,
          nextState: 'ending',
          primaryActivityId: input.activityId,
          nextRestartAfterEnd: nextRestart,
          nextRev,
          nextTs,
          nowMs,
        });
        deleteOutboxRowsByStatus(
          input.userId,
          input.deviceId,
          stateRow.fleet_instance_id,
          ['pending', 'claimed', 'unknown'],
        );
        if (cas && input.buildEndPayloadJson) {
          enqueueOutboxEvent({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            fleetInstanceId: stateRow.fleet_instance_id,
            eventKind: 'end',
            targetRev: cas.last_rev,
            targetEventTs: cas.last_event_ts,
            payloadJson: input.buildEndPayloadJson({
              rev: cas.last_rev,
              eventTs: cas.last_event_ts,
              redacted: policy.privacy_mode !== 'full',
            }),
            nowMs,
          });
        }
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: stateRow.fleet_instance_id,
          created_privacy_epoch: stateRow.created_privacy_epoch,
          rev: cas?.last_rev ?? stateRow.last_rev,
          event_ts: cas?.last_event_ts ?? stateRow.last_event_ts,
          row_version: cas?.row_version ?? stateRow.row_version,
          binding_token_revision: bindingTokenRev,
          state: 'ending',
          should_end: true,
          replayed: false,
          transitionedToEnding: Boolean(cas),
          acceptedActive: false,
        };
      }

      // Branch ④: Valid authoritative primary activity (or eligible late takeover).
      if (isLateTakeoverEligible && stateRow) {
        const nextRev = stateRow.last_rev + 1;
        const nextTs = Math.max(nowSec, stateRow.last_event_ts + 1);
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedInstance: stateRow.fleet_instance_id,
          expectedState: stateRow.state,
          expectedActivityId: null,
          expectedRowVersion: stateRow.row_version,
          nextState: 'active',
          primaryActivityId: input.activityId,
          nextRestartAfterEnd: 0,
          nextRev,
          nextTs,
          nowMs,
        });
        // Clear timed-out metadata + unknown outbox.
        if (cas) {
          stmt(
            `UPDATE apns_live_activity_device_state
           SET last_timed_out_instance_id = NULL,
               last_timed_out_attempt_id = NULL,
               late_accept_until_ms = NULL,
               start_attempt_id = NULL,
               start_expires_at_ms = NULL
           WHERE user_id = ? AND device_id = ?`,
          ).run(input.userId, input.deviceId);
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            input.fleetInstanceId,
            ['pending', 'claimed', 'unknown'],
          );
        }
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: input.fleetInstanceId,
          created_privacy_epoch: stateRow.created_privacy_epoch,
          rev: cas?.last_rev ?? stateRow.last_rev,
          event_ts: cas?.last_event_ts ?? stateRow.last_event_ts,
          row_version: cas?.row_version ?? stateRow.row_version,
          binding_token_revision: bindingTokenRev,
          state: 'active',
          should_end: false,
          replayed: false,
          transitionedToEnding: false,
          acceptedActive: Boolean(cas),
        };
      }

      if (stateRow && stateRow.state === 'start_pending') {
        const nextRev = stateRow.last_rev + 1;
        const nextTs = Math.max(nowSec, stateRow.last_event_ts + 1);
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedInstance: stateRow.fleet_instance_id,
          expectedState: 'start_pending',
          expectedActivityId: null,
          expectedRowVersion: stateRow.row_version,
          nextState: 'active',
          primaryActivityId: input.activityId,
          nextRestartAfterEnd: 0,
          nextRev,
          nextTs,
          nowMs,
        });
        deleteOutboxRowsByStatus(
          input.userId,
          input.deviceId,
          stateRow.fleet_instance_id,
          ['pending', 'claimed', 'unknown'],
        );
        return {
          ok: true,
          registration_id: registrationId,
          fleet_instance_id: stateRow.fleet_instance_id,
          created_privacy_epoch: stateRow.created_privacy_epoch,
          rev: cas?.last_rev ?? stateRow.last_rev,
          event_ts: cas?.last_event_ts ?? stateRow.last_event_ts,
          row_version: cas?.row_version ?? stateRow.row_version,
          binding_token_revision: bindingTokenRev,
          state: 'active',
          should_end: false,
          replayed: false,
          transitionedToEnding: false,
          acceptedActive: Boolean(cas),
        };
      }

      // Already `active` with primary_activity_id === input.activityId: token rotation!
      return {
        ok: true,
        registration_id: registrationId,
        fleet_instance_id: stateRow!.fleet_instance_id,
        created_privacy_epoch: stateRow!.created_privacy_epoch,
        rev: stateRow!.last_rev,
        event_ts: stateRow!.last_event_ts,
        row_version: stateRow!.row_version,
        binding_token_revision: bindingTokenRev,
        state: 'active',
        should_end: false,
        replayed: false,
        transitionedToEnding: false,
        acceptedActive: false,
      };
    })
    .immediate();
}

// ─── Authoritative Single-Island Reconcile (RFC-0002 §2.4 & §2.5) ───────

export interface ReconcileResponseBody {
  success: true;
  removed: number;
  deferred_pending_start: boolean;
  row_version: number;
  binding_token_revision: number;
  should_end_activity_ids: string[];
}

export type ReconcileResult =
  | ({
      ok: true;
      replayed: boolean;
      shouldTriggerRestart: boolean;
    } & ReconcileResponseBody)
  | {
      ok: false;
      status: 401 | 403 | 409;
      code:
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'stale_reconciliation_gen'
        | 'reconcile_retry_required';
      row_version?: number;
      binding_token_revision?: number;
    };

export function reconcileApnsLiveActivities(input: {
  deviceId: string;
  deviceSecret: string;
  bindingId: string;
  reconciliationGen: number;
  observedRowVersion: number;
  observedBindingTokenRevision: number;
  activeActivities: Array<{ activity_id: string; fleet_instance_id: string }>;
  userId: string;
  sessionId: string;
  hasActiveWork: boolean;
  nowMs?: number;
}): ReconcileResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const sortedActivities = [...input.activeActivities].sort((a, b) =>
    a.activity_id.localeCompare(b.activity_id),
  );
  const payloadHash = sha256Hex(
    JSON.stringify({
      observedRowVersion: input.observedRowVersion,
      observedBindingTokenRevision: input.observedBindingTokenRevision,
      activeActivities: sortedActivities,
    }),
  );

  return db
    .transaction((): ReconcileResult => {
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;
      const { policy } = auth;

      // ① Same reconciliation_gen + same payload_hash → idempotent cached response.
      if (
        input.reconciliationGen === policy.reconciliation_gen &&
        policy.last_reconcile_payload_hash === payloadHash &&
        policy.last_reconcile_response_json
      ) {
        const cached = JSON.parse(
          policy.last_reconcile_response_json,
        ) as ReconcileResponseBody;
        return {
          ok: true,
          replayed: true,
          shouldTriggerRestart: false,
          ...cached,
        };
      }

      // ② Lower gen or same gen with different payload → 409 stale_reconciliation_gen.
      if (input.reconciliationGen <= policy.reconciliation_gen) {
        return { ok: false, status: 409, code: 'stale_reconciliation_gen' };
      }

      const stateRow = getDeviceState(input.userId, input.deviceId);
      const currentRowVersion = stateRow?.row_version ?? 0;
      const currentTokenRev = policy.binding_token_revision;

      // ③ Strict dual-boundary equality check (RFC-0002 §2.4: 409 reconcile_retry_required).
      if (
        input.observedRowVersion !== currentRowVersion ||
        input.observedBindingTokenRevision !== currentTokenRev
      ) {
        return {
          ok: false,
          status: 409,
          code: 'reconcile_retry_required',
          row_version: currentRowVersion,
          binding_token_revision: currentTokenRev,
        };
      }

      const activeIdSet = new Set(sortedActivities.map((a) => a.activity_id));
      const shouldEndIds: string[] = [];

      // Authoritative single-island principle (even after tombstones expire!).
      for (const act of sortedActivities) {
        const tombstoned = isTombstoned(
          input.userId,
          input.deviceId,
          act.fleet_instance_id,
          nowMs,
        );
        if (tombstoned || policy.live_activity_enabled !== 1) {
          shouldEndIds.push(act.activity_id);
          continue;
        }
        if (!stateRow || stateRow.binding_id !== input.bindingId) {
          shouldEndIds.push(act.activity_id);
          continue;
        }
        const epochValid =
          stateRow.created_privacy_epoch === policy.privacy_epoch ||
          (stateRow.state === 'active' && policy.privacy_mode === 'redacted');
        const isCurrentAuthoritative =
          (stateRow.state === 'active' || stateRow.state === 'start_pending') &&
          stateRow.fleet_instance_id === act.fleet_instance_id &&
          (stateRow.primary_activity_id === null ||
            stateRow.primary_activity_id === act.activity_id) &&
          epochValid &&
          stateRow.pending_end === 0;
        const isLateAcceptWindow =
          stateRow.state === 'idle' &&
          stateRow.last_timed_out_instance_id === act.fleet_instance_id &&
          (stateRow.late_accept_until_ms ?? 0) >= nowMs &&
          input.hasActiveWork &&
          stateRow.created_privacy_epoch === policy.privacy_epoch;

        if (!isCurrentAuthoritative && !isLateAcceptWindow) {
          shouldEndIds.push(act.activity_id);
        }
      }

      // ④ Protect non-expired remote start_pending.
      const deferredPendingStart =
        stateRow !== undefined &&
        stateRow.state === 'start_pending' &&
        stateRow.claim_source === 'remote' &&
        (stateRow.start_expires_at_ms ?? 0) > nowMs;

      let removed = 0;
      let nextRowVersion = currentRowVersion;
      let nextTokenRev = currentTokenRev;
      let shouldTriggerRestart = false;

      if (!deferredPendingStart) {
        // Remove stale push_to_update tokens not present in device's active_activities.
        const existingUpdateTokens = stmt(
          `SELECT token, activity_id FROM apns_live_activity_tokens
         WHERE device_id = ? AND binding_id = ? AND token_kind = 'push_to_update'`,
        ).all(input.deviceId, input.bindingId) as Array<{
          token: string;
          activity_id: string;
        }>;

        for (const tok of existingUpdateTokens) {
          if (!activeIdSet.has(tok.activity_id)) {
            stmt('DELETE FROM apns_live_activity_tokens WHERE token = ?').run(
              tok.token,
            );
            removed += 1;
          }
        }

        // If state is `ending` and the ending instance is absent from active_activities,
        // authoritatively finalize `ending → idle`!
        if (stateRow && stateRow.state === 'ending') {
          const endingStillAlive = sortedActivities.some(
            (a) => a.fleet_instance_id === stateRow.fleet_instance_id,
          );
          if (!endingStillAlive) {
            insertTombstone(
              input.userId,
              input.deviceId,
              input.sessionId,
              stateRow.fleet_instance_id,
              nowMs,
            );
            deleteOutboxRowsByStatus(
              input.userId,
              input.deviceId,
              stateRow.fleet_instance_id,
              ['pending', 'claimed', 'unknown', 'accepted', 'rejected'],
            );
            const cas = casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: 'ending',
              expectedRowVersion: stateRow.row_version,
              expectedInstance: stateRow.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: stateRow.next_start_allowed_at_ms,
              nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: stateRow.user_dismissed_instance_id,
              nowMs,
            });
            if (cas) {
              nextRowVersion = cas.row_version;
              shouldTriggerRestart =
                stateRow.restart_after_end === 1 &&
                input.hasActiveWork &&
                policy.live_activity_enabled === 1;
            }
          }
        } else if (stateRow && stateRow.state === 'active') {
          // Authoritative reconcile confirms primary activity no longer exists on device → reset to idle.
          const primaryAlive =
            stateRow.primary_activity_id !== null &&
            activeIdSet.has(stateRow.primary_activity_id);
          if (!primaryAlive) {
            insertTombstone(
              input.userId,
              input.deviceId,
              input.sessionId,
              stateRow.fleet_instance_id,
              nowMs,
            );
            deleteOutboxRowsByStatus(
              input.userId,
              input.deviceId,
              stateRow.fleet_instance_id,
              ['pending', 'claimed', 'unknown'],
            );
            const cas = casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: 'active',
              expectedRowVersion: stateRow.row_version,
              expectedInstance: stateRow.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: stateRow.next_start_allowed_at_ms,
              nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: stateRow.user_dismissed_instance_id,
              nowMs,
            });
            if (cas) nextRowVersion = cas.row_version;
          }
        } else if (
          stateRow &&
          stateRow.state === 'idle' &&
          stateRow.end_unconfirmed_until_ms !== null
        ) {
          // Device evidence confirms quarantined instance is gone → lift quarantine early!
          const quarantinedAlive = sortedActivities.some(
            (a) => a.fleet_instance_id === stateRow.fleet_instance_id,
          );
          if (!quarantinedAlive) {
            insertTombstone(
              input.userId,
              input.deviceId,
              input.sessionId,
              stateRow.fleet_instance_id,
              nowMs,
            );
            const cas = casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: 'idle',
              expectedRowVersion: stateRow.row_version,
              expectedInstance: stateRow.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: stateRow.next_start_allowed_at_ms,
              nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: stateRow.user_dismissed_instance_id,
              nowMs,
            });
            if (cas) {
              nextRowVersion = cas.row_version;
              shouldTriggerRestart =
                (stateRow.restart_after_end === 1 || input.hasActiveWork) &&
                policy.live_activity_enabled === 1;
            }
          }
        }

        if (removed > 0) {
          nextTokenRev = currentTokenRev + 1;
        }
      }

      const responseBody: ReconcileResponseBody = {
        success: true,
        removed,
        deferred_pending_start: deferredPendingStart,
        row_version: nextRowVersion,
        binding_token_revision: nextTokenRev,
        should_end_activity_ids: shouldEndIds,
      };

      stmt(
        `UPDATE apns_device_policies
       SET reconciliation_gen = ?,
           last_reconcile_payload_hash = ?,
           last_reconcile_response_json = ?,
           binding_token_revision = ?,
           updated_at_ms = ?
       WHERE device_id = ? AND binding_id = ?`,
      ).run(
        input.reconciliationGen,
        payloadHash,
        JSON.stringify(responseBody),
        nextTokenRev,
        nowMs,
        input.deviceId,
        input.bindingId,
      );

      return {
        ok: true,
        replayed: false,
        shouldTriggerRestart,
        ...responseBody,
      };
    })
    .immediate();
}

// ─── Discriminated Union DELETE /live-activity/token (RFC-0002 §2.4) ────

export type DeleteLiveActivityTokenInput =
  | {
      scope: 'activity';
      reason: 'claim_aborted';
      deviceId: string;
      deviceSecret: string;
      bindingId: string;
      fleetInstanceId: string;
      startAttemptId: string;
      expectedRowVersion: number;
      userId: string;
      sessionId: string;
      nowMs?: number;
    }
  | {
      scope: 'activity';
      reason: 'ended' | 'user_dismissed';
      deviceId: string;
      deviceSecret: string;
      bindingId: string;
      fleetInstanceId: string;
      activityId: string;
      tokenOpSeq: number;
      userId: string;
      sessionId: string;
      nowMs?: number;
    }
  | {
      scope: 'token';
      deviceId: string;
      deviceSecret: string;
      bindingId: string;
      tokenKind: LiveActivityTokenKind;
      registrationId: string;
      activityId?: string;
      tokenOpSeq?: number;
      startTokenOpSeq?: number;
      userId: string;
      sessionId: string;
      nowMs?: number;
    }
  | {
      scope: 'device';
      deviceId: string;
      deviceSecret: string;
      bindingId: string;
      deleteOpId: string;
      expectedBindingTokenRevision: number;
      reason: 'sign_out' | 'disabled';
      userId: string;
      sessionId: string;
      nowMs?: number;
    };

export type DeleteLiveActivityTokenResult =
  | {
      ok: true;
      removed: number;
      binding_token_revision: number;
      replayed: boolean;
      shouldTriggerRestart?: boolean;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 409;
      code:
        | 'invalid_request'
        | 'session_invalid'
        | 'invalid_device_secret'
        | 'binding_mismatch'
        | 'stale_token_op_seq'
        | 'boundary_mismatch';
      binding_token_revision?: number;
      row_version?: number;
    };

export function deleteApnsLiveActivityToken(
  input: DeleteLiveActivityTokenInput,
): DeleteLiveActivityTokenResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();

  return db
    .transaction((): DeleteLiveActivityTokenResult => {
      const auth = verifyActiveDeviceBinding({
        deviceId: input.deviceId,
        deviceSecret: input.deviceSecret,
        bindingId: input.bindingId,
        userId: input.userId,
        sessionId: input.sessionId,
        nowMs,
      });
      if (!auth.ok) return auth;
      const { installation, policy } = auth;

      if (input.scope === 'device') {
        // Idempotent retry by delete_op_id BEFORE boundary check!
        if (
          policy.last_device_delete_op_id === input.deleteOpId &&
          policy.last_device_delete_response_json
        ) {
          const cached = JSON.parse(
            policy.last_device_delete_response_json,
          ) as {
            removed: number;
            binding_token_revision: number;
          };
          return { ok: true, replayed: true, ...cached };
        }

        if (
          input.expectedBindingTokenRevision !== policy.binding_token_revision
        ) {
          return {
            ok: false,
            status: 409,
            code: 'boundary_mismatch',
            binding_token_revision: policy.binding_token_revision,
          };
        }

        const deletedTokens = stmt(
          'DELETE FROM apns_live_activity_tokens WHERE device_id = ? AND binding_id = ?',
        ).run(input.deviceId, input.bindingId).changes;

        stmt(
          `UPDATE apns_device_installations
         SET start_token_deleted_at_ms = ?, updated_at_ms = ?
         WHERE device_id = ?`,
        ).run(nowMs, nowMs, input.deviceId);
        stmt(
          `UPDATE apns_live_activity_token_watermarks
         SET deleted_at_ms = COALESCE(deleted_at_ms, ?), updated_at_ms = ?
         WHERE binding_id = ?`,
        ).run(nowMs, nowMs, input.bindingId);

        stmt(
          'DELETE FROM apns_live_activity_outbox WHERE device_id = ? AND binding_id = ?',
        ).run(input.deviceId, input.bindingId);

        const stateRow = getDeviceState(input.userId, input.deviceId);
        if (stateRow && stateRow.binding_id === input.bindingId) {
          // Invalidate BOTH active/ending/pending instances AND idle late-takeover
          // credentials so disable -> re-enable cannot resurrect a canceled instance!
          if (stateRow.state !== 'idle') {
            insertTombstone(
              input.userId,
              input.deviceId,
              input.sessionId,
              stateRow.fleet_instance_id,
              nowMs,
            );
          }
          if (stateRow.last_timed_out_instance_id) {
            insertTombstone(
              input.userId,
              input.deviceId,
              input.sessionId,
              stateRow.last_timed_out_instance_id,
              nowMs,
            );
          }
          if (
            stateRow.state !== 'idle' ||
            stateRow.last_timed_out_instance_id !== null ||
            stateRow.late_accept_until_ms !== null ||
            stateRow.end_unconfirmed_until_ms !== null
          ) {
            casTemplateC({
              userId: input.userId,
              deviceId: input.deviceId,
              sessionId: input.sessionId,
              bindingId: input.bindingId,
              expectedState: stateRow.state,
              expectedRowVersion: stateRow.row_version,
              expectedInstance: stateRow.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: null,
              nextRetryCountInCycle: 0,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: null,
              nowMs,
            });
          }
        }

        const nextRev = policy.binding_token_revision + 1;
        const responsePayload = {
          removed: deletedTokens,
          binding_token_revision: nextRev,
        };
        stmt(
          `UPDATE apns_device_policies
         SET binding_token_revision = ?,
             last_device_delete_op_id = ?,
             last_device_delete_response_json = ?,
             live_activity_enabled = CASE WHEN ? = 'disabled' THEN 0 ELSE live_activity_enabled END,
             updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ?`,
        ).run(
          nextRev,
          input.deleteOpId,
          JSON.stringify(responsePayload),
          input.reason,
          nowMs,
          input.deviceId,
          input.bindingId,
        );
        return { ok: true, replayed: false, ...responsePayload };
      }

      if (input.scope === 'activity' && input.reason === 'claim_aborted') {
        const stateRow = getDeviceState(input.userId, input.deviceId);
        if (
          !stateRow ||
          stateRow.binding_id !== input.bindingId ||
          stateRow.fleet_instance_id !== input.fleetInstanceId
        ) {
          return {
            ok: true,
            removed: 0,
            binding_token_revision: policy.binding_token_revision,
            replayed: true,
          };
        }
        if (stateRow.state === 'idle') {
          return {
            ok: true,
            removed: 0,
            binding_token_revision: policy.binding_token_revision,
            replayed: true,
          };
        }
        if (
          stateRow.state !== 'start_pending' ||
          stateRow.start_attempt_id !== input.startAttemptId ||
          stateRow.row_version !== input.expectedRowVersion
        ) {
          return {
            ok: false,
            status: 409,
            code: 'boundary_mismatch',
            row_version: stateRow.row_version,
            binding_token_revision: policy.binding_token_revision,
          };
        }
        deleteOutboxRowsByStatus(
          input.userId,
          input.deviceId,
          stateRow.fleet_instance_id,
          ['pending', 'claimed', 'unknown'],
        );
        casTemplateC({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedState: 'start_pending',
          expectedRowVersion: stateRow.row_version,
          expectedInstance: stateRow.fleet_instance_id,
          nextState: 'idle',
          nextClaimSource: null,
          nextPrimaryActivityId: null,
          nextStartAttemptId: null,
          nextStartExpiresAtMs: null,
          nextPendingEnd: 0,
          nextRestartAfterEnd: 0,
          nextEndRetryCount: 0,
          nextEndUnconfirmedUntilMs: stateRow.end_unconfirmed_until_ms,
          nextStartAllowedAtMs: stateRow.next_start_allowed_at_ms,
          nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
          nextTimedOutInstanceId: null,
          nextTimedOutAttemptId: null,
          nextLateAcceptUntilMs: null,
          nextDismissedId: stateRow.user_dismissed_instance_id,
          nowMs,
        });
        return {
          ok: true,
          removed: 0,
          binding_token_revision: policy.binding_token_revision,
          replayed: false,
        };
      }

      if (input.scope === 'activity') {
        const payloadHash = sha256Hex(
          JSON.stringify({
            op: 'delete-activity',
            activityId: input.activityId,
            fleetInstanceId: input.fleetInstanceId,
            reason: input.reason,
          }),
        );
        const watermark = stmt(
          `SELECT * FROM apns_live_activity_token_watermarks
         WHERE binding_id = ? AND activity_id = ?`,
        ).get(input.bindingId, input.activityId) as
          | ApnsLiveActivityTokenWatermarkRow
          | undefined;

        if (
          watermark &&
          input.tokenOpSeq === watermark.max_token_op_seq &&
          watermark.last_payload_hash === payloadHash
        ) {
          return {
            ok: true,
            removed: 0,
            binding_token_revision: policy.binding_token_revision,
            replayed: true,
          };
        }
        if (watermark && input.tokenOpSeq <= watermark.max_token_op_seq) {
          return { ok: false, status: 409, code: 'stale_token_op_seq' };
        }

        // Validate activity-instance ownership BEFORE mutating watermark or token
        // so a mismatched fleet_instance_id can never destroy a live primary token!
        const existingActivityToken = getUpdateTokenForActivity(
          input.deviceId,
          input.activityId,
        );
        const stateRow = getDeviceState(input.userId, input.deviceId);
        if (
          existingActivityToken &&
          existingActivityToken.binding_id === input.bindingId &&
          existingActivityToken.fleet_instance_id !== input.fleetInstanceId
        ) {
          return { ok: false, status: 409, code: 'binding_mismatch' };
        }
        if (
          stateRow &&
          stateRow.binding_id === input.bindingId &&
          stateRow.primary_activity_id === input.activityId &&
          stateRow.state !== 'idle' &&
          stateRow.fleet_instance_id !== input.fleetInstanceId
        ) {
          return { ok: false, status: 409, code: 'binding_mismatch' };
        }

        stmt(
          `INSERT INTO apns_live_activity_token_watermarks (
           binding_id, activity_id, session_id, max_token_op_seq,
           last_payload_hash, last_registration_id, deleted_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(binding_id, activity_id) DO UPDATE SET
           session_id = excluded.session_id,
           max_token_op_seq = excluded.max_token_op_seq,
           last_payload_hash = excluded.last_payload_hash,
           deleted_at_ms = COALESCE(apns_live_activity_token_watermarks.deleted_at_ms, excluded.deleted_at_ms),
           updated_at_ms = excluded.updated_at_ms`,
        ).run(
          input.bindingId,
          input.activityId,
          input.sessionId,
          input.tokenOpSeq,
          payloadHash,
          nowMs,
          nowMs,
        );

        const removed = stmt(
          `DELETE FROM apns_live_activity_tokens
         WHERE device_id = ? AND binding_id = ? AND token_kind = 'push_to_update'
           AND activity_id = ? AND fleet_instance_id = ?`,
        ).run(
          input.deviceId,
          input.bindingId,
          input.activityId,
          input.fleetInstanceId,
        ).changes;

        const revRow = stmt(
          `UPDATE apns_device_policies
         SET binding_token_revision = binding_token_revision + 1,
             updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ?
         RETURNING binding_token_revision`,
        ).get(nowMs, input.deviceId, input.bindingId) as {
          binding_token_revision: number;
        };

        let shouldTriggerRestart = false;
        // Only mutate device_state when this deletion matches the authoritative
        // primary activity (or an unattached start_pending)! A secondary activity
        // ending MUST NOT tombstone or reset the legitimate primary island!
        const matchesPrimaryActivity =
          stateRow !== undefined &&
          (stateRow.primary_activity_id === input.activityId ||
            (stateRow.state === 'start_pending' &&
              stateRow.primary_activity_id === null));
        const matchesQuarantinedIdle =
          stateRow !== undefined &&
          stateRow.state === 'idle' &&
          stateRow.end_unconfirmed_until_ms !== null &&
          stateRow.fleet_instance_id === input.fleetInstanceId;
        const matchesTimedOutIdle =
          stateRow !== undefined &&
          stateRow.state === 'idle' &&
          stateRow.last_timed_out_instance_id === input.fleetInstanceId;
        if (
          stateRow &&
          stateRow.binding_id === input.bindingId &&
          ((stateRow.fleet_instance_id === input.fleetInstanceId &&
            ((stateRow.state !== 'idle' && matchesPrimaryActivity) ||
              matchesQuarantinedIdle)) ||
            matchesTimedOutIdle)
        ) {
          insertTombstone(
            input.userId,
            input.deviceId,
            input.sessionId,
            input.fleetInstanceId,
            nowMs,
          );
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            input.fleetInstanceId,
            ['pending', 'claimed', 'unknown', 'accepted', 'rejected'],
          );
          const dismissedId =
            input.reason === 'user_dismissed'
              ? input.fleetInstanceId
              : stateRow.user_dismissed_instance_id;
          shouldTriggerRestart =
            input.reason === 'ended' &&
            (stateRow.state === 'ending' || matchesQuarantinedIdle) &&
            (stateRow.restart_after_end === 1 || matchesQuarantinedIdle) &&
            policy.live_activity_enabled === 1;
          casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: input.sessionId,
            bindingId: input.bindingId,
            expectedState: stateRow.state,
            expectedRowVersion: stateRow.row_version,
            expectedInstance: stateRow.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: null,
            nextStartAllowedAtMs:
              input.reason === 'user_dismissed'
                ? null
                : stateRow.next_start_allowed_at_ms,
            nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: dismissedId,
            nowMs,
          });
        }

        return {
          ok: true,
          removed,
          binding_token_revision: revRow.binding_token_revision,
          replayed: false,
          shouldTriggerRestart,
        };
      }

      // scope === 'token'
      if (input.tokenKind === 'push_to_start') {
        const seq = input.startTokenOpSeq;
        if (seq === undefined || !Number.isInteger(seq) || seq < 1) {
          return { ok: false, status: 400, code: 'invalid_request' };
        }
        const payloadHash = sha256Hex(
          JSON.stringify({
            op: 'delete-start-token',
            registrationId: input.registrationId,
          }),
        );
        if (
          seq === installation.start_token_op_seq &&
          installation.start_token_payload_hash === payloadHash
        ) {
          return {
            ok: true,
            removed: 0,
            binding_token_revision: policy.binding_token_revision,
            replayed: true,
          };
        }
        if (seq <= installation.start_token_op_seq) {
          return { ok: false, status: 409, code: 'stale_token_op_seq' };
        }
        // Require the supplied registration_id to match either the live start token
        // or the installation's persisted receipt BEFORE mutating the watermark!
        const liveStartToken = getStartTokenForDevice(input.deviceId);
        const startRegMatches =
          (liveStartToken &&
            liveStartToken.binding_id === input.bindingId &&
            liveStartToken.registration_id === input.registrationId) ||
          installation.start_token_last_registration_id ===
            input.registrationId;
        if (!startRegMatches) {
          return { ok: false, status: 409, code: 'binding_mismatch' };
        }

        stmt(
          `UPDATE apns_device_installations
         SET start_token_op_seq = ?,
             start_token_payload_hash = ?,
             start_token_deleted_at_ms = ?,
             updated_at_ms = ?
         WHERE device_id = ?`,
        ).run(seq, payloadHash, nowMs, nowMs, input.deviceId);

        const removed = stmt(
          `DELETE FROM apns_live_activity_tokens
         WHERE device_id = ? AND binding_id = ?
           AND token_kind = 'push_to_start' AND registration_id = ?`,
        ).run(input.deviceId, input.bindingId, input.registrationId).changes;

        const revRow = stmt(
          `UPDATE apns_device_policies
         SET binding_token_revision = binding_token_revision + 1,
             updated_at_ms = ?
         WHERE device_id = ? AND binding_id = ?
         RETURNING binding_token_revision`,
        ).get(nowMs, input.deviceId, input.bindingId) as {
          binding_token_revision: number;
        };

        return {
          ok: true,
          removed,
          binding_token_revision: revRow.binding_token_revision,
          replayed: false,
        };
      }

      // scope === 'token' && tokenKind === 'push_to_update'
      const seq = input.tokenOpSeq;
      if (seq === undefined || !Number.isInteger(seq) || seq < 1) {
        return { ok: false, status: 400, code: 'invalid_request' };
      }
      const tokenRow = stmt(
        `SELECT * FROM apns_live_activity_tokens
       WHERE device_id = ? AND binding_id = ?
         AND token_kind = 'push_to_update' AND registration_id = ?`,
      ).get(input.deviceId, input.bindingId, input.registrationId) as
        | ApnsLiveActivityTokenRow
        | undefined;
      const watermarkByReg = !tokenRow
        ? (stmt(
            `SELECT * FROM apns_live_activity_token_watermarks
             WHERE binding_id = ? AND last_registration_id = ?`,
          ).get(input.bindingId, input.registrationId) as
            | ApnsLiveActivityTokenWatermarkRow
            | undefined)
        : undefined;
      const resolvedActivityId =
        tokenRow?.activity_id ?? watermarkByReg?.activity_id;
      // Require registration_id to resolve against a live token OR persisted receipt;
      // NEVER let an unverified caller-supplied activity_id poison an unrelated activity!
      if (!resolvedActivityId) {
        return { ok: false, status: 409, code: 'binding_mismatch' };
      }
      if (input.activityId && input.activityId !== resolvedActivityId) {
        return { ok: false, status: 409, code: 'binding_mismatch' };
      }
      const activityId = resolvedActivityId;
      const payloadHash = sha256Hex(
        JSON.stringify({
          op: 'delete-update-token',
          activityId,
          registrationId: input.registrationId,
        }),
      );
      const watermark =
        watermarkByReg ??
        (stmt(
          `SELECT * FROM apns_live_activity_token_watermarks
       WHERE binding_id = ? AND activity_id = ?`,
        ).get(input.bindingId, activityId) as
          | ApnsLiveActivityTokenWatermarkRow
          | undefined);
      if (
        watermark &&
        seq === watermark.max_token_op_seq &&
        watermark.last_payload_hash === payloadHash
      ) {
        return {
          ok: true,
          removed: 0,
          binding_token_revision: policy.binding_token_revision,
          replayed: true,
        };
      }
      if (watermark && seq <= watermark.max_token_op_seq) {
        return { ok: false, status: 409, code: 'stale_token_op_seq' };
      }

      // Preserve last_registration_id so a lost-response retry without activity_id resolves idempotently!
      stmt(
        `INSERT INTO apns_live_activity_token_watermarks (
         binding_id, activity_id, session_id, max_token_op_seq,
         last_payload_hash, last_registration_id, deleted_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(binding_id, activity_id) DO UPDATE SET
         session_id = excluded.session_id,
         max_token_op_seq = excluded.max_token_op_seq,
         last_payload_hash = excluded.last_payload_hash,
         last_registration_id = excluded.last_registration_id,
         deleted_at_ms = COALESCE(apns_live_activity_token_watermarks.deleted_at_ms, excluded.deleted_at_ms),
         updated_at_ms = excluded.updated_at_ms`,
      ).run(
        input.bindingId,
        activityId,
        input.sessionId,
        seq,
        payloadHash,
        input.registrationId,
        nowMs,
        nowMs,
      );

      const removed = stmt(
        `DELETE FROM apns_live_activity_tokens
       WHERE device_id = ? AND binding_id = ?
         AND token_kind = 'push_to_update' AND registration_id = ?`,
      ).run(input.deviceId, input.bindingId, input.registrationId).changes;

      // If this deleted the current authoritative primary activity's token,
      // transition `active`/`ending` cleanly to `idle` and clean obsolete Outbox
      // rows so the device is never stranded until 7.5h rollover!
      const stateRow = getDeviceState(input.userId, input.deviceId);
      let shouldTriggerRestart = false;
      if (
        stateRow &&
        stateRow.binding_id === input.bindingId &&
        stateRow.primary_activity_id === activityId &&
        (stateRow.state === 'active' || stateRow.state === 'ending')
      ) {
        insertTombstone(
          input.userId,
          input.deviceId,
          input.sessionId,
          stateRow.fleet_instance_id,
          nowMs,
        );
        deleteOutboxRowsByStatus(
          input.userId,
          input.deviceId,
          stateRow.fleet_instance_id,
          ['pending', 'claimed', 'unknown'],
        );
        shouldTriggerRestart =
          stateRow.state === 'ending' &&
          stateRow.restart_after_end === 1 &&
          policy.live_activity_enabled === 1;
        casTemplateC({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: input.sessionId,
          bindingId: input.bindingId,
          expectedState: stateRow.state,
          expectedRowVersion: stateRow.row_version,
          expectedInstance: stateRow.fleet_instance_id,
          nextState: 'idle',
          nextClaimSource: null,
          nextPrimaryActivityId: null,
          nextStartAttemptId: null,
          nextStartExpiresAtMs: null,
          nextPendingEnd: 0,
          nextRestartAfterEnd: 0,
          nextEndRetryCount: 0,
          nextEndUnconfirmedUntilMs: null,
          nextStartAllowedAtMs:
            stateRow.state === 'active'
              ? nowMs + START_COOLDOWN_MS
              : stateRow.next_start_allowed_at_ms,
          nextRetryCountInCycle: stateRow.start_retry_count_in_cycle,
          nextTimedOutInstanceId: null,
          nextTimedOutAttemptId: null,
          nextLateAcceptUntilMs: null,
          nextDismissedId: stateRow.user_dismissed_instance_id,
          nowMs,
        });
      }

      const revRow = stmt(
        `UPDATE apns_device_policies
       SET binding_token_revision = binding_token_revision + 1,
           updated_at_ms = ?
       WHERE device_id = ? AND binding_id = ?
       RETURNING binding_token_revision`,
      ).get(nowMs, input.deviceId, input.bindingId) as {
        binding_token_revision: number;
      };

      return {
        ok: true,
        removed,
        binding_token_revision: revRow.binding_token_revision,
        replayed: false,
        shouldTriggerRestart,
      };
    })
    .immediate();
}
