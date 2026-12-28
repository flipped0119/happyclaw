import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-upgrade-safety-'));
const store = path.join(tmp, 'db');
const groups = path.join(tmp, 'groups');
const dbPath = path.join(store, 'messages.db');
const migrationBackups = path.join(tmp, 'migration-backups');
fs.mkdirSync(store, { recursive: true });
fs.mkdirSync(groups, { recursive: true });

vi.mock('../src/config.js', () => ({ STORE_DIR: store, GROUPS_DIR: groups }));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');

afterAll(() => {
  delete process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR;
  try {
    db.closeDatabase();
  } catch {
    // A failed migration deliberately closes its connection.
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tableExists(probe: Database.Database, table: string): boolean {
  return Boolean(
    probe
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

describe('database upgrade safety gate', () => {
  test('backs up before destructive migration, preserves audit orphans, and aborts when backup fails', () => {
    db.initDatabase();
    db.closeDatabase();
    expect(fs.existsSync(migrationBackups)).toBe(false);

    const legacy = new Database(dbPath);
    legacy.exec(`
      CREATE TABLE group_members (
        group_folder TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_at TEXT NOT NULL,
        added_by TEXT,
        PRIMARY KEY (group_folder, user_id)
      );
      INSERT INTO group_members VALUES (
        'audit-workspace', 'legacy-member', 'member',
        '2026-07-16T00:00:00.000Z', 'operator'
      );
      INSERT INTO balance_transactions (
        user_id, type, amount_usd, balance_after, description,
        source, operator_type, created_at
      ) VALUES (
        'deleted-user', 'adjustment', 12.5, 12.5, 'retained audit evidence',
        'system_adjustment', 'system', '2026-07-16T00:00:00.000Z'
      );
      UPDATE router_state SET value = '39' WHERE key = 'schema_version';
    `);
    legacy.close();

    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = migrationBackups;
    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    db.closeDatabase();

    const backupNames = fs.readdirSync(migrationBackups);
    expect(backupNames).toHaveLength(1);
    const backup = new Database(path.join(migrationBackups, backupNames[0]), {
      readonly: true,
    });
    expect(
      (
        backup
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('39');
    expect(tableExists(backup, 'group_members')).toBe(true);
    expect(
      (
        backup
          .prepare(
            "SELECT COUNT(*) AS count FROM balance_transactions WHERE user_id = 'deleted-user'",
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    backup.close();

    const migrated = new Database(dbPath);
    expect(tableExists(migrated, 'group_members')).toBe(false);
    expect(
      (
        migrated
          .prepare(
            "SELECT COUNT(*) AS count FROM balance_transactions WHERE user_id = 'deleted-user'",
          )
          .get() as { count: number }
      ).count,
    ).toBe(1);
    migrated.exec(`
      CREATE TABLE group_members (
        group_folder TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_at TEXT NOT NULL,
        added_by TEXT,
        PRIMARY KEY (group_folder, user_id)
      );
      INSERT INTO group_members VALUES (
        'must-survive', 'legacy-member', 'member',
        '2026-07-16T00:00:00.000Z', 'operator'
      );
      UPDATE router_state SET value = '50' WHERE key = 'schema_version';
    `);
    migrated.close();

    const invalidBackupDir = path.join(tmp, 'not-a-directory');
    fs.writeFileSync(invalidBackupDir, 'blocks mkdir');
    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = invalidBackupDir;
    expect(() => db.initDatabase()).toThrow(/pre-migration backup failed/);

    const afterFailure = new Database(dbPath, { readonly: true });
    expect(tableExists(afterFailure, 'group_members')).toBe(true);
    expect(
      (
        afterFailure
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('50');
    afterFailure.close();

    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = migrationBackups;
    const backupsBeforeCurrentOnlyRefusal = fs.readdirSync(migrationBackups);
    expect(() => db.initDatabase({ requireCurrentSchema: true })).toThrow(
      `Database must already be schema v${db.CURRENT_SCHEMA_VERSION}`,
    );
    expect(fs.readdirSync(migrationBackups)).toEqual(
      backupsBeforeCurrentOnlyRefusal,
    );
    const afterCurrentOnlyRefusal = new Database(dbPath, { readonly: true });
    expect(
      (
        afterCurrentOnlyRefusal
          .prepare(
            "SELECT value FROM router_state WHERE key = 'schema_version'",
          )
          .get() as { value: string }
      ).value,
    ).toBe('50');
    afterCurrentOnlyRefusal.close();

    db.initDatabase();
    db.closeDatabase();
    const backupCountAfterRetry = fs.readdirSync(migrationBackups).length;
    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    db.closeDatabase();
    expect(fs.readdirSync(migrationBackups)).toHaveLength(
      backupCountAfterRetry,
    );
  });
});

describe('schema version head', () => {
  test('pins the head version so a bump stays a reviewed decision', () => {
    // Deliberately a literal. The migration tests above compare against
    // CURRENT_SCHEMA_VERSION, which makes each of them tautological on its
    // own: initDatabase stores the very constant they assert on. This is the
    // one assertion that fails when the head moves, forcing whoever bumps it
    // to confirm the matching migration block — and a test covering it —
    // actually landed. Update the literal in the same commit as the migration.
    // v78: session_model_selections, the chat composer's per-conversation
    // model choice. Migration coverage:
    // schema-v78-session-model-selections.test.ts.
    // v79: that choice also pins a model and a reasoning effort
    // (schema-v79-session-model-effort.test.ts).
    // v80: workspace_agent_profiles.process_visibility, how much of a proactive
    // turn's process the Web shows (schema-v80-process-visibility.test.ts).
    // v81: turn_traces, the persisted thinking summary and execution trace of a
    // turn (schema-v81-turn-traces.test.ts).
    // v82: turn_traces.steps_json / steps_dropped, the turn's steps in the
    // order they happened (schema-v82-turn-steps.test.ts).
    // v83: agent_profiles.model, the model an Agent picks within its model
    // configuration (schema-v83-agent-model.test.ts).
    // v84: drop agent_profile_prompt_versions; Agents keep no prompt history
    // (schema-v84-drop-agent-prompt-versions.test.ts). Same step:
    // workspace_memory_recall_fts, the bigram/word index memory recall ranks
    // by (schema-v84-memory-recall-index.test.ts); session_worktrees, the git
    // worktree a Runtime Session runs in (schema-v84-session-worktrees.test.ts);
    // every Agent's host Skill grant written out explicitly, without resetting
    // sessions (schema-v84-agent-host-skills.test.ts); usage_limit_waits,
    // session_history_reinjections, task_failure_notices and
    // usage_event_connections for the runtime (schema-v84-runtime-state.test.ts).
    // v85: scheduled tasks become automations (automations, automation_runs,
    // automation_failure_streaks); scheduled_tasks, task_runs, task_run_logs
    // and task_failure_notices are dropped (automation-migration.test.ts).
    // v86: users.guest_owner_id and guest_workspace_grants, read-only guest
    // accounts (schema-v86-guest-accounts.test.ts).
    // v87: team mode (team_mounts, work_items, work_item_subscriptions,
    // work_item_events, work_decisions, work_item_replies), created by
    // work-item-store.ts (schema-v87-work-items.test.ts).
    // v88: each workspace's main session becomes a legacy_main conversation
    // session; its state moves to the session's address
    // (legacy-main-session-migration.test.ts).
    // v89: multi-task mode, workspace_agent_profiles.work_mode and
    // work_items.origin / origin_agent_id / origin_input_id
    // (schema-v89-multitask-mode.test.ts).
    // v90: workspace_workdirs, the recorded directory of a Host workspace in
    // the workspace root (schema-v90-workspace-workdirs.test.ts).
    // v91: Web Push subscriptions, web_push_subscriptions, created by
    // web-push-store.ts (schema-v91-web-push.test.ts).
    // v92: automations.model_config_id / model / reasoning_effort, the model
    // an automation's run sessions use (schema-v92-automation-model.test.ts).
    // v93: second login factors, user_totp and user_recovery_codes, created
    // by auth-factor-store.ts (schema-v93-auth-factors.test.ts).
    // v94: passkeys, webauthn_credentials, created by auth-factor-store.ts
    // (schema-v94-passkeys.test.ts).
    // v95: Workspace Memory Auto Dream, workspace_memory_dream_state (with
    // optional model_config_id / model) and workspace_memory_dream_runs,
    // created by memory-dream-store.ts (schema-v95-memory-dream.test.ts).
    // v96: registered_groups.icon_emoji, custom workspace sidebar emoji icon
    // persisted across clients (schema-v96-workspace-icon.test.ts).
    // v97: adopt upstream v95 automation full-text notice option, its run
    // snapshot and pending delivery receipt
    // (schema-v95-automation-notice.test.ts).
    // v98 introduced work item versions. v99 consolidates APNs into two tables.
    expect(db.CURRENT_SCHEMA_VERSION).toBe(99);
  });
});

test('v98 migration rolls back on failure and matches fresh v99 with policy leases and token history intact', () => {
  process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = migrationBackups;
  db.initDatabase();
  db.closeDatabase();
  const old = new Database(dbPath);
  const schema = (probe: Database.Database) =>
    probe
      .prepare(
        `SELECT name,sql FROM sqlite_master
    WHERE name GLOB '*apns*' ORDER BY name`,
      )
      .all();
  const fresh = schema(old);
  const now = Date.now(),
    future = now + 86400_000;
  old.exec(`
    DROP TRIGGER trg_apns_push_subscriptions_session_end;
    DROP TABLE apns_devices;
    UPDATE router_state SET value='98' WHERE key='schema_version';
    INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES ('u','u','x','2025','2025');
    INSERT INTO user_sessions(id,user_id,created_at,last_active_at,expires_at)
      VALUES ('live','u','2025','2025','2099-01-01'),('dead','u','2025','2025','2025-01-01');
    CREATE TABLE apns_device_installations(device_id TEXT PRIMARY KEY,max_binding_epoch INTEGER,updated_at_ms INTEGER);
    CREATE TABLE apns_device_policies(device_id TEXT,user_id TEXT,session_id TEXT,privacy_mode TEXT,
      full_preview_lease_until_ms INTEGER,account_hash TEXT,privacy_epoch INTEGER,badge_enabled INTEGER,
      time_sensitive_enabled INTEGER,live_activity_enabled INTEGER,updated_at_ms INTEGER);
    INSERT INTO apns_device_installations VALUES ('a',9,1),('b',0,1),('c',5,1),('d',3,1),('e',8,1);
    INSERT INTO apns_device_policies VALUES
      ('a','u','live','full',${future},'096ef27f70ecc78e',7,0,0,0,1),
      ('b','u','live','full',${now},'hash',2,1,0,0,1),
      ('c','u','live','redacted',${future},'hash',2,1,0,0,1),
      ('d','u','dead','full',${future},'hash',2,1,0,0,1);
    ALTER TABLE apns_push_subscriptions ADD COLUMN binding_id TEXT;
    ALTER TABLE apns_push_subscriptions ADD COLUMN registration_id TEXT;
    ALTER TABLE apns_push_subscriptions ADD COLUMN registered_at_ms INTEGER;
    ALTER TABLE apns_push_subscriptions ADD COLUMN last_success_at_ms INTEGER;
    ALTER TABLE apns_push_subscriptions ADD COLUMN updated_at TEXT;
    INSERT INTO apns_push_subscriptions VALUES
      ('token','u','live','custom','sandbox','ios','a','ua','created','success','error',2,123,'b','r',1,2,'updated');
    CREATE TRIGGER trg_apns_live_activity_session_end AFTER DELETE ON user_sessions BEGIN
      DELETE FROM apns_device_policies WHERE session_id=OLD.id; END;
    CREATE TABLE apns_live_activity_outbox(id);
    CREATE TABLE apns_live_activity_tokens(id);
    CREATE TABLE apns_live_activity_device_state(id);
    CREATE TABLE apns_live_activity_token_watermarks(id);
    CREATE TABLE apns_live_activity_tombstones(id);
    CREATE TRIGGER fail_version BEFORE INSERT ON router_state WHEN NEW.key='schema_version'
      BEGIN SELECT RAISE(ABORT,'migration fault'); END;
  `);
  old.close();
  expect(() => db.initDatabase()).toThrow(/migration fault/);
  db.closeDatabase();
  const retry = new Database(dbPath);
  expect(tableExists(retry, 'apns_devices')).toBe(false);
  expect(tableExists(retry, 'apns_device_policies')).toBe(true);
  expect(
    retry
      .prepare("SELECT value FROM router_state WHERE key='schema_version'")
      .pluck()
      .get(),
  ).toBe('98');
  retry.exec('DROP TRIGGER fail_version');
  retry.close();
  db.initDatabase();
  db.closeDatabase();
  const migrated = new Database(dbPath);
  expect(schema(migrated)).toEqual(fresh);
  const device = (id: string) =>
    migrated.prepare('SELECT * FROM apns_devices WHERE device_id=?').get(id);
  expect(device('a')).toMatchObject({
    account_hash: '096ef27f70ecc78e',
    owner_epoch: 9,
    session_id: 'live',
    hide_preview: 0,
    full_preview_lease_until_ms: future,
    privacy_epoch: 7,
    badge_enabled: 0,
    time_sensitive_enabled: 0,
    live_activity_enabled: 0,
    approval_actions_v3: 0,
    bundle_id: 'custom',
    environment: 'sandbox',
  });
  for (const [id, owner_epoch] of [
    ['b', 1],
    ['c', 5],
    ['d', 3],
    ['e', 8],
  ] as const)
    expect(device(id)).toMatchObject({
      owner_epoch,
      hide_preview: 1,
      full_preview_lease_until_ms: null,
    });
  expect(device('d')).toMatchObject({ session_id: null });
  expect(device('e')).toMatchObject({ session_id: null });
  expect(
    migrated.prepare('SELECT * FROM apns_push_subscriptions').raw().get(),
  ).toEqual([
    'token',
    'u',
    'live',
    'custom',
    'sandbox',
    'ios',
    'a',
    'ua',
    'created',
    'success',
    'error',
    2,
    123,
  ]);
  migrated.exec("DELETE FROM user_sessions WHERE id='live'");
  expect(device('a')).toMatchObject({
    session_id: null,
    owner_epoch: 9,
    hide_preview: 1,
    full_preview_lease_until_ms: null,
  });
  expect(
    migrated.prepare('SELECT * FROM apns_push_subscriptions').get(),
  ).toBeUndefined();
  migrated.close();
});
