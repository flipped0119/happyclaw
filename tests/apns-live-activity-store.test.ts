import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-la-store-test-'));
const storeDir = path.join(tmp, 'db');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: tmp,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const {
  APPROVAL_HMAC_KEY_GEN_KEY,
  APPROVAL_HMAC_SECRET_KEY,
  bindApnsDevice,
  claimLiveActivity,
  deleteApnsLiveActivityToken,
  deleteLiveActivityTokenOnUnregistered,
  getApnsLiveActivityDatabase,
  getDeviceInstallation,
  getDevicePolicy,
  getDeviceState,
  getStartTokenForDevice,
  reconcileApnsLiveActivities,
  registerLiveActivityStartToken,
  registerLiveActivityUpdateToken,
  runSchemaV98Migration,
  updateApnsDevicePolicy,
  updateApnsDevicePresence,
} = await import('../src/apns-live-activity-store.js');
import type { SqliteDatabase } from '../src/apns-push-store.js';
const { getApnsPushSubscription, upsertApnsPushSubscriptionDetailed } =
  await import('../src/apns-push-store.js');
const { downgradeDatabaseV98ToV97 } =
  await import('../scripts/downgrade-v98-to-v97.js');

function makeUserAndSession(userId: string, sessionId: string): void {
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  try {
    db.createUser({
      id: userId,
      username: `u_${userId}`,
      password_hash: '$2b$12$dummy',
      display_name: userId,
      role: 'member',
      status: 'active',
      must_change_password: false,
      notes: '',
      created_at: now,
      updated_at: now,
    });
  } catch {
    // user already exists
  }
  db.createUserSession({
    id: sessionId,
    user_id: userId,
    ip_address: '127.0.0.1',
    user_agent: 'HappyClaw-iOS/1.0',
    created_at: now,
    expires_at: future,
    last_active_at: now,
  });
}

