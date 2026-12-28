/**
 * APNs push subscriptions: one row per iOS/macOS device token, owned by the
 * signed-in user and bound to the login session (and optionally v98 device
 * binding) that registered it.
 *
 * Schema v98 hardening (RFC-0002 §2.1 & §2.3):
 * - Non-reusable UUIDv4 `registration_id` + `registered_at_ms` enforced by
 *   BEFORE INSERT / BEFORE UPDATE triggers;
 * - Strict isolation between legacy (`binding_id IS NULL`) and bound rows;
 * - Idempotent same-binding registration preserves `registration_id` and
 *   `consecutive_bad_token_count`;
 * - Dual-writes `last_success_at` (ISO-8601) + `last_success_at_ms` without
 *   mutating `updated_at`, and atomically clears bad-token counters on 200;
 * - Versioned 410 removal (`registered_at_ms <= apnsTimestampMs`) and
 *   protected 3-strike `BadDeviceToken` observation with NULL-safe
 *   `(last_success_at_ms IS NULL OR last_success_at_ms < :attempt_started_at_ms)`.
 */
import crypto from 'node:crypto';

import { logger } from './logger.js';
import { ensureColumn } from './sqlite-columns.js';

export interface SqliteRunResult {
  changes: number;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction<T extends (...args: never[]) => unknown>(
    fn: T,
  ): T & {
    immediate: T;
  };
}

export type ApnsEnvironment = 'production' | 'sandbox';

export interface ApnsPushSubscription {
  device_token: string;
  user_id: string;
  session_id: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  platform: string;
  user_agent: string | null;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
  device_id: string | null;
  binding_id: string | null;
  registration_id: string;
  registered_at_ms: number;
  last_success_at_ms: number | null;
  last_error_reason: string | null;
  consecutive_bad_token_count: number;
  last_bad_token_at_ms: number | null;
}

export interface ApnsPushSubscriptionInput {
  deviceToken: string;
  userId: string;
  sessionId: string;
  bundleId: string;
  environment: ApnsEnvironment;
  platform?: string;
  userAgent?: string | null;
  deviceId?: string | null;
  bindingId?: string | null;
  nowMs?: number;
  /**
   * Optional transactional guard executed inside the same `BEGIN IMMEDIATE`
   * write transaction before mutating `apns_push_subscriptions` (used for
   * atomic bound `/register` verification + pruning).
   */
  verifyInTransaction?: () =>
    | { ok: true }
    | { ok: false; status: 401 | 403 | 409; code: string };
  /** Optional max subscriptions per user pruned atomically inside the same tx. */
  maxSubscriptionsPerUser?: number;
}

export interface ApnsUpsertResult {
  status: 'ok' | 'reassigned' | 'conflict_bound' | 'auth_failed';
  registrationId?: string;
  authStatus?: 401 | 403 | 409;
  authCode?: string;
}

export const BAD_DEVICE_TOKEN_SPACING_MS = 600_000;
export const BAD_DEVICE_TOKEN_THRESHOLD = 3;

let database: SqliteDatabase | null = null;
const statements = new Map<string, SqliteStatement>();

