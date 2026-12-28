import crypto from 'node:crypto';
import fs from 'node:fs';
import type { ApnsRequest } from '../src/apns-http2-pool.js';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'apns-push-test-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-push-test-'));
const storeDir = path.join(tmp, 'db');

vi.mock('../src/config.js', async (importOriginal) => {
  const real = (await importOriginal()) as Record<string, unknown>;
  return {
    ...real,
    DATA_DIR: tmp,
    STORE_DIR: storeDir,
    GROUPS_DIR: path.join(tmp, 'groups'),
    TRUST_PROXY: true,
  };
});
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');

const store = await import('../src/apns-push-store.js');
const { deliverApnsToUser, resolveApnsConfig, getApnsStatus } =
  await import('../src/apns-push.js');
const { getSharedApnsHttp2Pool } = await import('../src/apns-http2-pool.js');
const { signSessionToken, generateSessionToken, sessionExpiresAt } =
  await import('../src/auth.js');
function makeUserAndCookie(
  username: string,
  id: string,
): {
  cookie: string;
  sessionId: string;
} {
  const now = new Date().toISOString();
  db.createUser({
    id,
    username,
    password_hash: '$2b$12$dummy',
    display_name: username,
    role: 'admin',
    status: 'active',
    must_change_password: false,
    notes: '',
    created_at: now,
    updated_at: now,
  });
  const sessionId = generateSessionToken();
  db.createUserSession({
    id: sessionId,
    user_id: id,
    ip_address: '127.0.0.1',
    user_agent: 'HappyClaw-iOS/0.3',
    created_at: now,
    expires_at: sessionExpiresAt(),
    last_active_at: now,
  });
  return {
    cookie: `happyclaw_session=${signSessionToken(sessionId)}`,
    sessionId,
  };
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  db.initDatabase();
});
afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const env = {
  APNS_TEAM_ID: 'TEAM',
  APNS_KEY_ID: 'KEY',
  APNS_KEY_PATH: path.join(tmp, 'key.p8'),
  APNS_BUNDLE_ID: 'io.happyclaw.ios, io.happyclaw.mac',
  APNS_ENV: 'production',
};
const payload = {
  kind: 'approval',
  title: 'Private',
  body: 'secret',
  workItemId: 'wi1',
  expectedVersion: 5,
  badgeCount: 2,
};
const identity = {
  owner_epoch: 1,
  account_hash: '096ef27f70ecc78e',
  bundle_id: 'io.happyclaw.ios',
  environment: 'production' as const,
  platform: 'ios',
};
function seed() {
  const user = crypto.randomUUID();
  const { sessionId: session } = makeUserAndCookie(user, user);
  const device_id = crypto.randomUUID();
  const input = {
    ...identity,
    device_id,
    device_token: crypto.randomBytes(32).toString('hex'),
  };
  store.registerDevice(user, session, input, null);
  const prefs = (prefs_rev: number, hide_preview: boolean) =>
    store.updatePrefs(user, session, {
      device_id,
      prefs_rev,
      hide_preview,
      approval_actions_v3: true,
    });
  return { user, session, input, prefs };
}
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  fs.writeFileSync(env.APNS_KEY_PATH, '-----BEGIN PRIVATE KEY-----');
});

