/**
 * Emergency Schema v98 -> v97 downgrade script (RFC-0002 §2.3).
 *
 * Usage (with service stopped):
 *   npx tsx scripts/downgrade-v98-to-v97.ts [path/to/messages.db]
 *
 * Guarantees:
 * - Single atomic `BEGIN IMMEDIATE ... COMMIT` transaction;
 * - Zero plaintext leak: deletes every `apns_push_subscriptions` row not
 *   backed by a confirmed active `privacy_mode = 'full'` policy with an
 *   unexpired lease before dropping `apns_device_policies`;
 * - Preserves `apns_device_installations` high-watermarks and bumps
 *   `server_generation = server_generation + 1`;
 * - Drops the 6 v98 session/Live-Activity tables and all v98 triggers;
 * - Clears surviving v98 columns on `apns_push_subscriptions` with
 *   `consecutive_bad_token_count = 0`;
 * - Writes `router_state['downgraded_from_v98_at']` and resets `schema_version = 97`
 *   so a subsequent v97 -> v98 re-upgrade cleanly re-issues UUIDs, bumps
 *   `work_items.version += 1000`, and rotates `apns_approval_hmac_secret`.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

import { DOWNGRADED_FROM_V98_AT_KEY } from '../src/apns-live-activity-store.js';
import type { SqliteDatabase } from '../src/apns-push-store.js';

export interface DowngradeV98Result {
  deletedNonPlaintextSubscriptions: number;
  clearedSurvivingSubscriptions: number;
  bumpedInstallations: number;
  downgradedAt: string;
}

export function downgradeDatabaseV98ToV97(
  db: SqliteDatabase,
  options?: {
    nowMs?: number;
    /** Test-only fault-injection callback invoked before commit to verify rollback. */
    beforeCommitHook?: () => void;
  },
): DowngradeV98Result {
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return db
    .transaction((): DowngradeV98Result => {
      const versionRow = db
        .prepare("SELECT value FROM router_state WHERE key = 'schema_version'")
        .get() as { value: string } | undefined;
      if (versionRow?.value !== '98') {
        throw new Error(
          `Refusing downgrade: expected schema_version=98, got ${versionRow?.value ?? 'null'}`,
        );
      }

      // 1. Privacy zero-leak forced cleanup: delete all subscriptions that are NOT
      // explicitly confirmed plaintext with an active unexpired lease.
      const hasPolicies = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apns_device_policies'",
          )
          .get(),
      );
      let deletedNonPlaintextSubscriptions = 0;
      if (hasPolicies) {
        deletedNonPlaintextSubscriptions = db
          .prepare(
            `DELETE FROM apns_push_subscriptions
           WHERE device_token NOT IN (
             SELECT s.device_token
             FROM apns_push_subscriptions s
             JOIN apns_device_policies p
               ON p.device_id = s.device_id
              AND p.binding_id = s.binding_id
              AND p.user_id = s.user_id
              AND p.session_id = s.session_id
             WHERE p.privacy_mode = 'full'
               AND p.full_preview_lease_until_ms IS NOT NULL
               AND p.full_preview_lease_until_ms > ?
           )`,
          )
          .run(nowMs).changes;
      } else {
        deletedNonPlaintextSubscriptions = db
          .prepare('DELETE FROM apns_push_subscriptions')
          .run().changes;
      }

      // 2. Preserve apns_device_installations high-watermarks and bump server_generation.
      const hasInstallations = Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apns_device_installations'",
          )
          .get(),
      );
      const bumpedInstallations = hasInstallations
        ? db
            .prepare(
              `UPDATE apns_device_installations
             SET server_generation = server_generation + 1,
                 current_binding_id = NULL,
                 revoked_at_ms = ?,
                 updated_at_ms = ?`,
            )
            .run(nowMs, nowMs).changes
        : 0;

      // Drop v98 triggers and the 6 session/LA tables (keeping apns_device_installations).
      db.exec(`
      DROP TRIGGER IF EXISTS trg_apns_live_activity_session_end;
      DROP TRIGGER IF EXISTS trg_apns_push_subscriptions_notnull_insert;
      DROP TRIGGER IF EXISTS trg_apns_push_subscriptions_notnull_update;

      DROP TABLE IF EXISTS apns_live_activity_outbox;
      DROP TABLE IF EXISTS apns_live_activity_tombstones;
      DROP TABLE IF EXISTS apns_live_activity_device_state;
      DROP TABLE IF EXISTS apns_live_activity_token_watermarks;
      DROP TABLE IF EXISTS apns_live_activity_tokens;
      DROP TABLE IF EXISTS apns_device_policies;
    `);

      // 3. Clear surviving v98 columns on apns_push_subscriptions (strictly setting count = 0).
      const clearedSurvivingSubscriptions = db
        .prepare(
          `UPDATE apns_push_subscriptions
         SET device_id = NULL,
             binding_id = NULL,
             registration_id = NULL,
             registered_at_ms = NULL,
             last_error_reason = NULL,
             last_bad_token_at_ms = NULL,
             consecutive_bad_token_count = 0`,
        )
        .run().changes;

      // 4. Record downgrade marker and reset schema_version to 97.
      db.prepare(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run(DOWNGRADED_FROM_V98_AT_KEY, nowIso);
      db.prepare(
        "INSERT OR REPLACE INTO router_state (key, value) VALUES ('schema_version', '97')",
      ).run();

      if (options?.beforeCommitHook) {
        options.beforeCommitHook();
      }

      return {
        deletedNonPlaintextSubscriptions,
        clearedSurvivingSubscriptions,
        bumpedInstallations,
        downgradedAt: nowIso,
      };
    })
    .immediate();
}

async function main(): Promise<void> {
  const { maintenanceDataDir } = await import('../src/data-dir.mjs');
  const explicitPath = process.argv[2]?.trim();
  const dbPath = explicitPath
    ? path.resolve(explicitPath)
    : path.join(maintenanceDataDir(), 'db', 'messages.db');

  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const result = downgradeDatabaseV98ToV97(db as unknown as SqliteDatabase);
    process.stdout.write(
      `Downgraded ${dbPath} from schema v98 to v97: ${JSON.stringify(result)}\n`,
    );
  } finally {
    db.close();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  void main().catch((err) => {
    process.stderr.write(
      `Failed to downgrade v98 -> v97: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
