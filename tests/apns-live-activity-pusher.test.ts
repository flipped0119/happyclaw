import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from 'vitest';
import type { ApnsRequest } from '../src/apns-http2-pool.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-pusher-'));
const storeDir = path.join(tmp, 'db');
const state = { role: 'active', working: 1, title: 'private workspace' };
const sent: ApnsRequest[] = [];
vi.mock('../src/config.js', async (original) => ({
  ...(await original()),
  DATA_DIR: tmp,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/rollout.js', () => ({ getRolloutRole: () => state.role }));
vi.mock('../src/apns-push.js', async (original) => ({
  ...(await original()),
  resolveApnsConfig: () => ({ mode: 'direct' }),
  sendWidgetSync: vi.fn(),
}));
vi.mock('../src/apns-fleet-aggregator.js', async (original) => ({
  ...(await original()),
  aggregateFleetForUser: () => ({
    failed: 0,
    done: 0,
    working: state.working,
    needsYou: 0,
    hasActiveWork: !!state.working,
    actionableCount: 0,
    items: state.working
      ? [
          {
            id: 'task',
            title: state.title,
            kind: 'working',
            deepLink: 'happyclaw://pending',
          },
        ]
      : [],
  }),
}));
const db = await import('../src/db.js');
const store = await import('../src/apns-push-store.js');
const pool = (
  await import('../src/apns-http2-pool.js')
).getSharedApnsHttp2Pool();
const pusher = await import('../src/apns-live-activity-pusher.js');
const {
  activeWsDevices,
  getCachedSessionWithUser,
  invalidateSessionCache,
  invalidateUserSessions,
} = await import('../src/web-context.js');
const { computeSessionTag } = await import('../src/apns-fleet-aggregator.js');
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const account_hash = '096ef27f70ecc78e';
const user = 'owner',
  session = 'session';
const id = 'aaaaaaaa-2222-4333-8444-555555555555';
const other = 'bbbbbbbb-2222-4333-8444-555555555555';
const aps = (index = 0) => JSON.parse(sent[index].json).aps;

beforeAll(() => {
  db.initDatabase();
  const now = new Date().toISOString();
  db.createUser({
    id: user,
    username: user,
    password_hash: 'dummy',
    display_name: user,
    role: 'member',
    status: 'active',
    must_change_password: false,
    notes: '',
    created_at: now,
    updated_at: now,
  });
  db.createUserSession({
    id: session,
    user_id: user,
    created_at: now,
    last_active_at: now,
    expires_at: '2099-01-01T00:00:00.000Z',
    ip_address: '',
    user_agent: '',
  });
  vi.spyOn(pool, 'send').mockImplementation(
    async (_origin, _config, prepare) => {
      const req = prepare();
      if (!req) return { status: 0, reason: 'cancelled' };
      sent.push(req);
      return { status: 200, reason: '' };
    },
  );
});
beforeEach(async () => {
  vi.useFakeTimers();
  state.role = 'active';
  state.working = 1;
  sent.length = 0;
  pusher.startLiveActivityPusher();
  await advance(0);
});
afterEach(() => {
  pusher.stopLiveActivityPusher();
  activeWsDevices.clear();
  for (const device of store.listDevices(user))
    store.unregisterDevice(user, session, device.device_id);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function register(device_id = id, hide_preview = false) {
  const epoch = (store.getDevice(device_id)?.owner_epoch ?? 0) + 1;
  const registration = {
    device_id,
    owner_epoch: epoch,
    account_hash,
    device_token: device_id[0].repeat(64),
    bundle_id: 'io.happyclaw.ios',
    platform: 'ios',
    environment: 'production' as const,
  };
  store.registerDevice(user, session, registration, null);
  store.updatePrefs(user, session, { device_id, prefs_rev: 1, hide_preview });
  return registration;
}
function activity(gen = 1, seq = 1, device_id = id) {
  return store.updateActivity(user, session, {
    device_id,
    kind: 'activity',
    activity_id: 'card' + gen,
    activity_gen: gen,
    op_seq: seq,
    push_token: 'token' + gen + '-' + seq,
  });
}
async function urgent() {
  pusher.notifyFleetDirty(user, true);
  await advance(0);
}
function socket(device: string, owner = session) {
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: vi.fn(),
  });
  pusher.registerFleetSocket(ws as unknown as WebSocket, user, owner, device);
  return ws;
}

test('burst coalesces, changed state trails the 30s gap, urgent bypasses it and refresh extends staleness', async () => {
  register();
  activity();
  pusher.notifyFleetDirty(user);
  await advance(2000);
  pusher.notifyFleetDirty(user);
  await advance(499);
  expect(sent).toHaveLength(0);
  await advance(1);
  expect(sent).toHaveLength(1);
  expect(aps()['stale-date'] - aps().timestamp).toBe(900);
  state.working = 2;
  pusher.notifyFleetDirty(user);
  await advance(29999);
  expect(sent).toHaveLength(1);
  await advance(1);
  expect(aps(1)['content-state'].working).toBe(2);
  state.working = 3;
  await urgent();
  expect(sent).toHaveLength(3);
  await advance(599999);
  expect(sent).toHaveLength(3);
  await advance(1);
  expect(sent).toHaveLength(4);
});

test('independent start seq and five exact remote attributes, no duplicate start while awaiting a token', async () => {
  register();
  const start = {
    device_id: id,
    kind: 'start_token' as const,
    op_seq: 7,
    push_to_start_token: 'start',
  };
  store.updateActivity(user, session, start);
  expect(
    store.updateActivity(user, session, {
      ...start,
      op_seq: 6,
      push_to_start_token: '',
    }).ignored,
  ).toBe(true);
  await urgent();
  await urgent();
  expect(sent).toHaveLength(1);
  expect(aps().event).toBe('start');
  expect(aps().attributes).toEqual({
    accountHash: account_hash,
    bindingTag: computeSessionTag(id, session),
    privacyEpoch: store.getDevice(id)!.privacy_epoch,
    fleetInstanceId: expect.stringMatching(/^[a-f0-9]{16}$/),
    startAttemptId: expect.stringMatching(/^(?!000000000000)[a-f0-9]{12}$/),
  });
  activity();
  expect(store.getDevice(id)).toMatchObject({
    activity_gen: 1,
    start_token_seq: 7,
  });
  store.updateActivity(user, session, {
    ...start,
    op_seq: 8,
    push_to_start_token: '',
  });
  expect(store.getDevice(id)?.push_to_start_token).toBeNull();
});

test('rotation retains start time, replacement ends only the previous card, delayed ends never move watermarks', async () => {
  const input = register();
  const initial = activity(1, 20);
  await advance(1000);
  const rotation = activity(1, 21);
  expect(rotation.device.activity_started_at_ms).toBe(
    initial.device.activity_started_at_ms,
  );
  expect(rotation.previous).toBeUndefined();
  expect(activity(1, 20).ignored).toBe(true);
  const next = activity(2);
  pusher.deviceChanged(next.previous);
  expect(sent[0].token).toBe('token1-21');
  expect(aps().event).toBe('end');
  expect(activity(1, 99).ignored).toBe(true);
  const end = {
    device_id: id,
    kind: 'activity' as const,
    activity_id: 'card2',
    activity_gen: 2,
    op_seq: 900,
    ended: true,
  };
  expect(
    store.updateActivity(user, session, { ...end, activity_gen: 3 }).ignored,
  ).toBe(true);
  expect(
    store.updateActivity(user, session, { ...end, activity_id: 'card1' })
      .ignored,
  ).toBe(true);
  expect(store.getDevice(id)).toMatchObject({
    activity_id: 'card2',
    activity_gen: 2,
    activity_token_seq: 1,
  });
  store.updateActivity(user, session, end);
  expect(store.getDevice(id)).toMatchObject({
    activity_id: null,
    activity_gen: 2,
    activity_token_seq: 1,
  });
  activity(3);
  const takeover = store.registerDevice(
    user,
    session,
    { ...input, owner_epoch: input.owner_epoch + 1 },
    null,
  );
  pusher.deviceChanged(takeover.previous, true);
  expect(sent[1].token).toBe('token3-1');
  expect(takeover.device).toMatchObject({
    activity_gen: 0,
    activity_token_seq: 0,
    prefs_rev: 0,
    hide_preview: 1,
  });
});

test('empty fleet gets one minute grace, old card retires at 7h40m', async () => {
  register();
  activity();
  state.working = 0;
  await urgent();
  await advance(59999);
  expect(store.getDevice(id)?.activity_id).toBe('card1');
  await advance(1);
  expect(aps(sent.length - 1).event).toBe('end');
  expect(store.getDevice(id)?.activity_id).toBeNull();
  state.working = 1;
  activity(2);
  await urgent();
  await advance(460 * 60000 - 1);
  expect(store.getDevice(id)?.activity_id).toBe('card2');
  await advance(1);
  expect(aps(sent.length - 1).event).toBe('end');
  expect(store.getDevice(id)?.activity_id).toBeNull();
});

test('WS suppression is scoped to the verified triple and privacy is reread per socket', async () => {
  register();
  activity();
  register(other, true);
  activity(1, 1, other);
  const wrong = socket(id, 'wrong');
  const a = socket(id),
    b = socket(other);
  await urgent();
  expect(sent).toHaveLength(0);
  expect(wrong.send).not.toHaveBeenCalled();
  expect(a.send.mock.calls[0][0]).toContain(state.title);
  expect(b.send.mock.calls[0][0]).not.toContain(state.title);
  expect(JSON.parse(b.send.mock.calls[0][0])).toMatchObject({
    type: 'fleet_snapshot',
    contentState: { redacted: true, items: [] },
  });
  vi.stubEnv('APNS_HIDE_PREVIEW', 'true');
  await urgent();
  expect(a.send.mock.calls[1][0]).not.toContain(state.title);
  a.emit('close');
  await advance(0);
  expect(sent.map((r) => r.token)).toEqual(['token1-1']);
  expect(activeWsDevices.size).toBe(1);
});

test('standby and draining never push, disabling live activity ends the token without losing alerts', async () => {
  register();
  activity();
  for (const role of ['standby', 'draining']) {
    state.role = role;
    await urgent();
    expect(await pusher.endActivityToken(store.getDevice(id))).toBe(false);
  }
  expect(sent).toHaveLength(0);
  state.role = 'active';
  const locked = store.updatePrefs(user, session, {
    device_id: id,
    prefs_rev: 2,
    hide_preview: true,
    live_activity_enabled: false,
  });
  pusher.deviceChanged(locked.previous);
  expect(aps().event).toBe('end');
  expect(locked.device.activity_push_token).toBeNull();
  expect(store.listApnsPushSubscriptions(user)).toHaveLength(1);
});

test('session cache refresh preserves WS suppression and explicit revocation removes it immediately', async () => {
  register();
  socket(id);
  getCachedSessionWithUser(session);
  await advance(31000);
  getCachedSessionWithUser(session);
  expect(activeWsDevices.has([user, session, id].join(':'))).toBe(true);
  invalidateSessionCache(session);
  expect(activeWsDevices.size).toBe(0);
  socket(id);
  invalidateUserSessions(user);
  expect(activeWsDevices.size).toBe(0);
});

test('lease renewal never revives an expired lease, unregister ends the old card and clears subscriptions', () => {
  const input = register();
  const lease = store.getDevice(id)!.full_preview_lease_until_ms!;
  vi.setSystemTime(lease - 1);
  const renewed = store.renewPreviewLease(user, session, id)!;
  expect(renewed.full_preview_lease_until_ms).toBe(Date.now() + 7 * 86400000);
  vi.setSystemTime(renewed.full_preview_lease_until_ms!);
  expect(
    store.effectiveHidePreview(
      store.renewPreviewLease(user, session, id),
      false,
    ),
  ).toBe(true);
  expect(
    store.effectiveHidePreview(
      store.registerDevice(user, session, input, null).device,
      false,
    ),
  ).toBe(true);
  activity();
  pusher.deviceChanged(store.unregisterDevice(user, session, id), true);
  expect(aps().event).toBe('end');
  expect(store.listApnsPushSubscriptions(user)).toHaveLength(0);
  expect(store.getDevice(id)).toMatchObject({
    session_id: null,
    owner_epoch: input.owner_epoch,
    activity_id: null,
  });
});

test('physical retry rebuilds the authorized fleet after workspace access is revoked', async () => {
  register();
  activity();
  vi.mocked(pool.send).mockImplementationOnce(
    async (_origin, _config, prepare) => {
      sent.push(prepare()!);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      sent.push(prepare()!);
      return { status: 200, reason: '' };
    },
  );

  await urgent();
  expect(sent[0].json).toContain(state.title);
  // The only visible workspace is revoked while the device session and lease stay valid.
  state.working = 0;
  invalidateUserSessions(user);
  await advance(1500);
  expect(sent[1].json).not.toContain(state.title);
  expect(aps(1)['content-state']).toMatchObject({
    redacted: false,
    working: 0,
    items: [],
  });
  expect(sent[1].expiration).toBe(Math.floor(Date.now() / 1000) + 900);
  expect(store.getDevice(id)?.last_pushed_at_ms).toBe(Date.now());
  await urgent();
  expect(sent).toHaveLength(2);
});

test('overlapping urgent writes retry only the busy device and settle without a wake loop', async () => {
  register();
  activity();
  const slowWrite: typeof pool.send = async (_origin, _config, prepare) => {
    sent.push(prepare()!);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { status: 200, reason: '' };
  };
  vi.mocked(pool.send)
    .mockImplementationOnce(slowWrite)
    .mockImplementationOnce(slowWrite);
  await urgent();
  await advance(600);
  register(other);
  activity(2, 1, other);
  state.working = 2;
  await urgent();
  await advance(1000);
  expect(sent.map((req) => req.token)).toEqual([
    'token1-1',
    'token2-1',
    'token1-1',
  ]);
  expect(sent[2].priority).toBe(10);
  expect(aps(2)['content-state'].working).toBe(2);
  // B is still busy at A's retry. A later ordinary change must wait for both gaps.
  state.working = 3;
  pusher.notifyFleetDirty(user);
  await advance(20000);
  expect(sent).toHaveLength(3);
  await advance(11000);
  expect(sent.slice(3).map((req) => [req.token, req.priority])).toEqual([
    ['token2-1', 5],
    ['token1-1', 5],
  ]);
});

function enableRemoteStart() {
  register();
  store.updateActivity(user, session, {
    device_id: id,
    kind: 'start_token',
    op_seq: 1,
    push_to_start_token: 'start',
  });
}

test.each(['accepted', 'transport_error'])(
  'unanswered %s start survives restart and suppresses new cards for eight hours',
  async (outcome) => {
    enableRemoteStart();
    if (outcome === 'transport_error') {
      vi.mocked(pool.send).mockImplementationOnce(
        async (_origin, _config, prepare) => {
          sent.push(prepare()!);
          return { status: 0, reason: 'transport_error' };
        },
      );
    }
    await urgent();
    expect(aps().event).toBe('start');
    pusher.stopLiveActivityPusher();
    pusher.startLiveActivityPusher();
    await advance(10 * 60_000);
    expect(sent).toHaveLength(1);
    await advance(20 * 60_000);
    state.working = 2;
    await urgent();
    expect(sent).toHaveLength(1);
    await advance(450 * 60_000 - 1);
    expect(sent).toHaveLength(1);
    await advance(1);
    expect(sent).toHaveLength(2);
    expect(aps(1).event).toBe('start');
    expect(store.getDevice(id)?.last_pushed_hash).toMatch(/^start:/);
  },
);

test('a verified foreground reconnect restores the ten-minute cooldown and an activity upload clears it', async () => {
  enableRemoteStart();
  const started = Date.now();
  await urgent();
  await advance(60_000);
  socket(id, 'wrong');
  expect(store.getDevice(id)?.last_pushed_hash).toMatch(/^start:/);
  const ws = socket(id);
  expect(store.getDevice(id)).toMatchObject({
    last_pushed_hash: null,
    last_pushed_at_ms: started,
  });
  ws.emit('close');
  await advance(9 * 60_000 - 1);
  expect(sent).toHaveLength(1);
  await advance(1);
  expect(aps(1).event).toBe('start');
  activity();
  expect(store.getDevice(id)).toMatchObject({
    last_pushed_hash: null,
    last_pushed_at_ms: null,
  });
  pusher.notifyFleetDirty(user);
  await advance(2500);
  expect(aps(2).event).toBe('update');
  expect(sent[2].token).toBe('token1-1');
  expect(store.getDevice(id)?.last_pushed_hash).toMatch(/^[0-9a-f]{64}$/);
});
