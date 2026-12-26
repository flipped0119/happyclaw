import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'happyclaw-preview-cache-'),
);
const groupsDir = path.join(tmpDir, 'groups');
const workspaceDir = path.join(groupsDir, 'preview-workspace');

const dbMocks = vi.hoisted(() => ({ getRegisteredGroup: vi.fn() }));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmpDir,
    GROUPS_DIR: groupsDir,
    STORE_DIR: path.join(tmpDir, 'db'),
  };
});

vi.mock('../src/logger.js', () => ({
  logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

vi.mock('../src/middleware/auth.ts', () => ({
  authMiddleware: async (c: any, next: any) => {
    c.set('user', {
      id: 'member-user',
      username: 'member-user',
      role: 'member',
      status: 'active',
      permissions: [],
    });
    return next();
  },
}));

vi.mock('../src/db.js', () => ({
  getRegisteredGroup: dbMocks.getRegisteredGroup,
}));

vi.mock('../src/web-context.js', () => ({
  canAccessGroup: () => true,
  isHostExecutionGroup: () => false,
  hasHostExecutionPermission: () => true,
}));

const routes = (await import('../src/routes/files.js')).default;

const encoded = Buffer.from('pic.png').toString('base64url');
const URL = `http://localhost/web%3Apreview/files/preview/${encoded}`;

beforeEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'pic.png'), Buffer.alloc(2048, 1));
  dbMocks.getRegisteredGroup.mockReset();
  dbMocks.getRegisteredGroup.mockImplementation((jid: string) =>
    jid === 'web:preview'
      ? {
          jid,
          name: 'Preview workspace',
          folder: 'preview-workspace',
          added_at: '2026-10-28T00:00:00.000Z',
          executionMode: 'container',
          created_by: 'member-user',
          is_home: false,
        }
      : undefined,
  );
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('GET /:jid/files/preview/:path caching', () => {
  test('returns cache validators and serves 304 for a matching ETag', async () => {
    const first = await routes.request(URL);
    expect(first.status).toBe(200);
    // Revalidate on every open: a file the Agent just overwrote must show up
    // at once, not after a freshness window.
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    const etag = first.headers.get('ETag');
    expect(etag).toMatch(/^W\/"/);
    expect(first.headers.get('Last-Modified')).toBeTruthy();
    expect((await first.arrayBuffer()).byteLength).toBe(2048);

    const again = await routes.request(URL, {
      headers: { 'If-None-Match': etag! },
    });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('ETag')).toBe(etag);
  });

  test.skipIf(process.platform !== 'linux')(
    'HEAD does not leave the file open',
    async () => {
      // Larger than the stream buffers, so the stream cannot just run dry.
      fs.writeFileSync(
        path.join(workspaceDir, 'pic.png'),
        Buffer.alloc(4 * 1024 * 1024, 1),
      );
      const res = await routes.request(URL, { method: 'HEAD' });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('');
      const openUnderWorkspace = () =>
        fs.readdirSync('/proc/self/fd').filter((fd) => {
          try {
            return fs
              .readlinkSync(`/proc/self/fd/${fd}`)
              .startsWith(workspaceDir);
          } catch {
            return false;
          }
        });
      // The stream opens the file asynchronously: let it settle first.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(openUnderWorkspace()).toEqual([]);
    },
  );

  test('HEAD still answers when middleware outside the module sets headers afterwards', async () => {
    // As in web.ts: cors wraps the file routes and sets headers after them.
    const { Hono } = await import('hono');
    const { cors } = await import('hono/cors');
    const app = new Hono();
    app.use('/api/*', cors({ origin: 'http://localhost', credentials: true }));
    app.route('/api/groups', routes);
    const route = URL.replace(
      'http://localhost/',
      'http://localhost/api/groups/',
    );
    const res = await app.request(route, {
      method: 'HEAD',
      headers: { Origin: 'http://localhost' },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    expect(res.headers.get('ETag')).toBeTruthy();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(
      'http://localhost',
    );
  });

  test('a changed file gets a new ETag and a full response', async () => {
    const etag = (await routes.request(URL)).headers.get('ETag')!;
    const file = path.join(workspaceDir, 'pic.png');
    fs.writeFileSync(file, Buffer.alloc(4096, 2));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));

    const res = await routes.request(URL, {
      headers: { 'If-None-Match': etag },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).not.toBe(etag);
    expect((await res.arrayBuffer()).byteLength).toBe(4096);
  });

  test('uses RFC 5987 filename*=UTF-8 for non-inline attachment downloads with Unicode and special chars', async () => {
    const fileName = "需求表(终版)'*.xlsx";
    fs.writeFileSync(
      path.join(workspaceDir, fileName),
      Buffer.from('PK\x03\x04'),
    );
    const xlsxUrl = `http://localhost/web%3Apreview/files/preview/${Buffer.from(fileName).toString('base64url')}`;
    const res = await routes.request(xlsxUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    const disposition = res.headers.get('Content-Disposition') ?? '';
    expect(disposition).toContain('attachment; filename="___(__)\'*.xlsx"');
    expect(disposition).toContain(
      "filename*=UTF-8''%E9%9C%80%E6%B1%82%E8%A1%A8%28%E7%BB%88%E7%89%88%29%27%2A.xlsx",
    );
  });

  test('preview supports comma-separated If-None-Match lists and wildcard *', async () => {
    const etag = (await routes.request(URL)).headers.get('ETag')!;

    const listHit = await routes.request(URL, {
      headers: { 'If-None-Match': `W/"0-0-0", ${etag}, "other"` },
    });
    expect(listHit.status).toBe(304);
    expect(await listHit.text()).toBe('');

    const starHit = await routes.request(URL, {
      headers: { 'If-None-Match': '*' },
    });
    expect(starHit.status).toBe(304);
  });

  test('preview for streamable media keeps 206 Range working even when If-None-Match matches', async () => {
    const mediaPayload = Buffer.from('0123456789abcdef'.repeat(64));
    fs.writeFileSync(path.join(workspaceDir, 'clip.mp4'), mediaPayload);
    const mediaUrl = `http://localhost/web%3Apreview/files/preview/${Buffer.from('clip.mp4').toString('base64url')}`;

    const full = await routes.request(mediaUrl);
    expect(full.status).toBe(200);
    const etag = full.headers.get('ETag')!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+-[0-9a-f]+"$/);

    const partial = await routes.request(mediaUrl, {
      headers: {
        Range: 'bytes=0-15',
        'If-None-Match': etag,
      },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('Content-Range')).toBe(
      `bytes 0-15/${mediaPayload.byteLength}`,
    );
    expect(await partial.text()).toBe('0123456789abcdef');

    // Mismatched If-Range falls back to 200 full response.
    const mismatchIfRange = await routes.request(mediaUrl, {
      headers: {
        Range: 'bytes=0-15',
        'If-Range': 'W/"stale-etag"',
      },
    });
    expect(mismatchIfRange.status).toBe(200);
    expect((await mismatchIfRange.arrayBuffer()).byteLength).toBe(
      mediaPayload.byteLength,
    );
  });
});

describe('GET /:jid/files/download/:path caching and Range', () => {
  const downloadUrl = `http://localhost/web%3Apreview/files/download/${encoded}`;

  test('emits ETag, Cache-Control, Last-Modified and returns 304 for matching If-None-Match', async () => {
    const first = await routes.request(downloadUrl);
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(first.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(first.headers.get('Content-Security-Policy')).toContain('sandbox');
    const etag = first.headers.get('ETag');
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+-[0-9a-f]+"$/);
    expect(first.headers.get('Last-Modified')).toBeTruthy();
    expect((await first.arrayBuffer()).byteLength).toBe(2048);

    const notModified = await routes.request(downloadUrl, {
      headers: { 'If-None-Match': etag! },
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe('');
    expect(notModified.headers.get('ETag')).toBe(etag);
    expect(notModified.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(notModified.headers.get('X-Content-Type-Options')).toBe('nosniff');

    // Comma-separated list and wildcard also match.
    const listHit = await routes.request(downloadUrl, {
      headers: { 'If-None-Match': `"nope", ${etag}` },
    });
    expect(listHit.status).toBe(304);

    const wildcardHit = await routes.request(downloadUrl, {
      headers: { 'If-None-Match': '*' },
    });
    expect(wildcardHit.status).toBe(304);
  });

  test('returns 200 with a new ETag when the file changes or is replaced by rename', async () => {
    const file = path.join(workspaceDir, 'pic.png');
    const etag1 = (await routes.request(downloadUrl)).headers.get('ETag')!;

    // Modify size & mtime.
    fs.writeFileSync(file, Buffer.alloc(3072, 3));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const changed = await routes.request(downloadUrl, {
      headers: { 'If-None-Match': etag1 },
    });
    expect(changed.status).toBe(200);
    const etag2 = changed.headers.get('ETag')!;
    expect(etag2).not.toBe(etag1);
    expect((await changed.arrayBuffer()).byteLength).toBe(3072);

    // Atomic replacement via rename with identical size and mtime still changes inode -> new ETag.
    const statsBefore = fs.statSync(file);
    const tmpReplacement = path.join(workspaceDir, 'pic.png.replacement');
    fs.writeFileSync(tmpReplacement, Buffer.alloc(3072, 4));
    fs.utimesSync(tmpReplacement, statsBefore.atime, statsBefore.mtime);
    fs.renameSync(tmpReplacement, file);
    const statsAfter = fs.statSync(file);
    if (statsAfter.ino !== statsBefore.ino) {
      const replaced = await routes.request(downloadUrl, {
        headers: { 'If-None-Match': etag2 },
      });
      expect(replaced.status).toBe(200);
      expect(replaced.headers.get('ETag')).not.toBe(etag2);
    }
  });

  test('preserves 206 Range downloads and respects If-Range precondition', async () => {
    const file = path.join(workspaceDir, 'pic.png');
    const payload = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ012345');
    fs.writeFileSync(file, payload);

    const head = await routes.request(downloadUrl);
    const etag = head.headers.get('ETag')!;

    // Range + matching If-None-Match must still return 206, never 304.
    const partial = await routes.request(downloadUrl, {
      headers: {
        Range: 'bytes=4-9',
        'If-None-Match': etag,
      },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('ETag')).toBe(etag);
    expect(partial.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(partial.headers.get('Content-Range')).toBe(
      `bytes 4-9/${payload.byteLength}`,
    );
    expect(await partial.text()).toBe('EFGHIJ');

    // Range + matching If-Range returns 206.
    const matchedIfRange = await routes.request(downloadUrl, {
      headers: {
        Range: 'bytes=0-3',
        'If-Range': etag,
      },
    });
    expect(matchedIfRange.status).toBe(206);
    expect(await matchedIfRange.text()).toBe('ABCD');

    // Range + mismatched If-Range falls back to 200 full file.
    const mismatchedIfRange = await routes.request(downloadUrl, {
      headers: {
        Range: 'bytes=0-3',
        'If-Range': 'W/"dead-beef-0"',
      },
    });
    expect(mismatchedIfRange.status).toBe(200);
    expect(await mismatchedIfRange.text()).toBe(payload.toString());
  });
});
