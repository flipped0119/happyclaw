import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-att-routes-'));
const dataDir = path.join(root, 'data');
const storeDir = path.join(dataDir, 'db');
const groupsDir = path.join(dataDir, 'groups');
for (const dir of [dataDir, storeDir, groupsDir]) {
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

let currentUserId = 'alice';
let currentUserRole: 'admin' | 'member' = 'admin';

vi.mock('../src/middleware/auth.js', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: currentUserId,
      username: currentUserId,
      role: currentUserRole,
      status: 'active',
      permissions: [],
    });
    await next();
  },
}));

const db = await import('../src/db.js');
const { default: attachmentRoutes } =
  await import('../src/routes/attachments.js');

const app = new Hono();
app.route('/api/attachments', attachmentRoutes);

beforeAll(() => {
  db.initDatabase();
  db.setRegisteredGroup('web:ws-chunk-1', {
    name: 'Chunk Workspace',
    folder: 'ws-chunk-1',
    trigger: '@HappyClaw',
    added_at: new Date().toISOString(),
    created_by: 'alice',
    executionMode: 'container',
  });
  fs.mkdirSync(path.join(groupsDir, 'ws-chunk-1'), { recursive: true });
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('HTTP /api/attachments routes', () => {
  test('single binary upload + ETag/304 + Range/206 + cross-user 404 isolation', async () => {
    currentUserId = 'alice';
    const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

    const up = await app.request('/api/attachments/upload', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain',
        'x-filename': encodeURIComponent('notes.txt'),
      },
      body: content,
    });
    expect(up.status).toBe(200);
    const meta = (await up.json()) as {
      ref: string;
      url: string;
      size: number;
      name: string;
    };
    expect(meta.ref).toMatch(/^[a-f0-9]{16}\.txt$/);
    expect(meta.size).toBe(content.length);
    expect(meta.name).toBe('notes.txt');

    // Full download returns ETag + immutable Cache-Control
    const full = await app.request(meta.url);
    expect(full.status).toBe(200);
    const etag = full.headers.get('etag');
    expect(etag).toBeTruthy();
    expect(full.headers.get('cache-control')).toContain('immutable');
    expect(Buffer.from(await full.arrayBuffer()).equals(content)).toBe(true);

    // Conditional GET -> 304 Not Modified
    const notMod = await app.request(meta.url, {
      headers: { 'if-none-match': etag! },
    });
    expect(notMod.status).toBe(304);

    // Single Range request -> 206 Partial Content
    const partial = await app.request(meta.url, {
      headers: { range: 'bytes=10-19' },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(
      `bytes 10-19/${content.length}`,
    );
    expect(await partial.text()).toBe('abcdefghij');

    // Another user gets 404
    currentUserId = 'bob';
    const forbidden = await app.request(meta.url);
    expect(forbidden.status).toBe(404);
    currentUserId = 'alice';
  });

  test('chunked resumable upload to workspace destination and rejects symlink overwrite', async () => {
    currentUserId = 'alice';
    const uploadId = 'ws_chunk_upload_01';
    const p1 = Buffer.from('first-half-data-');
    const p2 = Buffer.from('second-half-data');
    const full = Buffer.concat([p1, p2]);

    const c1 = await app.request('/api/attachments/chunk', {
      method: 'POST',
      headers: {
        'x-upload-id': uploadId,
        'x-offset': '0',
      },
      body: p1,
    });
    expect(c1.status).toBe(200);
    expect(await c1.json()).toEqual({ size: p1.length });

    // Out-of-order offset -> 409 with server size
    const badOffset = await app.request('/api/attachments/chunk', {
      method: 'POST',
      headers: {
        'x-upload-id': uploadId,
        'x-offset': '0',
      },
      body: p1,
    });
    // offset=0 resets cleanly; re-test mismatch with wrong offset > 0
    expect(badOffset.status).toBe(200);
    const conflict = await app.request('/api/attachments/chunk', {
      method: 'POST',
      headers: {
        'x-upload-id': uploadId,
        'x-offset': '999',
      },
      body: p2,
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ size: p1.length });

    const c2 = await app.request('/api/attachments/chunk', {
      method: 'POST',
      headers: {
        'x-upload-id': uploadId,
        'x-offset': String(p1.length),
      },
      body: p2,
    });
    expect(c2.status).toBe(200);

    const finish = await app.request('/api/attachments/chunk/finish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        uploadId,
        size: full.length,
        filename: 'large.bin',
        workspaceJid: 'web:ws-chunk-1',
        targetPath: 'uploads',
      }),
    });
    expect(finish.status).toBe(200);
    const finishBody = (await finish.json()) as {
      file: { name: string; path: string; size: number };
    };
    expect(finishBody.file).toEqual({
      name: 'large.bin',
      path: 'uploads/large.bin',
      size: full.length,
    });

    const written = fs.readFileSync(
      path.join(groupsDir, 'ws-chunk-1', 'uploads', 'large.bin'),
    );
    expect(written.equals(full)).toBe(true);

    // Symlink target must be rejected with 403
    const outsideFile = path.join(root, 'outside.txt');
    fs.writeFileSync(outsideFile, 'secret');
    fs.symlinkSync(
      outsideFile,
      path.join(groupsDir, 'ws-chunk-1', 'evil-link.bin'),
    );
    await app.request('/api/attachments/chunk', {
      method: 'POST',
      headers: { 'x-upload-id': 'ws_symlink_02', 'x-offset': '0' },
      body: Buffer.from('overwrite'),
    });
    const symlinkRes = await app.request('/api/attachments/chunk/finish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        uploadId: 'ws_symlink_02',
        size: 9,
        filename: 'evil-link.bin',
        workspaceJid: 'web:ws-chunk-1',
      }),
    });
    expect(symlinkRes.status).toBe(403);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('secret');
  });
});