function requireDatabase(): SqliteDatabase {
  if (!database) throw new Error('APNs push store is not initialized');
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

const APNS_SUB_COLUMNS = `device_token, user_id, session_id, bundle_id, environment, platform, user_agent, created_at, updated_at, last_success_at, device_id, binding_id, registration_id, registered_at_ms, last_success_at_ms, last_error_reason, consecutive_bad_token_count, last_bad_token_at_ms`;

function createNotNullTriggers(db: SqliteDatabase): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_apns_push_subscriptions_notnull_insert
    BEFORE INSERT ON apns_push_subscriptions
    WHEN NEW.registration_id IS NULL OR length(trim(NEW.registration_id)) = 0 OR NEW.registered_at_ms IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'apns_push_subscriptions requires registration_id and registered_at_ms');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_apns_push_subscriptions_notnull_update
    BEFORE UPDATE OF registration_id, registered_at_ms ON apns_push_subscriptions
    WHEN NEW.registration_id IS NULL OR length(trim(NEW.registration_id)) = 0 OR NEW.registered_at_ms IS NULL
    BEGIN
      SELECT RAISE(ABORT, 'apns_push_subscriptions requires registration_id and registered_at_ms');
    END;
  `);
}

/**
 * Upgrade `apns_push_subscriptions` to v98 inside the caller's atomic
 * migration transaction: adds 8 columns, backfills UUIDv4 `registration_id`
 * and millisecond timestamps, and installs dual NOT NULL triggers.
 */
export function ensureApnsPushV98Schema(
  db: SqliteDatabase,
  options?: { forceReissue?: boolean },
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS apns_push_subscriptions (
      device_token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bundle_id TEXT NOT NULL,
      environment TEXT NOT NULL DEFAULT 'production',
      platform TEXT NOT NULL DEFAULT 'ios',
      user_agent TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_success_at TEXT,
      device_id TEXT,
      binding_id TEXT,
      registration_id TEXT,
      registered_at_ms INTEGER,
      last_success_at_ms INTEGER,
      last_error_reason TEXT,
      consecutive_bad_token_count INTEGER NOT NULL DEFAULT 0,
      last_bad_token_at_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_user
      ON apns_push_subscriptions(user_id);
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_session
      ON apns_push_subscriptions(session_id);
  `);

  ensureColumn(db, 'apns_push_subscriptions', 'device_id', 'TEXT');
  ensureColumn(db, 'apns_push_subscriptions', 'binding_id', 'TEXT');
  ensureColumn(db, 'apns_push_subscriptions', 'registration_id', 'TEXT');
  ensureColumn(db, 'apns_push_subscriptions', 'registered_at_ms', 'INTEGER');
  ensureColumn(db, 'apns_push_subscriptions', 'last_success_at_ms', 'INTEGER');
  ensureColumn(db, 'apns_push_subscriptions', 'last_error_reason', 'TEXT');
  ensureColumn(
    db,
    'apns_push_subscriptions',
    'consecutive_bad_token_count',
    'INTEGER NOT NULL DEFAULT 0',
  );
  ensureColumn(
    db,
    'apns_push_subscriptions',
    'last_bad_token_at_ms',
    'INTEGER',
  );

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_device
      ON apns_push_subscriptions(device_id);
    CREATE INDEX IF NOT EXISTS idx_apns_push_subscriptions_binding
      ON apns_push_subscriptions(binding_id);
  `);

  // Drop triggers temporarily during backfill/reissue if present so partial
  // rows can be cleanly updated in the same transaction.
  db.exec(`
    DROP TRIGGER IF EXISTS trg_apns_push_subscriptions_notnull_insert;
    DROP TRIGGER IF EXISTS trg_apns_push_subscriptions_notnull_update;
  `);

  const rows = db
    .prepare(
      options?.forceReissue
        ? 'SELECT device_token, updated_at, last_success_at FROM apns_push_subscriptions'
        : `SELECT device_token, updated_at, last_success_at
           FROM apns_push_subscriptions
           WHERE registration_id IS NULL OR length(trim(registration_id)) = 0
              OR registered_at_ms IS NULL
              OR (last_success_at IS NOT NULL AND last_success_at_ms IS NULL)`,
    )
    .all() as Array<{
    device_token: string;
    updated_at: string;
    last_success_at: string | null;
  }>;

  if (rows.length > 0) {
    const updateRow = db.prepare(
      `UPDATE apns_push_subscriptions
       SET registration_id = ?,
           registered_at_ms = ?,
           last_success_at_ms = ?
       WHERE device_token = ?`,
    );
    const keepExistingIdUpdate = db.prepare(
      `UPDATE apns_push_subscriptions
       SET registration_id = COALESCE(NULLIF(trim(registration_id), ''), ?),
           registered_at_ms = COALESCE(registered_at_ms, ?),
           last_success_at_ms = COALESCE(last_success_at_ms, ?)
       WHERE device_token = ?`,
    );
    for (const row of rows) {
      const parsedUpdated = Date.parse(row.updated_at);
      let registeredAtMs = 0;
      if (Number.isFinite(parsedUpdated)) {
        registeredAtMs = Math.trunc(parsedUpdated);
      } else {
        logger.warn(
          { updatedAt: row.updated_at },
          'APNs v98 backfill: corrupt updated_at timestamp, falling back to 0',
        );
      }

      let lastSuccessAtMs: number | null = null;
      if (row.last_success_at !== null) {
        const parsedSuccess = Date.parse(row.last_success_at);
        if (Number.isFinite(parsedSuccess)) {
          lastSuccessAtMs = Math.trunc(parsedSuccess);
        } else {
          logger.warn(
            { lastSuccessAt: row.last_success_at },
            'APNs v98 backfill: corrupt last_success_at timestamp, falling back to NULL',
          );
        }
      }

      const freshUuid = crypto.randomUUID();
      if (options?.forceReissue) {
        updateRow.run(
          freshUuid,
          registeredAtMs,
          lastSuccessAtMs,
          row.device_token,
        );
      } else {
        keepExistingIdUpdate.run(
          freshUuid,
          registeredAtMs,
          lastSuccessAtMs,
          row.device_token,
        );
      }
    }
  }

  createNotNullTriggers(db);
}

export function initApnsPushStore(
  db: SqliteDatabase | null,
  options?: { skipSchemaMigration?: boolean },
): void {
  database = db;
  statements.clear();
  if (!db) return;

  if (!options?.skipSchemaMigration) {
    ensureApnsPushV98Schema(db);
  }

  const hasSessions = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user_sessions'",
    )
    .get();
  if (hasSessions) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_apns_push_subscriptions_session_end
      AFTER DELETE ON user_sessions
      BEGIN
        DELETE FROM apns_push_subscriptions WHERE session_id = OLD.id;
      END;
    `);
  }
}

