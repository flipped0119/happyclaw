import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), 'schema-v96-workspace-icon-'),
);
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

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    const role = (process.env.HAPPYCLAW_TEST_USER_ROLE ?? 'member') as
      | 'admin'
      | 'member'
      | 'guest';
    c.set('user', {
      id: process.env.HAPPYCLAW_TEST_USER_ID ?? 'owner-1',
      username: process.env.HAPPYCLAW_TEST_USERNAME ?? 'owner1',
      role,
      status: 'active',
      permissions: [],
    });
    return next();
  },
}));

vi.mock('../src/web.js', () => ({
  broadcastNewMessage: () => {},
  invalidateAllowedUserCache: () => {},
}));

const db = await import('../src/db.js');
const groupRoutesModule = await import('../src/routes/groups.js');
const webContext = await import('../src/web-context.js');
const groupRoutes = groupRoutesModule.default;

function columnNames(conn: Database.Database, table: string): string[] {
  return (
    conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  ).map((row) => row.name);
}

const webDepsCache: Record<string, unknown> = {};
const stopGroupSpy = vi.fn();

function asUser(
  userId: string,
  role: 'admin' | 'member' | 'guest' = 'member',
  username = userId,
): void {
  process.env.HAPPYCLAW_TEST_USER_ID = userId;
  process.env.HAPPYCLAW_TEST_USER_ROLE = role;
  process.env.HAPPYCLAW_TEST_USERNAME = username;
}

