/**
 * Tests for WebSocket lossless-resume `stream_snapshot` deduplication,
 * `?activeChatJid=` scoping, and on-demand `request_stream_snapshot` /
 * `set_active_chat` handling.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'ws-resume-snapshot-dedup-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-ws-snap-dedup-'));

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: path.join(tmp, 'db'),
    GROUPS_DIR: path.join(tmp, 'groups'),
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const {
  isLosslessWsResume,
  matchesActiveChatSnapshot,
  normalizeWsChatJidParam,
  parseWsConnectOptions,
  parseWsResumeRequest,
  shouldPushConnectStreamSnapshots,
} = await import('../src/ws-resume-buffer.js');
const web = await import('../src/web.js');
const db = await import('../src/db.js');
const auth = await import('../src/auth.js');
const { wsClients } = await import('../src/web-context.js');
const { SESSION_COOKIE_NAME_PLAIN } = await import('../src/config.js');

describe('pure WS connect & snapshot helpers', () => {
  test('normalizeWsChatJidParam trims valid strings and rejects empty/oversized/non-string', () => {
    expect(normalizeWsChatJidParam('web:ws1#agent:s1')).toBe(
      'web:ws1#agent:s1',
    );
    expect(normalizeWsChatJidParam('  web:ws1#agent:s1  ')).toBe(
      'web:ws1#agent:s1',
    );
    expect(normalizeWsChatJidParam('')).toBeNull();
    expect(normalizeWsChatJidParam('   ')).toBeNull();
    expect(normalizeWsChatJidParam(null)).toBeNull();
    expect(normalizeWsChatJidParam(undefined)).toBeNull();
    expect(normalizeWsChatJidParam(42)).toBeNull();
    expect(normalizeWsChatJidParam('a'.repeat(513))).toBeNull();
    expect(normalizeWsChatJidParam('a'.repeat(512))).toBe('a'.repeat(512));
  });

  test('parseWsConnectOptions parses afterSeq, streamId, and activeChatJid cleanly', () => {
    expect(parseWsConnectOptions({ url: '/ws' })).toEqual({
      resume: { afterSeq: null, streamId: null },
      activeChatJid: null,
    });

    expect(
      parseWsConnectOptions({
        url: '/ws?afterSeq=42&streamId=stream-abc&activeChatJid=web%3Aws1%23agent%3As1',
        headers: { host: 'localhost:3000' },
      }),
    ).toEqual({
      resume: { afterSeq: 42, streamId: 'stream-abc' },
      activeChatJid: 'web:ws1#agent:s1',
    });

    // Whitespace-only activeChatJid & invalid afterSeq normalize to null
    expect(
      parseWsConnectOptions({
        url: '/ws?afterSeq=-5&streamId=&activeChatJid=%20%20',
      }),
    ).toEqual({
      resume: { afterSeq: null, streamId: null },
      activeChatJid: null,
    });

    // Zero is a valid non-negative integer cursor
    expect(parseWsResumeRequest({ url: '/ws?afterSeq=0&streamId=s1' })).toEqual(
      { afterSeq: 0, streamId: 's1' },
    );

    // Malformed host falls back gracefully without throwing
    expect(
      parseWsConnectOptions({
        url: '/ws?afterSeq=1',
        headers: { host: 'bad host name:999999' },
      }),
    ).toEqual({
      resume: { afterSeq: null, streamId: null },
      activeChatJid: null,
    });
  });

  test('isLosslessWsResume and shouldPushConnectStreamSnapshots cover fresh, lossless, and gap cases', () => {
    // Fresh connection (no afterSeq): not lossless -> push snapshots
    expect(
      isLosslessWsResume({ afterSeq: null, streamId: null }, { gap: false }),
    ).toBe(false);
    expect(
      shouldPushConnectStreamSnapshots(
        { afterSeq: null, streamId: null },
        { gap: false },
      ),
    ).toBe(true);

    // Lossless resume (afterSeq present, gap === false): skip snapshots
    expect(
      isLosslessWsResume({ afterSeq: 0, streamId: 's1' }, { gap: false }),
    ).toBe(true);
    expect(
      shouldPushConnectStreamSnapshots(
        { afterSeq: 10, streamId: 's1' },
        { gap: false },
      ),
    ).toBe(false);

    // Gap resync (afterSeq present, gap === true): push snapshots
    expect(
      isLosslessWsResume({ afterSeq: 10, streamId: 'old' }, { gap: true }),
    ).toBe(false);
    expect(
      shouldPushConnectStreamSnapshots(
        { afterSeq: 10, streamId: 'old' },
        { gap: true },
      ),
    ).toBe(true);
  });

  test('matchesActiveChatSnapshot handles unscoped, exact session, and base workspace JIDs', () => {
    // Unscoped matches everything
    expect(matchesActiveChatSnapshot('web:ws1#agent:s1', null)).toBe(true);
    expect(matchesActiveChatSnapshot('web:ws2', null)).toBe(true);

    // Session JID matches only that exact session
    expect(
      matchesActiveChatSnapshot('web:ws1#agent:s1', 'web:ws1#agent:s1'),
    ).toBe(true);
    expect(
      matchesActiveChatSnapshot('web:ws1#agent:s2', 'web:ws1#agent:s1'),
    ).toBe(false);
    expect(matchesActiveChatSnapshot('web:ws1', 'web:ws1#agent:s1')).toBe(
      false,
    );

    // Base workspace JID matches the workspace itself and its sessions, without prefix collision
    expect(matchesActiveChatSnapshot('web:ws1', 'web:ws1')).toBe(true);
    expect(matchesActiveChatSnapshot('web:ws1#agent:s1', 'web:ws1')).toBe(true);
    expect(matchesActiveChatSnapshot('web:ws10#agent:s1', 'web:ws1')).toBe(
      false,
    );
    expect(matchesActiveChatSnapshot('web:ws2#agent:s1', 'web:ws1')).toBe(
      false,
    );
  });
});

describe('WS lossless resume snapshot dedup & on-demand subscription (end-to-end)', () => {
  const OWNER = 'snap-owner';
  const OTHER = 'snap-other';
  const GUEST = 'snap-guest';
  const DEMOTED = 'snap-demoted';

  const WS_A = 'web:ws-a';
  const WS_A2 = 'web:ws-a2';
  const WS_B = 'web:ws-b';
  const WS_HOST = 'web:ws-host';
  const WS_DEMOTED_HOST = 'web:ws-demoted-host';

  const SESS_A1 = `${WS_A}#agent:s1`;
  const SESS_A2 = `${WS_A}#agent:s2`;
  const SESS_A2_WS = `${WS_A2}#agent:s1`;
  const SESS_B1 = `${WS_B}#agent:s1`;
  const SESS_HOST = `${WS_HOST}#agent:s1`;
  const SESS_DEMOTED = `${WS_DEMOTED_HOST}#agent:s1`;

  let server: http.Server;
  let wss: ReturnType<typeof web.attachWebSocketForTest>;
  let port = 0;
  let ownerCookie = '';
  let otherCookie = '';
  let guestCookie = '';
  let demotedCookie = '';

  const activeGroupsForQueue: Array<{
    jid: string;
    queryInFlight: boolean;
    queryId: string;
    queryStartedAt: number;
    pendingMessages: boolean;
  }> = [];

  function mintCookie(userId: string): string {
    const token = auth.generateSessionToken();
    const now = new Date().toISOString();
    db.createUserSession({
      id: token,
      user_id: userId,
      ip_address: null,
      user_agent: null,
      created_at: now,
      expires_at: auth.sessionExpiresAt(),
      last_active_at: now,
    });
    return `${SESSION_COOKIE_NAME_PLAIN}=${auth.signSessionToken(token)}`;
  }

  function registerWorkspace(
    jid: string,
    folder: string,
    ownerId: string,
    executionMode: 'container' | 'host' = 'container',
  ): void {
    db.setRegisteredGroup(jid, {
      name: folder,
      folder,
      trigger: '@bot',
      added_at: new Date().toISOString(),
      created_by: ownerId,
      executionMode,
    });
  }

  function startStreamingSession(
    workspaceJid: string,
    agentId: string,
    runId: string,
    text: string,
  ): void {
    const runtimeJid = `${workspaceJid}#agent:${agentId}`;
    const startedAt = Date.now();
    activeGroupsForQueue.push({
      jid: runtimeJid,
      queryInFlight: true,
      queryId: runId,
      queryStartedAt: startedAt,
      pendingMessages: false,
    });
    web.broadcastRunStarted(runtimeJid, runId, startedAt);
    web.broadcastStreamEvent(
      workspaceJid,
      {
        eventType: 'text_delta',
        turnId: `turn-${runId}`,
        queryRunId: runId,
        text,
      } as any,
      agentId,
    );
  }

  /**
   * Open a WS connection and wait until the server has sent all connect-time
   * frames (verified deterministically by sending a `ping` and awaiting `pong`).
   */
  function connectAndSettle(
    cookie: string,
    query = '',
  ): Promise<{ ws: WebSocket; frames: any[] }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
        headers: { cookie },
      });
      const frames: any[] = [];
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`timed out waiting for connect settle (${query})`));
      }, 3000);
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'ping' }));
      });
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'pong') {
          clearTimeout(timer);
          resolve({ ws, frames });
          return;
        }
        frames.push(parsed);
      });
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        reject(new Error(`upgrade rejected ${res.statusCode}`));
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /** Send a message on an open socket, then ping/pong to drain all server responses. */
  function sendAndFlush(
    ws: WebSocket,
    payload: Record<string, unknown>,
  ): Promise<any[]> {
    return new Promise((resolve, reject) => {
      const received: any[] = [];
      const timer = setTimeout(() => {
        ws.off('message', onMsg);
        reject(new Error('timed out waiting for pong after send'));
      }, 3000);
      const onMsg = (data: WebSocket.RawData) => {
        const parsed = JSON.parse(data.toString());
        if (parsed.type === 'pong') {
          clearTimeout(timer);
          ws.off('message', onMsg);
          resolve(received);
          return;
        }
        received.push(parsed);
      };
      ws.on('message', onMsg);
      ws.send(JSON.stringify(payload));
      ws.send(JSON.stringify({ type: 'ping' }));
    });
  }

  beforeAll(async () => {
    fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
    process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
    db.initDatabase();

    const now = new Date().toISOString();
    db.createUser({
      id: OWNER,
      username: 'snap_owner',
      password_hash: 'x',
      display_name: 'Owner',
      role: 'admin',
      status: 'active',
      created_at: now,
      updated_at: now,
    });
    db.createUser({
      id: OTHER,
      username: 'snap_other',
      password_hash: 'x',
      display_name: 'Other',
      role: 'member',
      status: 'active',
      created_at: now,
      updated_at: now,
    });
    db.createUser({
      id: GUEST,
      username: 'snap_guest',
      password_hash: 'x',
      display_name: 'Guest',
      role: 'guest',
      status: 'active',
      guest_owner_id: OWNER,
      created_at: now,
      updated_at: now,
    });
    db.createUser({
      id: DEMOTED,
      username: 'snap_demoted',
      password_hash: 'x',
      display_name: 'Demoted',
      role: 'member',
      status: 'active',
      created_at: now,
      updated_at: now,
    });

    registerWorkspace(WS_A, 'ws-a', OWNER);
    registerWorkspace(WS_A2, 'ws-a2', OWNER);
    registerWorkspace(WS_B, 'ws-b', OWNER);
    registerWorkspace(WS_HOST, 'ws-host', OWNER, 'host');
    registerWorkspace(WS_DEMOTED_HOST, 'ws-demoted-host', DEMOTED, 'host');

    db.replaceGuestWorkspaceGrants(GUEST, OWNER, [WS_HOST]);

    ownerCookie = mintCookie(OWNER);
    otherCookie = mintCookie(OTHER);
    guestCookie = mintCookie(GUEST);
    demotedCookie = mintCookie(DEMOTED);

    // Wire minimal WebDeps so active_run_snapshot is emitted on connect.
    web.createAppForTest({
      queue: {
        getStatus: () => ({ groups: activeGroupsForQueue }),
      },
      getRegisteredGroups: () => db.getAllRegisteredGroups(),
    } as any);

    startStreamingSession(WS_A, 's1', 'run-a1', 'hello from a1');
    startStreamingSession(WS_A, 's2', 'run-a2', 'hello from a2');
    startStreamingSession(WS_A2, 's1', 'run-a2ws', 'hello from a2ws');
    startStreamingSession(WS_B, 's1', 'run-b1', 'hello from b1');
    startStreamingSession(WS_HOST, 's1', 'run-host', 'hello from host');
    startStreamingSession(
      WS_DEMOTED_HOST,
      's1',
      'run-demoted',
      'secret host text',
    );

    server = http.createServer();
    wss = web.attachWebSocketForTest(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.closeDatabase();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('fresh connect without activeChatJid pushes active_run_snapshot and all accessible stream_snapshots', async () => {
    const { ws, frames } = await connectAndSettle(ownerCookie);
    ws.close();

    expect(frames.some((f) => f.type === 'active_run_snapshot')).toBe(true);
    const ack = frames.find((f) => f.type === 'ws_resume_ack');
    expect(ack).toMatchObject({ gap: false, replayed: 0 });

    const snapJids = frames
      .filter((f) => f.type === 'stream_snapshot')
      .map((f) => f.chatJid)
      .sort();
    expect(snapJids).toEqual(
      [SESS_A1, SESS_A2, SESS_A2_WS, SESS_B1, SESS_HOST].sort(),
    );
  });

  test('lossless resume replays missed frames and skips stream_snapshot fan-out while keeping active_run_snapshot', async () => {
    const first = await connectAndSettle(ownerCookie);
    first.ws.close();
    const firstAck = first.frames.find((f) => f.type === 'ws_resume_ack');
    expect(firstAck).toBeDefined();

    // Emit live deltas while client is disconnected
    web.broadcastStreamEvent(
      WS_A,
      {
        eventType: 'text_delta',
        turnId: 'turn-run-a1',
        queryRunId: 'run-a1',
        text: ' + delta',
      } as any,
      's1',
    );

    const resumed = await connectAndSettle(
      ownerCookie,
      `?afterSeq=${firstAck.latestSeq}&streamId=${encodeURIComponent(firstAck.streamId)}`,
    );
    resumed.ws.close();

    // active_run_snapshot is still pushed on every connect
    expect(resumed.frames.some((f) => f.type === 'active_run_snapshot')).toBe(
      true,
    );
    // Missed stream_event was replayed losslessly
    const replayedDeltas = resumed.frames.filter(
      (f) => f.type === 'stream_event' && f.event?.text === ' + delta',
    );
    expect(replayedDeltas).toHaveLength(1);

    const resumeAck = resumed.frames.find((f) => f.type === 'ws_resume_ack');
    expect(resumeAck).toMatchObject({
      streamId: firstAck.streamId,
      afterSeq: firstAck.latestSeq,
      gap: false,
      replayed: 1,
    });

    // Crucial: zero stream_snapshot frames pushed on lossless resume
    const snapshots = resumed.frames.filter(
      (f) => f.type === 'stream_snapshot',
    );
    expect(snapshots).toEqual([]);
  });

  test('gap resync still pushes stream_snapshot (unscoped and scoped by activeChatJid)', async () => {
    const unscoped = await connectAndSettle(
      ownerCookie,
      '?afterSeq=1&streamId=stale-stream-id',
    );
    unscoped.ws.close();
    expect(
      unscoped.frames.find((f) => f.type === 'ws_resume_ack'),
    ).toMatchObject({ gap: true });
    expect(
      unscoped.frames
        .filter((f) => f.type === 'stream_snapshot')
        .map((f) => f.chatJid)
        .sort(),
    ).toEqual([SESS_A1, SESS_A2, SESS_A2_WS, SESS_B1, SESS_HOST].sort());

    const scoped = await connectAndSettle(
      ownerCookie,
      `?afterSeq=1&streamId=stale-stream-id&activeChatJid=${encodeURIComponent(SESS_B1)}`,
    );
    scoped.ws.close();
    expect(scoped.frames.find((f) => f.type === 'ws_resume_ack')).toMatchObject(
      { gap: true },
    );
    expect(
      scoped.frames
        .filter((f) => f.type === 'stream_snapshot')
        .map((f) => f.chatJid),
    ).toEqual([SESS_B1]);
  });

  test('fresh connect with ?activeChatJid scopes snapshots by exact session or base workspace JID', async () => {
    // Exact session JID: excludes sibling session in the same workspace
    const bySession = await connectAndSettle(
      ownerCookie,
      `?activeChatJid=${encodeURIComponent(SESS_A1)}`,
    );
    bySession.ws.close();
    expect(
      bySession.frames
        .filter((f) => f.type === 'stream_snapshot')
        .map((f) => f.chatJid),
    ).toEqual([SESS_A1]);

    // Base workspace JID: includes its sessions, excludes ws-a2 and ws-b
    const byWorkspace = await connectAndSettle(
      ownerCookie,
      `?activeChatJid=${encodeURIComponent(WS_A)}`,
    );
    byWorkspace.ws.close();
    expect(
      byWorkspace.frames
        .filter((f) => f.type === 'stream_snapshot')
        .map((f) => f.chatJid)
        .sort(),
    ).toEqual([SESS_A1, SESS_A2].sort());
  });

  test('request_stream_snapshot delivers one snapshot to requesting socket only, and set_active_chat updates socket state', async () => {
    const reqSock = await connectAndSettle(
      ownerCookie,
      `?activeChatJid=${encodeURIComponent(SESS_A1)}`,
    );
    const peerSock = await connectAndSettle(
      ownerCookie,
      `?activeChatJid=${encodeURIComponent(SESS_A1)}`,
    );
    const peerReceived: any[] = [];
    peerSock.ws.on('message', (data) => {
      peerReceived.push(JSON.parse(data.toString()));
    });

    const seqBefore = reqSock.frames.find(
      (f) => f.type === 'ws_resume_ack',
    ).latestSeq;

    // Request snapshot for a different background session on demand
    const reply = await sendAndFlush(reqSock.ws, {
      type: 'request_stream_snapshot',
      chatJid: SESS_B1,
    });
    expect(reply).toHaveLength(1);
    expect(reply[0]).toMatchObject({
      type: 'stream_snapshot',
      chatJid: SESS_B1,
      runId: 'run-b1',
      snapshot: { partialText: 'hello from b1' },
    });
    // Per-socket response must not carry a broadcast seq or leak to peer socket
    expect(reply[0].seq).toBeUndefined();
    await new Promise((r) => setTimeout(r, 30));
    expect(peerReceived).toEqual([]);

    // Requesting a session with no active snapshot or blank JID is a silent no-op
    expect(
      await sendAndFlush(reqSock.ws, {
        type: 'request_stream_snapshot',
        chatJid: `${WS_A}#agent:idle`,
      }),
    ).toEqual([]);
    expect(
      await sendAndFlush(reqSock.ws, {
        type: 'request_stream_snapshot',
        chatJid: '   ',
      }),
    ).toEqual([]);

    // set_active_chat updates client info cleanly without error
    expect(
      await sendAndFlush(reqSock.ws, {
        type: 'set_active_chat',
        chatJid: SESS_B1,
      }),
    ).toEqual([]);
    const activeJids = [...wsClients.values()]
      .filter((c) => c.userId === OWNER)
      .map((c) => c.activeChatJid);
    expect(activeJids).toContain(SESS_B1);

    expect(
      await sendAndFlush(reqSock.ws, {
        type: 'set_active_chat',
        chatJid: null,
      }),
    ).toEqual([]);

    reqSock.ws.close();
    peerSock.ws.close();

    // Verify broadcast seq was not advanced by on-demand snapshots
    const check = await connectAndSettle(ownerCookie);
    check.ws.close();
    expect(check.frames.find((f) => f.type === 'ws_resume_ack').latestSeq).toBe(
      seqBefore,
    );
  });

  test('ACL enforced on connect and on-demand request_stream_snapshot (other user, guest, demoted host owner)', async () => {
    // Unrelated user cannot view owner's snapshots on connect or on demand
    const other = await connectAndSettle(otherCookie);
    expect(other.frames.filter((f) => f.type === 'stream_snapshot')).toEqual(
      [],
    );
    expect(
      await sendAndFlush(other.ws, {
        type: 'request_stream_snapshot',
        chatJid: SESS_A1,
      }),
    ).toEqual([]);
    other.ws.close();

    // Guest with grant on WS_HOST sees WS_HOST snapshot (connect & on-demand), not WS_A
    const guest = await connectAndSettle(
      guestCookie,
      `?activeChatJid=${encodeURIComponent(SESS_A1)}`,
    );
    expect(guest.frames.filter((f) => f.type === 'stream_snapshot')).toEqual(
      [],
    );
    const guestGranted = await sendAndFlush(guest.ws, {
      type: 'request_stream_snapshot',
      chatJid: SESS_HOST,
    });
    expect(guestGranted).toHaveLength(1);
    expect(guestGranted[0]).toMatchObject({
      type: 'stream_snapshot',
      chatJid: SESS_HOST,
      runId: 'run-host',
      snapshot: { partialText: 'hello from host' },
    });
    const guestDenied = await sendAndFlush(guest.ws, {
      type: 'request_stream_snapshot',
      chatJid: SESS_A1,
    });
    expect(guestDenied).toEqual([]);
    guest.ws.close();

    // Demoted member who still owns a host-mode workspace cannot view host snapshots
    const demoted = await connectAndSettle(demotedCookie);
    expect(demoted.frames.filter((f) => f.type === 'stream_snapshot')).toEqual(
      [],
    );
    expect(
      await sendAndFlush(demoted.ws, {
        type: 'request_stream_snapshot',
        chatJid: SESS_DEMOTED,
      }),
    ).toEqual([]);
    demoted.ws.close();
  });

  test('request_stream_snapshot evicts and ignores snapshots older than 30 minutes', async () => {
    const staleJid = `${WS_B}#agent:stale`;
    startStreamingSession(WS_B, 'stale', 'run-stale', 'soon stale');

    const { ws } = await connectAndSettle(
      ownerCookie,
      `?activeChatJid=${encodeURIComponent(SESS_A1)}`,
    );

    // Fresh: returned
    const fresh = await sendAndFlush(ws, {
      type: 'request_stream_snapshot',
      chatJid: staleJid,
    });
    expect(fresh).toHaveLength(1);
    expect(fresh[0].chatJid).toBe(staleJid);

    // Advance Date.now beyond 30 minutes: ignored and evicted
    const futureNow = Date.now() + 31 * 60 * 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureNow);
    try {
      const stale = await sendAndFlush(ws, {
        type: 'request_stream_snapshot',
        chatJid: staleJid,
      });
      expect(stale).toEqual([]);
      expect(web.buildStreamSnapshot(staleJid)).toBeNull();
    } finally {
      nowSpy.mockRestore();
      ws.close();
    }
  });
});