export function isApnsPushStoreReady(): boolean {
  return database !== null;
}

/**
 * Upsert an APNs device token subscription with RFC-0002 §2.1(5) isolation:
 * - Legacy callers (`bindingId` omitted/null) cannot touch bound rows
 *   (`binding_id IS NOT NULL`), returning `{ status: 'conflict_bound' }`;
 * - Same `(device_token, user_id, session_id, binding_id)` re-registration is
 *   idempotent and preserves `registration_id`, `registered_at_ms`, and
 *   `consecutive_bad_token_count`;
 * - Account switch, legacy→bound upgrade, or new binding issues a fresh UUIDv4
 *   `registration_id` and resets error counters.
 */
export function upsertApnsPushSubscriptionDetailed(
  input: ApnsPushSubscriptionInput,
): ApnsUpsertResult {
  const db = requireDatabase();
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const deviceId = input.deviceId ?? null;
  const bindingId = input.bindingId ?? null;

  return db
    .transaction((): ApnsUpsertResult => {
      if (input.verifyInTransaction) {
        const auth = input.verifyInTransaction();
        if (!auth.ok) {
          return {
            status: 'auth_failed',
            authStatus: auth.status,
            authCode: auth.code,
          };
        }
      }

      const existing = stmt(
        `SELECT ${APNS_SUB_COLUMNS} FROM apns_push_subscriptions WHERE device_token = ?`,
      ).get(input.deviceToken) as ApnsPushSubscription | undefined;

      // Legacy caller must never overwrite or delete a bound row.
      if (!bindingId && existing && existing.binding_id !== null) {
        return { status: 'conflict_bound' };
      }

      const sameBindingIdentity =
        Boolean(existing) &&
        existing!.user_id === input.userId &&
        existing!.session_id === input.sessionId &&
        existing!.binding_id === bindingId;

      let result: ApnsUpsertResult;
      if (sameBindingIdentity && existing) {
        const configChanged =
          existing.bundle_id !== input.bundleId ||
          existing.environment !== input.environment;
        // Refresh registered_at_ms on confirmation (preventing a delayed 410
        // from before confirmation from deleting the reconfirmed row) while
        // preserving registration_id and consecutive_bad_token_count!
        // Clear diagnostic quarantine only when bundle_id/environment corrected.
        stmt(
          `UPDATE apns_push_subscriptions
         SET bundle_id = ?,
             environment = ?,
             platform = ?,
             user_agent = ?,
             device_id = ?,
             registered_at_ms = MAX(registered_at_ms, ?),
             last_error_reason = CASE WHEN ? = 1 THEN NULL ELSE last_error_reason END,
             consecutive_bad_token_count = CASE WHEN ? = 1 THEN 0 ELSE consecutive_bad_token_count END,
             last_bad_token_at_ms = CASE WHEN ? = 1 THEN NULL ELSE last_bad_token_at_ms END,
             updated_at = ?
         WHERE device_token = ?`,
        ).run(
          input.bundleId,
          input.environment,
          input.platform ?? 'ios',
          input.userAgent ?? null,
          deviceId,
          nowMs,
          configChanged ? 1 : 0,
          configChanged ? 1 : 0,
          configChanged ? 1 : 0,
          nowIso,
          input.deviceToken,
        );
        result = {
          status: 'ok',
          registrationId: existing.registration_id,
        };
      } else {
        const reassigned = Boolean(
          existing && existing.user_id !== input.userId,
        );
        const registrationId = crypto.randomUUID();

        // Atomically retire superseded ordinary APNs tokens for the same bound
        // installation + binding + topic + environment on device token rotation!
        if (bindingId && deviceId) {
          stmt(
            `DELETE FROM apns_push_subscriptions
             WHERE device_id = ? AND binding_id = ? AND bundle_id = ? AND environment = ?
               AND device_token <> ?`,
          ).run(
            deviceId,
            bindingId,
            input.bundleId,
            input.environment,
            input.deviceToken,
          );
        }

        if (existing) {
          stmt(
            'DELETE FROM apns_push_subscriptions WHERE device_token = ?',
          ).run(input.deviceToken);
        }

        stmt(
          `INSERT INTO apns_push_subscriptions (
        device_token, user_id, session_id, bundle_id, environment, platform, user_agent,
        created_at, updated_at, last_success_at,
        device_id, binding_id, registration_id, registered_at_ms, last_success_at_ms,
        last_error_reason, consecutive_bad_token_count, last_bad_token_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, 0, NULL)`,
        ).run(
          input.deviceToken,
          input.userId,
          input.sessionId,
          input.bundleId,
          input.environment,
          input.platform ?? 'ios',
          input.userAgent ?? null,
          nowIso,
          nowIso,
          deviceId,
          bindingId,
          registrationId,
          nowMs,
        );
        result = {
          status: reassigned ? 'reassigned' : 'ok',
          registrationId,
        };
      }

      if (
        typeof input.maxSubscriptionsPerUser === 'number' &&
        input.maxSubscriptionsPerUser > 0
      ) {
        // Legacy callers prune strictly `binding_id IS NULL` rows so a legacy client
        // can NEVER evict bound subscriptions; deletions are fenced by registration_id.
        const staleRows = bindingId
          ? (stmt(
              `SELECT device_token, registration_id
               FROM apns_push_subscriptions
               WHERE user_id = ?
               ORDER BY updated_at DESC
               LIMIT -1 OFFSET ?`,
            ).all(input.userId, input.maxSubscriptionsPerUser) as Array<{
              device_token: string;
              registration_id: string;
            }>)
          : (stmt(
              `SELECT device_token, registration_id
               FROM apns_push_subscriptions
               WHERE user_id = ? AND binding_id IS NULL
               ORDER BY updated_at DESC
               LIMIT -1 OFFSET ?`,
            ).all(input.userId, input.maxSubscriptionsPerUser) as Array<{
              device_token: string;
              registration_id: string;
            }>);
        for (const stale of staleRows) {
          stmt(
            `DELETE FROM apns_push_subscriptions
             WHERE device_token = ? AND user_id = ? AND registration_id = ?`,
          ).run(stale.device_token, input.userId, stale.registration_id);
        }
      }

      return result;
    })
    .immediate();
}