describe('APNs privacy at physical write', () => {
  test('V3 requires explicit capability and live lease, expiry is capped and retries recheck App Lock', async () => {
    const { user, session, input, prefs } = seed();
    const requests: ApnsRequest[] = [];
    const lease = prefs(1, false).device.full_preview_lease_until_ms!;
    vi.useFakeTimers();
    vi.setSystemTime(lease - 5000);
    // Extend only the test login so the lease can expire independently.
    const probe = new (await import('better-sqlite3')).default(
      path.join(storeDir, 'messages.db'),
    );
    probe
      .prepare('UPDATE user_sessions SET expires_at=? WHERE id=?')
      .run(new Date(lease + 60000).toISOString(), session);
    probe.close();
    vi.spyOn(getSharedApnsHttp2Pool(), 'send').mockImplementation(
      async (_origin, _config, prepare) => {
        requests.push(prepare()!);
        vi.advanceTimersByTime(5000);
        requests.push(prepare()!);
        prefs(2, true);
        requests.push(prepare()!);
        db.deleteUserSession(session);
        expect(prepare()).toBeUndefined();
        return { status: 0, reason: 'cancelled' };
      },
    );
    await deliverApnsToUser(user, payload, env);
    expect(requests[0].expiration).toBe(Math.floor(lease / 1000));
    expect(JSON.parse(requests[0].json)).toMatchObject({
      aps: { category: 'HC_WORK_ITEM_APPROVAL_V3', badge: 2 },
      accountHash: identity.account_hash,
      workItemId: 'wi1',
      expectedVersion: 5,
    });
    for (const req of requests.slice(1))
      expect(req.json).not.toMatch(/secret|wi1|category|accountHash/);
    expect(store.getDevice(input.device_id)).toMatchObject({
      owner_epoch: 1,
      session_id: null,
      hide_preview: 1,
    });
    vi.useRealTimers();
  });

  test('legacy defaults to redacted, full preview without V3 has no category, ACL and environment gate sends', async () => {
    const { user, session, input } = seed();
    const bodies: string[] = [];
    vi.spyOn(getSharedApnsHttp2Pool(), 'send').mockImplementation(
      async (_origin, _config, prepare) => {
        bodies.push(prepare()!.json);
        return { status: 200, reason: '' };
      },
    );
    await deliverApnsToUser(user, payload, env);
    store.updatePrefs(user, session, {
      device_id: input.device_id,
      prefs_rev: 1,
      hide_preview: false,
    });
    await deliverApnsToUser(user, payload, env);
    await deliverApnsToUser(user, payload, { ...env, APNS_HIDE_PREVIEW: 'ON' });
    await deliverApnsToUser(user, payload, { ...env, APNS_ENV: 'sandbox' });
    await deliverApnsToUser(
      user,
      { ...payload, authorizeBeforeWrite: () => false },
      env,
    );
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).not.toContain('secret');
    expect(bodies[1]).toContain('secret');
    expect(bodies[2]).not.toContain('secret');
    expect(bodies.join('')).not.toContain('category');
  });

  test('relay never forwards leased content or follows redirects, removes only structured 410', async () => {
    const { user, prefs } = seed();
    prefs(1, false);
    const relay = {
      APNS_RELAY_URL: 'https://relay.invalid',
      APNS_RELAY_TOKEN: 'secret-token',
    };
    const send = vi
      .fn()
      .mockResolvedValueOnce(new Response('Unregistered', { status: 410 }))
      .mockResolvedValueOnce(
        Response.json({ reason: 'Unregistered' }, { status: 410 }),
      );
    vi.stubGlobal('fetch', send);
    expect((await deliverApnsToUser(user, payload, relay)).removed).toBe(0);
    expect(send.mock.calls[0][1]).toMatchObject({
      redirect: 'error',
      headers: { Authorization: 'Bearer secret-token' },
    });
    expect(send.mock.calls[0][1].body).not.toContain('secret');
    expect((await deliverApnsToUser(user, payload, relay)).removed).toBe(1);
    vi.unstubAllGlobals();
  });

  test('only three spaced bad token observations remove a registration and success resets strikes', () => {
    const { input } = seed();
    vi.useFakeTimers();
    const row = store.getApnsPushSubscription(input.device_token)!;
    const strike = () =>
      store.recordDelivery(row, 400, 'BadDeviceToken', Date.now());
    expect(strike()).toBe(false);
    expect(strike()).toBe(false);
    expect(
      store.getApnsPushSubscription(input.device_token)
        ?.consecutive_bad_token_count,
    ).toBe(1);
    store.recordDelivery(row, 200, '', Date.now());
    for (let i = 1; i <= 3; i++) {
      vi.advanceTimersByTime(600000);
      expect(strike()).toBe(i === 3);
    }
    expect(store.getApnsPushSubscription(input.device_token)).toBeUndefined();
    vi.useRealTimers();
  });

  test('direct config supports multiple bundles, global privacy survives unconfigured transport', () => {
    expect(resolveApnsConfig(env)).toMatchObject({
      mode: 'direct',
      allowedBundleIds: ['io.happyclaw.ios', 'io.happyclaw.mac'],
    });
    expect(getApnsStatus({ APNS_HIDE_PREVIEW: ' yes ' })).toMatchObject({
      available: false,
      hidePreview: true,
    });
  });
});

test('legacy registration detaches plaintext and V3 until the same owner registers with v2 again', async () => {
  const { default: routes } = await import('../src/routes/push.js');
  const { user, session, input, prefs } = seed();
  const preserved = prefs(7, false).device;
  const register = (body: object, login = session) =>
    routes.request('/apns/register', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + signSessionToken(login),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  const bodies: string[] = [];
  vi.spyOn(getSharedApnsHttp2Pool(), 'send').mockImplementation(
    async (_origin, _config, prepare) => {
      bodies.push(prepare()!.json);
      return { status: 200, reason: '' };
    },
  );
  const legacy = { device_token: input.device_token };
  await deliverApnsToUser(user, payload, env);
  expect(bodies[0]).toContain('HC_WORK_ITEM_APPROVAL_V3');
  expect((await register(legacy)).status).toBe(200);
  await deliverApnsToUser(user, payload, env);
  expect(bodies[1]).not.toMatch(/secret|wi1|category|accountHash/);
  expect(
    store.getApnsPushSubscription(input.device_token)?.device_id,
  ).toBeNull();
  expect(store.getDevice(input.device_id)).toEqual(preserved);

  const other = makeUserAndCookie('other', crypto.randomUUID());
  const conflict = await register(legacy, other.sessionId);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toMatchObject({
    code: 'push_subscription_conflict',
  });

  expect((await register(input)).status).toBe(200);
  expect(store.getApnsPushSubscription(input.device_token)?.device_id).toBe(
    input.device_id,
  );
  expect(store.getDevice(input.device_id)).toMatchObject({
    owner_epoch: input.owner_epoch,
    prefs_rev: 7,
    session_id: session,
  });
  await deliverApnsToUser(user, payload, env);
  expect(bodies[2]).toContain('secret');
  expect(bodies[2]).toContain('HC_WORK_ITEM_APPROVAL_V3');
});
