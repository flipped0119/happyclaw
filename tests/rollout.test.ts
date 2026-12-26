import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { GroupQueue } from '../src/group-queue.js';
import {
  forwardPeerSessionStop,
  getRolloutRole,
  getRolloutStatus,
  hasAnyPeerDrainingSessions,
  isPeerDrainingSessionJid,
  probePeerRolloutStatus,
  registerRolloutHooks,
  resetRolloutStateForTests,
  resolvePeerRolloutBaseUrl,
  rolloutRoutes,
  setPeerDrainingSessionSnapshot,
} from '../src/rollout.js';
import { CURRENT_SCHEMA_VERSION } from '../src/schema-version.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'happyclaw-rollout-test-'));
const tokenFile = path.join(tmp, 'rollout.token');
const TEST_TOKEN = 'test-rollout-token-0123456789abcdef';
fs.writeFileSync(tokenFile, `${TEST_TOKEN}\n`, { mode: 0o600 });

afterAll(() => {
  delete process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE;
  resetRolloutStateForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE = tokenFile;
  resetRolloutStateForTests({ slot: 'b', role: 'standby' });
});

describe('rollout control routes', () => {
  test('returns 404 when HAPPYCLAW_ROLLOUT_TOKEN_FILE is unset', async () => {
    delete process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE;
    const res = await rolloutRoutes.request('http://127.0.0.1/status', {
      headers: { Authorization: `Bearer ${TEST_TOKEN}` },
    });
    expect(res.status).toBe(404);
  });

  test('rejects invalid token (401) and forwarded proxy headers (403)', async () => {
    const noAuth = await rolloutRoutes.request('http://127.0.0.1/status');
    expect(noAuth.status).toBe(401);

    const badAuth = await rolloutRoutes.request('http://127.0.0.1/status', {
      headers: { Authorization: 'Bearer wrong-token-0123456789' },
    });
    expect(badAuth.status).toBe(401);

    const proxied = await rolloutRoutes.request('http://127.0.0.1/status', {
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'x-forwarded-for': '198.51.100.1',
      },
    });
    expect(proxied.status).toBe(403);
  });

  test('transitions standby -> active -> draining and enforces state guards', async () => {
    const activateFromStandby = vi.fn().mockResolvedValue(undefined);
    const beginDrain = vi.fn().mockResolvedValue({
      activeSessions: ['sess-1'],
      imDisconnected: true,
    });
    const setPeerDrainingSessions = vi.fn();

    registerRolloutHooks({
      getActivity: () => ({
        activeSessions: ['sess-1'],
        activeQueryCount: 1,
        activeRunnerCount: 1,
        imDisconnected: true,
      }),
      activateFromStandby,
      beginDrain,
      setPeerDrainingSessions,
    });

    // Cannot drain while still standby.
    const drainStandby = await rolloutRoutes.request('http://127.0.0.1/drain', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(drainStandby.status).toBe(409);

    // Promote standby -> active with peer handover sessions.
    const promote = await rolloutRoutes.request('http://127.0.0.1/promote', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        handover: true,
        peerActiveSessionIds: ['blue-sess-a', 'blue-sess-b'],
      }),
    });
    expect(promote.status).toBe(200);
    expect(getRolloutRole()).toBe('active');
    expect(activateFromStandby).toHaveBeenCalledWith({
      handover: true,
      peerActiveSessionIds: ['blue-sess-a', 'blue-sess-b'],
    });

    // Idempotent promote when already active.
    const promoteAgain = await rolloutRoutes.request(
      'http://127.0.0.1/promote',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      },
    );
    expect(promoteAgain.status).toBe(200);
    expect(activateFromStandby).toHaveBeenCalledTimes(1);

    // Update peer draining sessions.
    const clearPeer = await rolloutRoutes.request(
      'http://127.0.0.1/peer-sessions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ activeSessionIds: [] }),
      },
    );
    expect(clearPeer.status).toBe(200);
    expect(setPeerDrainingSessions).toHaveBeenCalledWith([]);

    // Drain active -> draining.
    const drain = await rolloutRoutes.request('http://127.0.0.1/drain', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ maxDrainMs: 60_000, exitWhenIdle: false }),
    });
    expect(drain.status).toBe(200);
    const drainBody = (await drain.json()) as {
      ok: boolean;
      activeSessions: string[];
      imDisconnected: boolean;
    };
    expect(drainBody).toMatchObject({
      ok: true,
      activeSessions: ['sess-1'],
      imDisconnected: true,
    });
    expect(getRolloutStatus().role).toBe('draining');

    // Cannot promote once draining.
    const promoteDraining = await rolloutRoutes.request(
      'http://127.0.0.1/promote',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${TEST_TOKEN}` },
      },
    );
    expect(promoteDraining.status).toBe(409);
  });

  test('fails closed with 400 on malformed JSON instead of silently dropping peerActiveSessionIds', async () => {
    const activateFromStandby = vi.fn().mockResolvedValue(undefined);
    registerRolloutHooks({
      getActivity: () => ({
        activeSessions: [],
        activeQueryCount: 0,
        activeRunnerCount: 0,
        imDisconnected: true,
      }),
      activateFromStandby,
      beginDrain: vi.fn().mockResolvedValue({
        activeSessions: [],
        imDisconnected: true,
      }),
    });

    const badPromote = await rolloutRoutes.request('http://127.0.0.1/promote', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      // Trailing extra brace (the classic shell parameter-expansion bug).
      body: '{"handover":true,"peerActiveSessionIds":["s1"]}}',
    });
    expect(badPromote.status).toBe(400);
    expect(activateFromStandby).not.toHaveBeenCalled();
    expect(getRolloutRole()).toBe('standby');

    const badPeer = await rolloutRoutes.request(
      'http://127.0.0.1/peer-sessions',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: '["not-an-object"]',
      },
    );
    expect(badPeer.status).toBe(400);
  });
  test('POST /disconnect-ws gracefully disconnects clients with 1001 and rejects malformed JSON', async () => {
    const reasons: Array<string | undefined> = [];
    registerRolloutHooks({
      getActivity: () => ({
        activeSessions: [],
        activeQueryCount: 0,
        activeRunnerCount: 0,
        imDisconnected: false,
      }),
      activateFromStandby: async () => {},
      beginDrain: async () => ({ activeSessions: [], imDisconnected: true }),
      disconnectWebSockets: (reason) => {
        reasons.push(reason);
        return 3;
      },
    });

    const bad = await rolloutRoutes.request('/disconnect-ws', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
      },
      body: '{"reason":"oops"}}',
    });
    expect(bad.status).toBe(400);

    const ok = await rolloutRoutes.request('/disconnect-ws', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ reason: 'blue_to_green' }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, closedCount: 3 });
    expect(reasons).toEqual(['blue_to_green']);

    const statusRes = await rolloutRoutes.request('/status', {
      headers: { authorization: `Bearer ${TEST_TOKEN}` },
    });
    const statusBody = await statusRes.json();
    expect(statusBody.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(statusBody.capabilities).toContain('event-bus');
    expect(statusBody.capabilities).toContain('ws-handover');
    expect(statusBody.capabilities).toContain('cross-slot-interrupt');
    expect(statusBody.capabilities).toContain('schema-guard');
  });

  test('POST /interrupt-session dispatches interrupt/stop and validates chatJid', async () => {
    const calls: Array<{ chatJid: string; mode: 'interrupt' | 'stop' }> = [];
    registerRolloutHooks({
      getActivity: () => ({
        activeSessions: ['s1'],
        activeQueryCount: 1,
        activeRunnerCount: 1,
        imDisconnected: true,
      }),
      activateFromStandby: async () => {},
      beginDrain: async () => ({
        activeSessions: ['s1'],
        imDisconnected: true,
      }),
      interruptSession: async (opts) => {
        calls.push(opts);
        return { interrupted: true };
      },
    });

    const missing = await rolloutRoutes.request('/interrupt-session', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    expect(missing.status).toBe(400);

    const okInterrupt = await rolloutRoutes.request('/interrupt-session', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        chatJid: 'web:ws1#agent:s1',
        mode: 'interrupt',
      }),
    });
    expect(okInterrupt.status).toBe(200);
    expect(await okInterrupt.json()).toEqual({ ok: true, interrupted: true });

    const okStop = await rolloutRoutes.request('/interrupt-session', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TEST_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ chatJid: 'web:ws1', mode: 'stop' }),
    });
    expect(okStop.status).toBe(200);
    expect(calls).toEqual([
      { chatJid: 'web:ws1#agent:s1', mode: 'interrupt' },
      { chatJid: 'web:ws1', mode: 'stop' },
    ]);
  });

  test('peer base URL resolution, draining snapshot matching, forwardPeerSessionStop, and probePeerRolloutStatus', async () => {
    expect(resolvePeerRolloutBaseUrl({}, 'a')).toBe('http://127.0.0.1:3002');
    expect(resolvePeerRolloutBaseUrl({}, 'b')).toBe('http://127.0.0.1:3001');
    expect(
      resolvePeerRolloutBaseUrl({ HAPPYCLAW_PEER_PORT: '3102' }, 'a'),
    ).toBe('http://127.0.0.1:3102');
    expect(
      resolvePeerRolloutBaseUrl(
        { HAPPYCLAW_PEER_BASE_URL: 'http://198.51.100.5:3001' },
        'b',
      ),
    ).toBeNull();
    expect(
      resolvePeerRolloutBaseUrl(
        { HAPPYCLAW_PEER_BASE_URL: 'http://127.0.0.1:3091/' },
        'b',
      ),
    ).toBe('http://127.0.0.1:3091');

    setPeerDrainingSessionSnapshot(['sess-blue-1']);
    expect(hasAnyPeerDrainingSessions()).toBe(true);
    expect(isPeerDrainingSessionJid('web:ws#agent:sess-blue-1')).toBe(true);
    expect(isPeerDrainingSessionJid('web:ws#agent:sess-green-2')).toBe(false);
    expect(isPeerDrainingSessionJid('web:ws')).toBe(false);

    const forwardRes = await forwardPeerSessionStop(
      { chatJid: 'web:ws#agent:sess-blue-1', mode: 'interrupt' },
      {
        baseUrl: 'http://127.0.0.1:3001',
        fetchImpl: async (url, init) => {
          expect(url).toBe(
            'http://127.0.0.1:3001/internal/rollout/interrupt-session',
          );
          expect((init?.headers as Record<string, string>).Authorization).toBe(
            `Bearer ${TEST_TOKEN}`,
          );
          return new Response(JSON.stringify({ ok: true, interrupted: true }), {
            status: 200,
          });
        },
      },
    );
    expect(forwardRes).toEqual({ ok: true, interrupted: true });

    const probeRes = await probePeerRolloutStatus({
      baseUrl: 'http://127.0.0.1:3001',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            role: 'draining',
            activeSessions: ['sess-blue-1'],
          }),
          { status: 200 },
        ),
    });
    expect(probeRes).toEqual({
      reachable: true,
      role: 'draining',
      activeSessions: ['sess-blue-1'],
    });
  });
});

describe('GroupQueue.beginRolloutDrain', () => {
  test('refuses new tasks once draining and reports active query sessions', async () => {
    const queue = new GroupQueue();
    let releaseTask!: () => void;
    const taskBlocker = new Promise<void>((resolve) => {
      releaseTask = resolve;
    });

    const laneJid = 'web:ws-1#agent:sess-busy';
    const admitted = queue.enqueueTask(laneJid, 't-1', async () => {
      await taskBlocker;
    });
    expect(admitted).toBe(true);
    expect(queue.getActiveQuerySessionIds()).toEqual(['sess-busy']);

    const drained = queue.beginRolloutDrain();
    expect(drained.activeSessionIds).toEqual(['sess-busy']);
    expect(drained.activeQueryCount).toBe(1);

    // New cold-start tasks are rejected while draining.
    const rejected = queue.enqueueTask(
      'web:ws-2#agent:sess-new',
      't-2',
      async () => {},
    );
    expect(rejected).toBe(false);

    releaseTask();
    await vi.waitFor(() => expect(queue.getStatus().activeCount).toBe(0));
    expect(queue.getActiveQuerySessionIds()).toEqual([]);
  });

  test('setRolloutTaskGate blocks standby and peer-draining lanes centrally across all enqueueTask callers', async () => {
    const queue = new GroupQueue();
    const blocked: Array<[string, string]> = [];
    queue.setRolloutTaskGate((laneJid, taskId) => {
      if (laneJid.endsWith('#agent:peer-busy')) {
        blocked.push([laneJid, taskId]);
        return false;
      }
      return true;
    });

    const fn = vi.fn(async () => {});
    expect(queue.enqueueTask('web:ws-1#agent:peer-busy', 'web-msg', fn)).toBe(
      false,
    );
    expect(blocked).toEqual([['web:ws-1#agent:peer-busy', 'web-msg']]);
    expect(fn).not.toHaveBeenCalled();

    expect(queue.enqueueTask('web:ws-1#agent:free', 'web-msg-2', fn)).toBe(
      true,
    );
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  });
});