/** Backwards-compatible wrapper preserving `'ok' | 'reassigned' | 'conflict_bound'` for callers. */
export function upsertApnsPushSubscription(
  input: ApnsPushSubscriptionInput,
): 'ok' | 'reassigned' | 'conflict_bound' | 'auth_failed' {
  return upsertApnsPushSubscriptionDetailed(input).status;
}

export function isUserSessionAlive(
  userId: string,
  sessionId: string,
  nowMs = Date.now(),
): boolean {
  if (!database) return false;
  const nowIso = new Date(nowMs).toISOString();
  const row = stmt(
    `SELECT expires_at FROM user_sessions WHERE id = ? AND user_id = ?`,
  ).get(sessionId, userId) as { expires_at: string } | undefined;
  return Boolean(row && row.expires_at >= nowIso);
}

export function getApnsPushSubscription(
  deviceToken: string,
): ApnsPushSubscription | undefined {
  if (!database) return undefined;
  return stmt(
    `SELECT ${APNS_SUB_COLUMNS}
     FROM apns_push_subscriptions
     WHERE device_token = ?`,
  ).get(deviceToken) as ApnsPushSubscription | undefined;
}

export function listApnsPushSubscriptions(
  userId: string,
): ApnsPushSubscription[] {
  if (!database) return [];
  return stmt(
    `SELECT ${APNS_SUB_COLUMNS}
     FROM apns_push_subscriptions
     WHERE user_id = ?
     ORDER BY updated_at DESC`,
  ).all(userId) as ApnsPushSubscription[];
}

