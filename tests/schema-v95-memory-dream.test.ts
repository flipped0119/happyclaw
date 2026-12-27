import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-v95-memory-dream-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
const dataDir = path.join(root, 'data');
const backupDir = path.join(root, 'backups');
const databasePath = path.join(storeDir, 'messages.db');
for (const dir of [storeDir, groupsDir, dataDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: dataDir,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const dreamStore = await import('../src/memory-dream-store.js');

const DREAM_TABLES = [
  'workspace_memory_dream_state',
  'workspace_memory_dream_runs',
];

function tableNames(conn: Database.Database): string[] {
  return (
    conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>
  ).map((row) => row.name);
}

function columnNames(conn: Database.Database, table: string): string[] {
  return (
    conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((row) => row.name);
}

/** Build a current database, then rewind it to the v94 shape on disk. */
beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  try {
    db.initDatabase();
  } finally {
    delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  }
  db.closeDatabase();
  const legacy = new Database(databasePath);
  legacy.exec(`
    DROP TABLE workspace_memory_dream_runs;
    DROP TABLE workspace_memory_dream_state;
  `);
  legacy
    .prepare(
      "UPDATE router_state SET value = '94' WHERE key = 'schema_version'",
    )
    .run();
  legacy.close();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('schema v95 workspace memory auto dream', () => {
  test('backs up a v94 database and creates both dream tables with model columns', () => {
    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = backupDir;
    db.initDatabase();
    expect(db.CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(95);
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    const backupName = fs
      .readdirSync(backupDir)
      .find((name) =>
        name.startsWith(`messages-v94-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      );
    expect(backupName).toBeDefined();
    const backup = new Database(path.join(backupDir, backupName!), {
      readonly: true,
    });
    try {
      for (const table of DREAM_TABLES) {
        expect(tableNames(backup)).not.toContain(table);
      }
    } finally {
      backup.close();
    }
    const conn = new Database(databasePath, { readonly: true });
    try {
      expect(tableNames(conn)).toEqual(expect.arrayContaining(DREAM_TABLES));
      expect(columnNames(conn, 'workspace_memory_dream_state')).toEqual(
        expect.arrayContaining(['model_config_id', 'model']),
      );
    } finally {
      conn.close();
    }
  });

  test('smoothly upgrades a v94 database with pre-existing dream tables and preserves all rows', () => {
    db.closeDatabase();
    const legacy = new Database(databasePath);
    legacy.exec(`
      DROP TABLE workspace_memory_dream_runs;
      DROP TABLE workspace_memory_dream_state;
      CREATE TABLE workspace_memory_dream_state (
        workspace_jid TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'propose')),
        min_hours INTEGER NOT NULL DEFAULT 24,
        min_sessions INTEGER NOT NULL DEFAULT 5,
        last_consolidated_at TEXT,
        last_message_timestamp TEXT,
        last_store_revision INTEGER NOT NULL DEFAULT 0,
        last_status TEXT,
        last_reason TEXT,
        last_run_id TEXT,
        locked_at TEXT,
        lock_owner TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE workspace_memory_dream_runs (
        id TEXT PRIMARY KEY,
        workspace_jid TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        model TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        summary TEXT,
        stats_json TEXT,
        operations_json TEXT,
        undo_records_json TEXT,
        undo_state TEXT NOT NULL DEFAULT 'none',
        undone_at TEXT
      );
    `);
    legacy
      .prepare(
        `INSERT INTO workspace_memory_dream_state (
          workspace_jid, enabled, mode, min_hours, min_sessions,
          last_consolidated_at, last_store_revision, last_status, updated_at
        ) VALUES ('web:existing', 1, 'auto', 12, 3, '2026-12-26T00:00:00.000Z', 7, 'changed', '2026-12-26T00:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO workspace_memory_dream_runs (
          id, workspace_jid, trigger, status, model, started_at, finished_at, summary, undo_state
        ) VALUES ('wmd_legacy_1', 'web:existing', 'scheduled', 'changed', 'test-model', '2026-12-26T00:00:00.000Z', '2026-12-26T00:01:00.000Z', 'preserved', 'available')`,
      )
      .run();
    legacy
      .prepare(
        "UPDATE router_state SET value = '94' WHERE key = 'schema_version'",
      )
      .run();
    legacy.close();

    db.initDatabase();
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );
    const preserved = dreamStore.getMemoryDreamState('web:existing');
    expect(preserved).toMatchObject({
      enabled: true,
      mode: 'auto',
      minHours: 12,
      minSessions: 3,
      modelConfigId: null,
      model: null,
      lastStoreRevision: 7,
      lastStatus: 'changed',
    });
    const runs = dreamStore.listMemoryDreamRuns('web:existing', 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.id).toBe('wmd_legacy_1');
  });

  test('re-running the current schema is a no-op and newer schemas are refused', () => {
    db.closeDatabase();
    const before = fs.readdirSync(backupDir).length;
    db.initDatabase();
    expect(fs.readdirSync(backupDir)).toHaveLength(before);

    db.closeDatabase();
    const conn = new Database(databasePath);
    conn
      .prepare("UPDATE router_state SET value = ? WHERE key = 'schema_version'")
      .run(String(db.CURRENT_SCHEMA_VERSION + 1));
    conn.close();
    expect(() => db.initDatabase()).toThrow('refusing downgrade');
  });
});