describe('pruneExpiredTurnTraces retention (Issue #1028)', () => {
  test('deletes expired turn_traces while keeping recent traces and all messages intact', () => {
    const chatJid = 'web:ws-chunk-1#agent:session-1';
    const nowMs = Date.parse('2026-12-26T00:00:00.000Z');
    const oldTs = new Date(nowMs - 45 * 24 * 60 * 60 * 1000).toISOString();
    const recentTs = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();

    db.ensureChatExists(chatJid);
    db.storeMessageDirect(
      'msg-old-1',
      chatJid,
      'assistant',
      'HappyClaw',
      'old reply',
      oldTs,
      true,
      { turnId: 'turn-old' },
    );
    db.storeMessageDirect(
      'msg-recent-1',
      chatJid,
      'assistant',
      'HappyClaw',
      'recent reply',
      recentTs,
      true,
      { turnId: 'turn-recent' },
    );
    db.upsertTurnTrace({
      chatJid,
      turnId: 'turn-old',
      thinking: 'old thinking',
      thinkingDurationMs: 1000,
      traceJson: '[]',
      stepsJson: '[]',
      stepsDropped: 0,
      createdAt: oldTs,
    });
    db.upsertTurnTrace({
      chatJid,
      turnId: 'turn-recent',
      thinking: 'recent thinking',
      thinkingDurationMs: 500,
      traceJson: '[]',
      stepsJson: '[]',
      stepsDropped: 0,
      createdAt: recentTs,
    });

    // retentionDays <= 0 disables pruning
    expect(db.pruneExpiredTurnTraces(0, nowMs)).toBe(0);
    expect(db.getTurnTrace(chatJid, 'turn-old')).toBeTruthy();

    // 30-day retention prunes old trace only, keeping recent trace and both messages
    const pruned = db.pruneExpiredTurnTraces(30, nowMs);
    expect(pruned).toBe(1);
    expect(db.getTurnTrace(chatJid, 'turn-old')).toBeUndefined();
    expect(db.getTurnTrace(chatJid, 'turn-recent')).toBeTruthy();

    const msgs = db.getMessagesPage(chatJid, undefined, 10);
    expect(msgs.map((m) => m.id).sort()).toEqual(['msg-old-1', 'msg-recent-1']);
  });
});