export function listStaleApnsPushSubscriptions(
  userId: string,
  keepNewest: number,
): ApnsPushSubscription[] {
  return stmt(
    `SELECT ${APNS_SUB_COLUMNS}
     FROM apns_push_subscriptions
     WHERE user_id = ?
     ORDER BY updated_at DESC
     LIMIT -1 OFFSET ?`,
  ).all(userId, keepNewest) as ApnsPushSubscription[];
}

export function deleteApnsPushSubscription(
  deviceToken: string,
  userId?: string,
): number {
  if (userId) {
    return stmt(
      'DELETE FROM apns_push_subscriptions WHERE device_token = ? AND user_id = ?',
    ).run(deviceToken, userId).changes;
  }
  return stmt('DELETE FROM apns_push_subscriptions WHERE device_token = ?').run(
    deviceToken,
  ).changes;
}

/** Legacy `/unregister` strictly isolated to `binding_id IS NULL` rows. */
export function deleteLegacyApnsPushSubscription(
  deviceToken: string,
  userId: string,
  sessionId: string,
): number {
  return stmt(
    `DELETE FROM apns_push_subscriptions
     WHERE device_token = ? AND user_id = ? AND session_id = ? AND binding_id IS NULL`,
  ).run(deviceToken, userId, sessionId).changes;
}

/** Bound `/unregister` strictly requires matching `binding_id` and `registration_id`. */
export function deleteBoundApnsPushSubscription(
  deviceToken: string,
  userId: string,
  sessionId: string,
  bindingId: string,
  registrationId: string,
): number {
  return stmt(
    `DELETE FROM apns_push_subscriptions
     WHERE device_token = ? AND user_id = ? AND session_id = ?
       AND binding_id = ? AND registration_id = ?`,
  ).run(deviceToken, userId, sessionId, bindingId, registrationId).changes;
}