/** Build a current database, seed a workspace, then rewind it to a v95 shape without `icon_emoji`. */
beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  try {
    db.initDatabase();
  } finally {
    delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  }
  db.setRegisteredGroup('web:legacy-v95', {
    name: 'Legacy V95 Workspace',
    folder: 'legacy-v95',
    added_at: '2026-12-01T00:00:00.000Z',
    executionMode: 'container',
    created_by: 'owner-1',
    is_home: false,
  });
  db.closeDatabase();

  const legacy = new Database(databasePath);
  legacy.exec('ALTER TABLE registered_groups DROP COLUMN icon_emoji');
  legacy
    .prepare(
      "UPDATE router_state SET value = '95' WHERE key = 'schema_version'",
    )
    .run();
  legacy.close();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR;
  delete process.env.HAPPYCLAW_TEST_USER_ID;
  delete process.env.HAPPYCLAW_TEST_USER_ROLE;
  delete process.env.HAPPYCLAW_TEST_USERNAME;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('schema v96 workspace icon_emoji migration and API', () => {
  test('backs up a v95 database, adds registered_groups.icon_emoji idempotently, and preserves rows', () => {
    process.env.HAPPYCLAW_MIGRATION_BACKUP_DIR = backupDir;
    db.initDatabase();

    expect(db.CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(96);
    expect(db.getRouterState('schema_version')).toBe(
      String(db.CURRENT_SCHEMA_VERSION),
    );

    const backupName = fs
      .readdirSync(backupDir)
      .find((name) =>
        name.startsWith(`messages-v95-to-v${db.CURRENT_SCHEMA_VERSION}-`),
      );
    expect(backupName).toBeDefined();

    const backup = new Database(path.join(backupDir, backupName!), {
      readonly: true,
    });
    try {
      expect(columnNames(backup, 'registered_groups')).not.toContain(
        'icon_emoji',
      );
    } finally {
      backup.close();
    }

    const conn = new Database(databasePath, { readonly: true });
    try {
      expect(columnNames(conn, 'registered_groups')).toContain('icon_emoji');
    } finally {
      conn.close();
    }

    // Existing row survives migration with icon_emoji = null.
    const legacyRow = db.getRegisteredGroup('web:legacy-v95');
    expect(legacyRow).toBeDefined();
    expect(legacyRow?.name).toBe('Legacy V95 Workspace');
    expect(legacyRow?.icon_emoji).toBeNull();

    // Idempotent re-init preserves stored icon_emoji values.
    db.setRegisteredGroup('web:legacy-v95', {
      ...legacyRow!,
      icon_emoji: '🧪',
    });
    db.closeDatabase();
    db.initDatabase();
    expect(db.getRegisteredGroup('web:legacy-v95')?.icon_emoji).toBe('🧪');
  });

  test('setRegisteredGroup reads/writes icon_emoji and preserves existing value when omitted', () => {
    const jid = 'web:db-roundtrip';
    db.setRegisteredGroup(jid, {
      name: 'Roundtrip',
      folder: 'db-roundtrip',
      added_at: '2026-12-27T00:00:00.000Z',
      executionMode: 'container',
      created_by: 'owner-1',
      is_home: false,
      icon_emoji: '🚀',
    });

    expect(db.getRegisteredGroup(jid)?.icon_emoji).toBe('🚀');
    expect(db.getAllRegisteredGroups()[jid]?.icon_emoji).toBe('🚀');

    // Updating without icon_emoji (undefined) must preserve existing value.
    db.setRegisteredGroup(jid, {
      name: 'Roundtrip Renamed',
      folder: 'db-roundtrip',
      added_at: '2026-12-27T00:00:00.000Z',
      executionMode: 'container',
      created_by: 'owner-1',
      is_home: false,
    });
    expect(db.getRegisteredGroup(jid)?.name).toBe('Roundtrip Renamed');
    expect(db.getRegisteredGroup(jid)?.icon_emoji).toBe('🚀');

    // Explicitly passing null clears icon_emoji.
    db.setRegisteredGroup(jid, {
      name: 'Roundtrip Renamed',
      folder: 'db-roundtrip',
      added_at: '2026-12-27T00:00:00.000Z',
      executionMode: 'container',
      created_by: 'owner-1',
      is_home: false,
      icon_emoji: null,
    });
    expect(db.getRegisteredGroup(jid)?.icon_emoji).toBeNull();
  });

  test('PATCH /api/groups/:jid sets, clears, validates, enforces owner ACL, and GET /api/groups exposes icon_emoji to owner and granted guest', async () => {
    const now = '2026-12-27T10:00:00.000Z';
    db.createUser({
      id: 'owner-1',
      username: 'owner1',
      password_hash: 'hash',
      display_name: 'Owner One',
      role: 'admin',
      status: 'active',
      created_at: now,
      updated_at: now,
      permissions: [],
    });
    db.createUser({
      id: 'other-user',
      username: 'other',
      password_hash: 'hash',
      display_name: 'Other User',
      role: 'member',
      status: 'active',
      created_at: now,
      updated_at: now,
      permissions: [],
    });
    db.createUser({
      id: 'guest-1',
      username: 'guest1',
      password_hash: 'hash',
      display_name: 'Guest One',
      role: 'guest',
      status: 'active',
      created_at: now,
      updated_at: now,
      permissions: [],
      guest_owner_id: 'owner-1',
    });

    const wsJid = 'web:icon-api-ws';
    const homeJid = 'web:icon-api-home';
    db.setRegisteredGroup(wsJid, {
      name: 'API Workspace',
      folder: 'icon-api-ws',
      added_at: now,
      executionMode: 'container',
      created_by: 'owner-1',
      is_home: false,
    });
    db.setRegisteredGroup(homeJid, {
      name: 'Owner Home',
      folder: 'icon-api-home',
      added_at: now,
      executionMode: 'host',
      created_by: 'owner-1',
      is_home: true,
    });
    db.replaceGuestWorkspaceGrants('guest-1', 'owner-1', [wsJid]);

    webDepsCache[wsJid] = db.getRegisteredGroup(wsJid)!;
    webDepsCache[homeJid] = db.getRegisteredGroup(homeJid)!;
    stopGroupSpy.mockClear();
    webContext.setWebDeps({
      getRegisteredGroups: () => webDepsCache,
      queue: {
        stopGroup: stopGroupSpy,
        retireRunnerAfterQuery: vi.fn(),
      },
    } as unknown as Parameters<typeof webContext.setWebDeps>[0]);

    // 1. Owner sets icon_emoji (trimmed), does not restart Runner.
    asUser('owner-1', 'admin', 'owner1');
    const setRes = await groupRoutes.request(`/${encodeURIComponent(wsJid)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ icon_emoji: '  🦊  ' }),
    });
    expect(setRes.status).toBe(200);
    const setJson = (await setRes.json()) as {
      success: boolean;
      icon_emoji: string | null;
    };
    expect(setJson.success).toBe(true);
    expect(setJson.icon_emoji).toBe('🦊');
    expect(db.getRegisteredGroup(wsJid)?.icon_emoji).toBe('🦊');
    expect(
      (webDepsCache[wsJid] as { icon_emoji?: string | null }).icon_emoji,
    ).toBe('🦊');
    expect(stopGroupSpy).not.toHaveBeenCalled();

    // 2. Owner can also set icon_emoji on their own Home workspace.
    const homeSetRes = await groupRoutes.request(
      `/${encodeURIComponent(homeJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: '🏠' }),
      },
    );
    expect(homeSetRes.status).toBe(200);
    expect(db.getRegisteredGroup(homeJid)?.icon_emoji).toBe('🏠');

    // 3. GET /api/groups returns icon_emoji for owner and granted guest.
    const ownerListRes = await groupRoutes.request('/');
    expect(ownerListRes.status).toBe(200);
    const ownerList = (await ownerListRes.json()) as {
      groups: Record<string, { icon_emoji: string | null }>;
    };
    expect(ownerList.groups[wsJid]?.icon_emoji).toBe('🦊');
    expect(ownerList.groups[homeJid]?.icon_emoji).toBe('🏠');

    asUser('guest-1', 'guest', 'guest1');
    const guestListRes = await groupRoutes.request('/');
    expect(guestListRes.status).toBe(200);
    const guestList = (await guestListRes.json()) as {
      groups: Record<string, { icon_emoji: string | null }>;
    };
    expect(guestList.groups[wsJid]?.icon_emoji).toBe('🦊');

    // 4. Guest and non-owner cannot mutate icon_emoji.
    const guestPatchRes = await groupRoutes.request(
      `/${encodeURIComponent(wsJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: '💀' }),
      },
    );
    expect(guestPatchRes.status).toBe(404);
    expect(db.getRegisteredGroup(wsJid)?.icon_emoji).toBe('🦊');

    asUser('other-user', 'member', 'other');
    const otherPatchRes = await groupRoutes.request(
      `/${encodeURIComponent(wsJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: '💀' }),
      },
    );
    expect(otherPatchRes.status).toBe(404);
    expect(db.getRegisteredGroup(wsJid)?.icon_emoji).toBe('🦊');

    // 5. Over-length icon_emoji (>16 chars) is rejected with 400.
    asUser('owner-1', 'admin', 'owner1');
    const tooLongRes = await groupRoutes.request(
      `/${encodeURIComponent(wsJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: 'a'.repeat(17) }),
      },
    );
    expect(tooLongRes.status).toBe(400);
    expect(db.getRegisteredGroup(wsJid)?.icon_emoji).toBe('🦊');

    // 6. Empty string clears icon_emoji to null.
    const clearEmptyRes = await groupRoutes.request(
      `/${encodeURIComponent(wsJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: '   ' }),
      },
    );
    expect(clearEmptyRes.status).toBe(200);
    expect(
      ((await clearEmptyRes.json()) as { icon_emoji: string | null })
        .icon_emoji,
    ).toBeNull();
    expect(db.getRegisteredGroup(wsJid)?.icon_emoji).toBeNull();

    // 7. Explicit null clears icon_emoji to null.
    const clearNullRes = await groupRoutes.request(
      `/${encodeURIComponent(homeJid)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ icon_emoji: null }),
      },
    );
    expect(clearNullRes.status).toBe(200);
    expect(db.getRegisteredGroup(homeJid)?.icon_emoji).toBeNull();
  });

  test('refuses downgrade when schema_version is newer than CURRENT_SCHEMA_VERSION', () => {
    db.closeDatabase();
    const future = new Database(databasePath);
    future
      .prepare("UPDATE router_state SET value = ? WHERE key = 'schema_version'")
      .run(String(db.CURRENT_SCHEMA_VERSION + 1));
    future.close();

    expect(() => db.initDatabase()).toThrow(/refusing downgrade/i);
  });
});