function buildMinimalV97Database(): Database.Database {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE router_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO router_state (key, value) VALUES ('schema_version', '97');

    CREATE TABLE user_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE apns_push_subscriptions (
      device_token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      environment TEXT NOT NULL DEFAULT 'production',
      platform TEXT NOT NULL DEFAULT 'ios',
      user_agent TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT
    );

    CREATE TABLE work_items (
      id TEXT PRIMARY KEY,
      workspace_jid TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
    );
  `);
  return mem;
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Schema v98 migration, installation watermarks, idempotency, reconcile, and v98->v97->v98 round-trip', () => {
  test('atomic v97->v98 migration rolls back completely on mid-migration fault, and enforces typeof(privacy_epoch)=integer & dual NOT NULL triggers', () => {
    const rawDb = buildMinimalV97Database();
    rawDb
      .prepare(
        `INSERT INTO apns_push_subscriptions VALUES ('tok1', 'u1', 's1', 'io.happyclaw.ios', 'production', 'ios', NULL, '2026-12-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', '2026-12-02T01:00:00.000Z')`,
      )
      .run();
    rawDb
      .prepare(`INSERT INTO work_items VALUES ('wi-1', 'web:w1', 'open')`)
      .run();

    // Fault injection before commit → ENTIRE transaction rolls back to clean v97!
    expect(() =>
      runSchemaV98Migration(rawDb as unknown as SqliteDatabase, {
        beforeCommitHook: () => {
          throw new Error('simulated disk failure mid-migration');
        },
      }),
    ).toThrow('simulated disk failure mid-migration');

    const verAfterRollback = rawDb
      .prepare("SELECT value FROM router_state WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(verAfterRollback.value).toBe('97');
    const tablesAfterRollback = rawDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'apns_%'",
      )
      .all() as { name: string }[];
    expect(tablesAfterRollback.map((t) => t.name)).toEqual([
      'apns_push_subscriptions',
    ]);

    // Real migration succeeds atomically.
    const migRes = runSchemaV98Migration(rawDb as unknown as SqliteDatabase);
    expect(migRes.reupgradedAfterDowngrade).toBe(false);

    const verAfterUpgrade = rawDb
      .prepare("SELECT value FROM router_state WHERE key = 'schema_version'")
      .get() as { value: string };
    expect(verAfterUpgrade.value).toBe('98');

    // Verify backfilled UUID & ms timestamps.
    const sub = rawDb
      .prepare('SELECT * FROM apns_push_subscriptions WHERE device_token = ?')
      .get('tok1') as {
      registration_id: string;
      registered_at_ms: number;
      last_success_at_ms: number;
    };
    expect(sub.registration_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sub.registered_at_ms).toBe(Date.parse('2026-12-02T00:00:00.000Z'));
    expect(sub.last_success_at_ms).toBe(Date.parse('2026-12-02T01:00:00.000Z'));

    // Verify dual NOT NULL triggers reject NULL registration_id or registered_at_ms.
    expect(() =>
      rawDb
        .prepare(
          `INSERT INTO apns_push_subscriptions (device_token, user_id, session_id, bundle_id, created_at, updated_at, registration_id, registered_at_ms)
           VALUES ('tok-bad', 'u1', 's1', 'io.happyclaw.ios', '2026-12-01', '2026-12-01', NULL, 123)`,
        )
        .run(),
    ).toThrow(/requires registration_id and registered_at_ms/);

    expect(() =>
      rawDb
        .prepare(
          `UPDATE apns_push_subscriptions SET registration_id = NULL WHERE device_token = 'tok1'`,
        )
        .run(),
    ).toThrow(/requires registration_id and registered_at_ms/);

    // Verify typeof(privacy_epoch) = 'integer' rejects float 1.5 and out-of-range 1000000000!
    expect(() =>
      rawDb
        .prepare(
          `INSERT INTO apns_device_policies (
             device_id, user_id, session_id, binding_id, binding_tag, binding_epoch,
             account_hash, privacy_epoch, updated_at_ms
           ) VALUES ('d1', 'u1', 's1', 'b1', '0123456789abcdef', 1, '096ef27f70ecc78e', 1.5, 1000)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    expect(() =>
      rawDb
        .prepare(
          `INSERT INTO apns_device_policies (
             device_id, user_id, session_id, binding_id, binding_tag, binding_epoch,
             account_hash, privacy_epoch, updated_at_ms
           ) VALUES ('d2', 'u1', 's1', 'b2', '0123456789abcdef', 1, '096ef27f70ecc78e', 1000000000, 1000)`,
        )
        .run(),
    ).toThrow(/CHECK constraint failed/);

    // Verify work_items.version added with default 1.
    const wi = rawDb
      .prepare("SELECT version FROM work_items WHERE id = 'wi-1'")
      .get() as { version: number };
    expect(wi.version).toBe(1);

    rawDb.close();
  });

  test('independent apns_device_installations watermark blocks A(10)->B(11)->B logout->late A(10), supports cold-recovery reuse & controlled rebind', () => {
    makeUserAndSession('u-a', 's-a');
    makeUserAndSession('u-b', 's-b');
    const deviceId = crypto.randomUUID();
    const secret = '11'.repeat(32);

    // A binds at epoch 10.
    const bindA = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 10,
      userId: 'u-a',
      sessionId: 's-a',
      globalHidePreview: false,
    });
    expect(bindA.ok).toBe(true);
    if (!bindA.ok) return;

    // Register start token & claim activity on A.
    const st = registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bindA.binding_id,
      startTokenOpSeq: 1,
      pushToStartToken: 'aa'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-a',
      sessionId: 's-a',
    });
    expect(st.ok).toBe(true);

    // Cold-recovery reuse with same epoch 10 preserves binding_id and start token!
    const reuseA = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 10,
      userId: 'u-a',
      sessionId: 's-a',
      globalHidePreview: false,
    });
    expect(reuseA.ok).toBe(true);
    if (!reuseA.ok) return;
    expect(reuseA.reused).toBe(true);
    expect(reuseA.binding_id).toBe(bindA.binding_id);
    expect(getStartTokenForDevice(deviceId)).toBeDefined();

    // B binds at epoch 11 → replaces A cleanly.
    const bindB = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '1111222233334444',
      bindingEpoch: 11,
      userId: 'u-b',
      sessionId: 's-b',
      globalHidePreview: false,
    });
    expect(bindB.ok).toBe(true);
    if (!bindB.ok) return;
    expect(bindB.reused).toBe(false);
    expect(bindB.binding_id).not.toBe(bindA.binding_id);

    // B logs out → trigger cleans session tables but PRESERVES apns_device_installations max_binding_epoch=11!
    db.deleteUserSession('s-b');
    const instAfterLogout = getDeviceInstallation(deviceId)!;
    expect(instAfterLogout.max_binding_epoch).toBe(11);
    expect(instAfterLogout.current_binding_id).toBeNull();
    expect(getDevicePolicy(deviceId)).toBeUndefined();

    // Late A(10) attempt MUST be rejected with 409 stale_binding_epoch!
    const lateA = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 10,
      userId: 'u-a',
      sessionId: 's-a',
      globalHidePreview: false,
    });
    expect(lateA.ok).toBe(false);
    if (!lateA.ok) {
      expect(lateA.status).toBe(409);
      expect(lateA.code).toBe('stale_binding_epoch');
      expect(lateA.min_next_epoch).toBe(12);
    }

    // Revoked epoch 11 returns rebind_required, then epoch 12 succeeds!
    const sameRevoked = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 11,
      userId: 'u-a',
      sessionId: 's-a',
      globalHidePreview: false,
    });
    expect(sameRevoked.ok).toBe(false);
    if (!sameRevoked.ok) {
      expect(sameRevoked.code).toBe('rebind_required');
      expect(sameRevoked.min_next_epoch).toBe(12);
    }

    const rebind12 = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 12,
      userId: 'u-a',
      sessionId: 's-a',
      globalHidePreview: false,
    });
    expect(rebind12.ok).toBe(true);
  });

  test('replay separation: F1 first success -> lost response -> 410 -> F2 established -> F1 replay returns live should_end=true & token_invalidated=true without bumping binding_token_revision', () => {
    makeUserAndSession('u-rep', 's-rep');
    const deviceId = crypto.randomUUID();
    const secret = '22'.repeat(32);

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId: 'u-rep',
      sessionId: 's-rep',
      globalHidePreview: false,
    });
    if (!bound.ok) throw new Error('bind failed');

    // Claim F1 and register update-token (seq 1).
    const claim1 = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    if (!claim1.ok) throw new Error('claim1 failed');

    const f1Input = {
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-f1',
      fleetInstanceId: claim1.fleet_instance_id,
      startAttemptId: claim1.start_attempt_id,
      pushToken: 'ab'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production' as const,
      userId: 'u-rep',
      sessionId: 's-rep',
      hasActiveWork: true,
    };
    const r1 = registerLiveActivityUpdateToken(f1Input);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.should_end).toBe(false);
    const f1RegId = r1.registration_id;

    // 410 removes F1's token, then device resets to idle and claims F2!
    expect(
      deleteLiveActivityTokenOnUnregistered('ab'.repeat(32), f1RegId),
    ).toBe(1);
    const rawDb = getApnsLiveActivityDatabase()!;
    rawDb
      .prepare(
        `UPDATE apns_live_activity_device_state SET state = 'idle', primary_activity_id = NULL WHERE device_id = ?`,
      )
      .run(deviceId);
    const claim2 = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    if (!claim2.ok) throw new Error('claim2 failed');

    const revBeforeReplay = getDevicePolicy(deviceId)!.binding_token_revision;

    // Now F1's original request is replayed (response was lost on network):
    // MUST return live should_end: true, token_invalidated: true, persisted last_registration_id,
    // and MUST NOT bump binding_token_revision!
    const replay = registerLiveActivityUpdateToken(f1Input);
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.replayed).toBe(true);
    expect(replay.should_end).toBe(true);
    expect(replay.token_invalidated).toBe(true);
    expect(replay.registration_id).toBe(f1RegId);
    expect(getDevicePolicy(deviceId)!.binding_token_revision).toBe(
      revBeforeReplay,
    );

    // Same seq with different payload → 409 stale_token_op_seq.
    const diffPayload = registerLiveActivityUpdateToken({
      ...f1Input,
      pushToken: 'cd'.repeat(32),
    });
    expect(diffPayload.ok).toBe(false);
    if (!diffPayload.ok) expect(diffPayload.code).toBe('stale_token_op_seq');

    // Single-activity permanent deletion rejects higher seq with 409 activity_deleted;
    // whereas device start-token is recoverable when live_activity_enabled=1!
    const delAct = deleteApnsLiveActivityToken({
      scope: 'activity',
      reason: 'ended',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      fleetInstanceId: claim1.fleet_instance_id,
      activityId: 'act-f1',
      tokenOpSeq: 2,
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    expect(delAct.ok).toBe(true);

    const afterDelete = registerLiveActivityUpdateToken({
      ...f1Input,
      tokenOpSeq: 3,
      pushToken: 'ef'.repeat(32),
    });
    expect(afterDelete.ok).toBe(false);
    if (!afterDelete.ok) expect(afterDelete.code).toBe('activity_deleted');

    // scope='device' delete_op_id retry is idempotent even after binding_token_revision incremented!
    const currentRev = getDevicePolicy(deviceId)!.binding_token_revision;
    const deleteOpId = crypto.randomUUID();
    const delDev1 = deleteApnsLiveActivityToken({
      scope: 'device',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      deleteOpId,
      expectedBindingTokenRevision: currentRev,
      reason: 'sign_out',
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    expect(delDev1.ok).toBe(true);
    const delDevRetry = deleteApnsLiveActivityToken({
      scope: 'device',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      deleteOpId,
      expectedBindingTokenRevision: currentRev,
      reason: 'sign_out',
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    expect(delDevRetry.ok).toBe(true);
    if (delDev1.ok && delDevRetry.ok) {
      expect(delDevRetry.replayed).toBe(true);
      expect(delDevRetry.binding_token_revision).toBe(
        delDev1.binding_token_revision,
      );
    }

    // Start token re-enabled with strictly higher seq succeeds because live_activity_enabled === 1!
    const startRecovered = registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      startTokenOpSeq: 2,
      pushToStartToken: 'fe'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-rep',
      sessionId: 's-rep',
    });
    expect(startRecovered.ok).toBe(true);
  });

  test('persisted /reconcile on apns_device_policies: initial row_version=0 cache replay, dual-boundary mismatch rejection, and ending finalization', () => {
    makeUserAndSession('u-rec', 's-rec');
    const deviceId = crypto.randomUUID();
    const secret = '33'.repeat(32);

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId: 'u-rec',
      sessionId: 's-rec',
      globalHidePreview: false,
    });
    if (!bound.ok) throw new Error('bind failed');

    // Initial reconcile when no device_state row exists yet (row_version = 0).
    const r1 = reconcileApnsLiveActivities({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      reconciliationGen: 1,
      observedRowVersion: 0,
      observedBindingTokenRevision: 0,
      activeActivities: [
        { activity_id: 'orphan-old', fleet_instance_id: '1111111111111111' },
      ],
      userId: 'u-rec',
      sessionId: 's-rec',
      hasActiveWork: false,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.should_end_activity_ids).toEqual(['orphan-old']);

    // Same gen + same payload returns cached response idempotently.
    const r1Replay = reconcileApnsLiveActivities({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      reconciliationGen: 1,
      observedRowVersion: 0,
      observedBindingTokenRevision: 0,
      activeActivities: [
        { activity_id: 'orphan-old', fleet_instance_id: '1111111111111111' },
      ],
      userId: 'u-rec',
      sessionId: 's-rec',
      hasActiveWork: false,
    });
    expect(r1Replay.ok).toBe(true);
    if (r1Replay.ok) {
      expect(r1Replay.replayed).toBe(true);
      expect(r1Replay.should_end_activity_ids).toEqual(['orphan-old']);
    }

    // Claim + register activity X, then bump binding_token_revision via start-token (1 -> 2):
    // stale observed_binding_token_revision=1 MUST be rejected with 409 boundary_mismatch!
    const claim = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId: 'u-rec',
      sessionId: 's-rec',
    });
    if (!claim.ok) throw new Error('claim failed');
    const upd = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-x',
      fleetInstanceId: claim.fleet_instance_id,
      startAttemptId: claim.start_attempt_id,
      pushToken: '77'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-rec',
      sessionId: 's-rec',
      hasActiveWork: true,
    });
    if (!upd.ok) throw new Error('upd failed');

    // Rotate start token → bumps binding_token_revision from 1 to 2.
    registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      startTokenOpSeq: 1,
      pushToStartToken: '88'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-rec',
      sessionId: 's-rec',
    });

    const staleBoundary = reconcileApnsLiveActivities({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      reconciliationGen: 2,
      observedRowVersion: upd.row_version,
      observedBindingTokenRevision: upd.binding_token_revision, // stale! now +1
      activeActivities: [],
      userId: 'u-rec',
      sessionId: 's-rec',
      hasActiveWork: true,
    });
    expect(staleBoundary.ok).toBe(false);
    if (!staleBoundary.ok)
      expect(staleBoundary.code).toBe('reconcile_retry_required');

    // Transition state to `ending` and run reconcile with exact dual boundary confirming instance absent → finalizes `ending -> idle`!
    const rawDb = getApnsLiveActivityDatabase()!;
    rawDb
      .prepare(
        `UPDATE apns_live_activity_device_state SET state = 'ending', restart_after_end = 1 WHERE device_id = ?`,
      )
      .run(deviceId);
    const curState = getDeviceState('u-rec', deviceId)!;
    const curPolicy = getDevicePolicy(deviceId)!;
    const finalize = reconcileApnsLiveActivities({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      reconciliationGen: 2,
      observedRowVersion: curState.row_version,
      observedBindingTokenRevision: curPolicy.binding_token_revision,
      activeActivities: [],
      userId: 'u-rec',
      sessionId: 's-rec',
      hasActiveWork: true,
    });
    expect(finalize.ok).toBe(true);
    if (finalize.ok) {
      expect(finalize.shouldTriggerRestart).toBe(true);
      expect(getDeviceState('u-rec', deviceId)?.state).toBe('idle');
    }
  });

  test('full v98 -> downgrade v97 -> v97 native writes -> re-upgrade v98 round-trip + downgrade rollback safety', () => {
    const rawDb = buildMinimalV97Database();
    rawDb
      .prepare(
        `INSERT INTO user_sessions VALUES ('s1', 'u1', '2099-01-01T00:00:00.000Z')`,
      )
      .run();
    rawDb
      .prepare(`INSERT INTO work_items VALUES ('wi-rt', 'web:w1', 'open')`)
      .run();

    // Upgrade v97 -> v98.
    runSchemaV98Migration(rawDb as unknown as SqliteDatabase, {
      nowMs: 1_700_000_000_000,
    });
    const initialSecret = (
      rawDb
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(APPROVAL_HMAC_SECRET_KEY) as { value: string }
    ).value;

    // Insert 2 devices: d-full (confirmed plaintext unexpired) and d-redacted (redacted) + 1 legacy row.
    rawDb
      .prepare(
        `INSERT INTO apns_device_installations VALUES ('d-full', 'hash1', 3, 'b-full', 0, NULL, NULL, NULL, 1, NULL, 1700000000000)`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO apns_device_policies (device_id, user_id, session_id, binding_id, binding_tag, binding_epoch, account_hash, privacy_mode, full_preview_lease_until_ms, updated_at_ms)
         VALUES ('d-full', 'u1', 's1', 'b-full', 'cf4c4732fd3b8f8a', 3, '096ef27f70ecc78e', 'full', 1700500000000, 1700000000000)`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO apns_device_policies (device_id, user_id, session_id, binding_id, binding_tag, binding_epoch, account_hash, privacy_mode, full_preview_lease_until_ms, updated_at_ms)
         VALUES ('d-red', 'u1', 's1', 'b-red', '1111222233334444', 1, '096ef27f70ecc78e', 'redacted', NULL, 1700000000000)`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO apns_push_subscriptions (device_token, user_id, session_id, bundle_id, created_at, updated_at, device_id, binding_id, registration_id, registered_at_ms, consecutive_bad_token_count)
         VALUES ('tok-full', 'u1', 's1', 'io.happyclaw.ios', '2026-12-01', '2026-12-01', 'd-full', 'b-full', 'reg-full', 1700000000000, 2)`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO apns_push_subscriptions (device_token, user_id, session_id, bundle_id, created_at, updated_at, device_id, binding_id, registration_id, registered_at_ms, consecutive_bad_token_count)
         VALUES ('tok-red', 'u1', 's1', 'io.happyclaw.ios', '2026-12-01', '2026-12-01', 'd-red', 'b-red', 'reg-red', 1700000000000, 0)`,
      )
      .run();
    rawDb
      .prepare(
        `INSERT INTO apns_push_subscriptions (device_token, user_id, session_id, bundle_id, created_at, updated_at, device_id, binding_id, registration_id, registered_at_ms, consecutive_bad_token_count)
         VALUES ('tok-legacy', 'u1', 's1', 'io.happyclaw.ios', '2026-12-01', '2026-12-01', NULL, NULL, 'reg-leg', 1700000000000, 0)`,
      )
      .run();

    // Fault injection during downgrade rolls back cleanly!
    expect(() =>
      downgradeDatabaseV98ToV97(rawDb as unknown as SqliteDatabase, {
        nowMs: 1_700_000_001_000,
        beforeCommitHook: () => {
          throw new Error('downgrade fault');
        },
      }),
    ).toThrow('downgrade fault');
    expect(
      (
        rawDb
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('98');
    expect(
      (
        rawDb
          .prepare('SELECT COUNT(*) AS n FROM apns_push_subscriptions')
          .get() as { n: number }
      ).n,
    ).toBe(3);

    // Execute real downgrade v98 -> v97!
    const down = downgradeDatabaseV98ToV97(rawDb as unknown as SqliteDatabase, {
      nowMs: 1_700_000_001_000,
    });
    expect(down.deletedNonPlaintextSubscriptions).toBe(2); // tok-red + tok-legacy deleted!
    expect(down.clearedSurvivingSubscriptions).toBe(1); // tok-full survived & cleared
    expect(down.bumpedInstallations).toBe(1);

    // Verify surviving subscription has NULL v98 cols and consecutive_bad_token_count = 0.
    const surviving = rawDb
      .prepare(
        "SELECT * FROM apns_push_subscriptions WHERE device_token = 'tok-full'",
      )
      .get() as {
      registration_id: string | null;
      consecutive_bad_token_count: number;
    };
    expect(surviving.registration_id).toBeNull();
    expect(surviving.consecutive_bad_token_count).toBe(0);

    // Verify apns_device_installations preserved & server_generation bumped 1 -> 2.
    const inst = rawDb
      .prepare(
        "SELECT * FROM apns_device_installations WHERE device_id = 'd-full'",
      )
      .get() as { max_binding_epoch: number; server_generation: number };
    expect(inst.max_binding_epoch).toBe(3);
    expect(inst.server_generation).toBe(2);

    // Simulate v97 native write (without registration_id / registered_at_ms — triggers dropped!).
    rawDb
      .prepare(
        `INSERT INTO apns_push_subscriptions (device_token, user_id, session_id, bundle_id, created_at, updated_at)
         VALUES ('tok-v97-new', 'u1', 's1', 'io.happyclaw.ios', '2026-12-03T00:00:00.000Z', '2026-12-03T00:00:00.000Z')`,
      )
      .run();

    // Re-upgrade v97 -> v98!
    const reup = runSchemaV98Migration(rawDb as unknown as SqliteDatabase, {
      nowMs: 1_700_000_010_000,
    });
    expect(reup.reupgradedAfterDowngrade).toBe(true);

    // Verify:
    // 1) All apns_push_subscriptions got fresh non-null UUIDs
    const subsAfter = rawDb
      .prepare(
        'SELECT device_token, registration_id FROM apns_push_subscriptions',
      )
      .all() as Array<{ device_token: string; registration_id: string }>;
    expect(subsAfter).toHaveLength(2);
    for (const s of subsAfter) {
      expect(s.registration_id).toMatch(/^[0-9a-f-]{36}$/);
    }
    // 2) apns_device_installations server_generation bumped 2 -> 3
    const instReup = rawDb
      .prepare(
        "SELECT server_generation FROM apns_device_installations WHERE device_id = 'd-full'",
      )
      .get() as { server_generation: number };
    expect(instReup.server_generation).toBe(3);
    // 3) work_items.version bumped by +1000 (1 -> 1001)
    const wiReup = rawDb
      .prepare("SELECT version FROM work_items WHERE id = 'wi-rt'")
      .get() as { version: number };
    expect(wiReup.version).toBe(1001);
    // 4) HMAC secret rotated & key_gen incremented 1 -> 2
    const nextSecret = (
      rawDb
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(APPROVAL_HMAC_SECRET_KEY) as { value: string }
    ).value;
    const nextGen = (
      rawDb
        .prepare('SELECT value FROM router_state WHERE key = ?')
        .get(APPROVAL_HMAC_KEY_GEN_KEY) as { value: string }
    ).value;
    expect(nextSecret).not.toBe(initialSecret);
    expect(nextGen).toBe('2');

    rawDb.close();
  });

  test('review hardening: secondary activity deletion preserves primary, ending primary rotation enqueues replacement end, and scope=token delete replays without activity_id', () => {
    makeUserAndSession('u-sec', 's-sec');
    const deviceId = crypto.randomUUID();
    const secret = '88'.repeat(32);
    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId: 'u-sec',
      sessionId: 's-sec',
      globalHidePreview: false,
    });
    if (!bound.ok) throw new Error('bind failed');

    const claim = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId: 'u-sec',
      sessionId: 's-sec',
    });
    if (!claim.ok) throw new Error('claim failed');

    const primary = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-primary-1',
      fleetInstanceId: claim.fleet_instance_id,
      startAttemptId: claim.start_attempt_id,
      pushToken: '11'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-sec',
      sessionId: 's-sec',
      hasActiveWork: true,
    });
    expect(primary.ok).toBe(true);
    if (!primary.ok) return;

    // Secondary activity on the SAME instance reports ended → MUST NOT terminate primary!
    const delSecondary = deleteApnsLiveActivityToken({
      scope: 'activity',
      reason: 'ended',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      fleetInstanceId: claim.fleet_instance_id,
      activityId: 'act-secondary-2',
      tokenOpSeq: 1,
      userId: 'u-sec',
      sessionId: 's-sec',
    });
    expect(delSecondary.ok).toBe(true);
    const stateAfterSecDel = getDeviceState('u-sec', deviceId)!;
    expect(stateAfterSecDel.state).toBe('active');
    expect(stateAfterSecDel.primary_activity_id).toBe('act-primary-1');

    // Policy disable commits `active -> ending` + Outbox('end') atomically in the same tx!
    const polDisable = updateApnsDevicePolicy({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      policyRevision: 1,
      privacyMode: 'redacted',
      badgeEnabled: true,
      timeSensitiveEnabled: false,
      liveActivityEnabled: false,
      userId: 'u-sec',
      sessionId: 's-sec',
      globalHidePreview: false,
      hasActiveWork: true,
      buildEndPayloadJson: () => '{"aps":{"event":"end"}}',
    });
    expect(polDisable.ok).toBe(true);
    expect(getDeviceState('u-sec', deviceId)?.state).toBe('ending');

    // Primary update-token rotates WHILE `ending` → stores new token, stays `ending`, enqueues replacement `end`!
    const rotDuringEnding = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-primary-1',
      fleetInstanceId: claim.fleet_instance_id,
      startAttemptId: claim.start_attempt_id,
      pushToken: '22'.repeat(32),
      tokenOpSeq: 2,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-sec',
      sessionId: 's-sec',
      hasActiveWork: false,
      buildEndPayloadJson: () => '{"aps":{"event":"end"}}',
    });
    expect(rotDuringEnding.ok).toBe(true);
    if (!rotDuringEnding.ok) return;
    expect(rotDuringEnding.state).toBe('ending');
    expect(rotDuringEnding.should_end).toBe(true);

    // scope='token' push_to_update DELETE without activity_id is idempotent on lost-response retry!
    const delTok1 = deleteApnsLiveActivityToken({
      scope: 'token',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      tokenKind: 'push_to_update',
      registrationId: rotDuringEnding.registration_id,
      tokenOpSeq: 3,
      userId: 'u-sec',
      sessionId: 's-sec',
    });
    expect(delTok1.ok).toBe(true);
    const delTokReplay = deleteApnsLiveActivityToken({
      scope: 'token',
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      tokenKind: 'push_to_update',
      registrationId: rotDuringEnding.registration_id,
      tokenOpSeq: 3,
      userId: 'u-sec',
      sessionId: 's-sec',
    });
    expect(delTokReplay.ok).toBe(true);
    if (delTokReplay.ok) expect(delTokReplay.replayed).toBe(true);
  });

  test('redacted-active island survives reconcile without restart while presence foreground->background after TTL still triggers background check', () => {
    makeUserAndSession('u-r8', 's-r8');
    const deviceId = crypto.randomUUID();
    const secret = '99'.repeat(32);
    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId: 'u-r8',
      sessionId: 's-r8',
      globalHidePreview: false,
    });
    if (!bound.ok) throw new Error('bind failed');

    const claim = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId: 'u-r8',
      sessionId: 's-r8',
    });
    if (!claim.ok) throw new Error('claim failed');

    const reg = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-r8-1',
      fleetInstanceId: claim.fleet_instance_id,
      startAttemptId: claim.start_attempt_id,
      pushToken: '22'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId: 'u-r8',
      sessionId: 's-r8',
    });
    expect(reg.ok).toBe(true);

    // Tighten active island from full -> redacted (privacy_epoch bumps 1 -> 2,
    // state stays 'active' with created_privacy_epoch=1)
    const tighten = updateApnsDevicePolicy({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      policySeq: 1,
      liveActivityEnabled: true,
      privacyMode: 'redacted',
      globalHidePreview: false,
      userId: 'u-r8',
      sessionId: 's-r8',
    });
    expect(tighten.ok).toBe(true);
    const stateBeforeRec = getDeviceState('u-r8', deviceId)!;
    const policyBeforeRec = getDevicePolicy(deviceId)!;
    expect(stateBeforeRec.state).toBe('active');

    // Reconcile must keep the tightened redacted active island alive!
    const rec = reconcileApnsLiveActivities({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      reconciliationGen: 1,
      observedRowVersion: stateBeforeRec.row_version,
      observedBindingTokenRevision: policyBeforeRec.binding_token_revision,
      activeActivities: [
        {
          activity_id: 'act-r8-1',
          fleet_instance_id: claim.fleet_instance_id,
        },
      ],
      userId: 'u-r8',
      sessionId: 's-r8',
      hasActiveWork: true,
    });
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.should_end_activity_ids).toEqual([]);
      expect(rec.removed).toBe(0);
    }

    // Presence: foreground=true at t=1_000_000 (90s TTL expires at 1_090_000),
    // then foreground=false at t=1_100_000 (after TTL) must still report transition!
    const p1 = updateApnsDevicePresence({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      foreground: true,
      globalHidePreview: false,
      userId: 'u-r8',
      sessionId: 's-r8',
      nowMs: 1_000_000,
    });
    expect(p1.ok).toBe(true);
    const p2 = updateApnsDevicePresence({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      foreground: false,
      globalHidePreview: false,
      userId: 'u-r8',
      sessionId: 's-r8',
      nowMs: 1_100_000,
    });
    expect(p2.ok).toBe(true);
    if (p2.ok) {
      expect(p2.transitionedFgToBg).toBe(true);
    }
  });
});