/**
 * Versioned deletion on confirmed APNs HTTP 410 + `reason === 'Unregistered'`.
 * When `apnsTimestampMs` is provided, refuses to delete a newer registration.
 */
export function deleteApnsPushSubscriptionOnUnregistered(
  deviceToken: string,
  registrationId: string,
  apnsTimestampMs?: number | null,
): number {
  if (
    typeof apnsTimestampMs === 'number' &&
    Number.isFinite(apnsTimestampMs) &&
    apnsTimestampMs > 0
  ) {
    return stmt(
      `DELETE FROM apns_push_subscriptions
       WHERE device_token = ? AND registration_id = ? AND registered_at_ms <= ?`,
    ).run(deviceToken, registrationId, Math.trunc(apnsTimestampMs)).changes;
  }
  return stmt(
    `DELETE FROM apns_push_subscriptions
     WHERE device_token = ? AND registration_id = ?`,
  ).run(deviceToken, registrationId).changes;
}

/**
 * Protected 3-strike `BadDeviceToken` observation (RFC-0002 §2.1(5)):
 * - NULL-safe guard `(last_success_at_ms IS NULL OR last_success_at_ms < :attempt_started_at_ms)`;
 * - Minimum 600s spacing between observations for the same `registration_id`;
 * - Removes the single row by `registration_id` once `consecutive_bad_token_count >= 3`.
 */
export function recordApnsBadDeviceToken(
  deviceToken: string,
  registrationId: string,
  attemptStartedAtMs: number,
  expected?: { bundleId: string; environment: ApnsEnvironment },
): { incremented: boolean; removed: boolean; count: number } {
  const db = requireDatabase();
  return db
    .transaction(() => {
      const updateRes = expected
        ? stmt(
            `UPDATE apns_push_subscriptions
           SET consecutive_bad_token_count = consecutive_bad_token_count + 1,
               last_bad_token_at_ms = ?,
               last_error_reason = 'BadDeviceToken'
           WHERE device_token = ?
             AND registration_id = ?
             AND bundle_id = ?
             AND environment = ?
             AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
             AND (last_bad_token_at_ms IS NULL OR (? - last_bad_token_at_ms) >= ?)`,
          ).run(
            attemptStartedAtMs,
            deviceToken,
            registrationId,
            expected.bundleId,
            expected.environment,
            attemptStartedAtMs,
            attemptStartedAtMs,
            BAD_DEVICE_TOKEN_SPACING_MS,
          )
        : stmt(
            `UPDATE apns_push_subscriptions
           SET consecutive_bad_token_count = consecutive_bad_token_count + 1,
               last_bad_token_at_ms = ?,
               last_error_reason = 'BadDeviceToken'
           WHERE device_token = ?
             AND registration_id = ?
             AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
             AND (last_bad_token_at_ms IS NULL OR (? - last_bad_token_at_ms) >= ?)`,
          ).run(
            attemptStartedAtMs,
            deviceToken,
            registrationId,
            attemptStartedAtMs,
            attemptStartedAtMs,
            BAD_DEVICE_TOKEN_SPACING_MS,
          );

      const row = (
        expected
          ? stmt(
              `SELECT consecutive_bad_token_count
             FROM apns_push_subscriptions
             WHERE device_token = ? AND registration_id = ? AND bundle_id = ? AND environment = ?`,
            ).get(
              deviceToken,
              registrationId,
              expected.bundleId,
              expected.environment,
            )
          : stmt(
              `SELECT consecutive_bad_token_count
             FROM apns_push_subscriptions
             WHERE device_token = ? AND registration_id = ?`,
            ).get(deviceToken, registrationId)
      ) as { consecutive_bad_token_count: number } | undefined;

      const count = row?.consecutive_bad_token_count ?? 0;
      if (count >= BAD_DEVICE_TOKEN_THRESHOLD) {
        const delRes = expected
          ? stmt(
              `DELETE FROM apns_push_subscriptions
             WHERE device_token = ?
               AND registration_id = ?
               AND bundle_id = ?
               AND environment = ?
               AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
               AND consecutive_bad_token_count >= ?`,
            ).run(
              deviceToken,
              registrationId,
              expected.bundleId,
              expected.environment,
              attemptStartedAtMs,
              BAD_DEVICE_TOKEN_THRESHOLD,
            )
          : stmt(
              `DELETE FROM apns_push_subscriptions
             WHERE device_token = ?
               AND registration_id = ?
               AND (last_success_at_ms IS NULL OR last_success_at_ms < ?)
               AND consecutive_bad_token_count >= ?`,
            ).run(
              deviceToken,
              registrationId,
              attemptStartedAtMs,
              BAD_DEVICE_TOKEN_THRESHOLD,
            );
        return {
          incremented: updateRes.changes > 0,
          removed: delRes.changes > 0,
          count,
        };
      }

      return {
        incremented: updateRes.changes > 0,
        removed: false,
        count,
      };
    })
    .immediate();
}

/** Record diagnostic error without deleting the row (e.g. `DeviceTokenNotForTopic`),
 * fenced against corrected `bundle_id`/`environment` when provided! */
export function recordApnsSubscriptionDiagnosticError(
  deviceToken: string,
  registrationId: string,
  reason: string,
  expected?: { bundleId: string; environment: ApnsEnvironment },
): void {
  if (expected) {
    stmt(
      `UPDATE apns_push_subscriptions
       SET last_error_reason = ?
       WHERE device_token = ? AND registration_id = ?
         AND bundle_id = ? AND environment = ?`,
    ).run(
      reason.slice(0, 200),
      deviceToken,
      registrationId,
      expected.bundleId,
      expected.environment,
    );
    return;
  }
  stmt(
    `UPDATE apns_push_subscriptions
     SET last_error_reason = ?
     WHERE device_token = ? AND registration_id = ?`,
  ).run(reason.slice(0, 200), deviceToken, registrationId);
}

/**
 * Dual-write `last_success_at` (ISO-8601) and `last_success_at_ms`, and
 * atomically reset bad-token counters. Does NOT overwrite `updated_at`.
 */
export function markApnsPushSuccess(
  deviceToken: string,
  registrationId?: string,
  nowMs = Date.now(),
): void {
  const nowIso = new Date(nowMs).toISOString();
  if (registrationId) {
    stmt(
      `UPDATE apns_push_subscriptions
       SET last_success_at = ?,
           last_success_at_ms = ?,
           last_error_reason = NULL,
           consecutive_bad_token_count = 0,
           last_bad_token_at_ms = NULL
       WHERE device_token = ? AND registration_id = ?`,
    ).run(nowIso, nowMs, deviceToken, registrationId);
    return;
  }
  stmt(
    `UPDATE apns_push_subscriptions
     SET last_success_at = ?,
         last_success_at_ms = ?,
         last_error_reason = NULL,
         consecutive_bad_token_count = 0,
         last_bad_token_at_ms = NULL
     WHERE device_token = ?`,
  ).run(nowIso, nowMs, deviceToken);
}

/**
 * Move a session's APNs subscriptions to the session replacing it, so the
 * device that changed the password keeps its push while other sessions end.
 */
export function moveApnsPushSubscriptionsToSession(
  userId: string,
  fromSessionId: string,
  toSessionId: string,
): number {
  if (!database) return 0;
  return stmt(
    `UPDATE apns_push_subscriptions SET session_id = ?
     WHERE user_id = ? AND session_id = ?`,
  ).run(toSessionId, userId, fromSessionId).changes;
}
