import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Hono } from 'hono';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'push-routes-'));
const storeDir = path.join(root, 'store');
const groupsDir = path.join(root, 'groups');
for (const dir of [storeDir, groupsDir]) fs.mkdirSync(dir, { recursive: true });

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: root,
  STORE_DIR: storeDir,
  GROUPS_DIR: groupsDir,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/middleware/auth.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../src/middleware/auth.js')>();
  return {
    ...actual,
    authMiddleware: async (c: any, next: any) => {
      const id = process.env.HAPPYCLAW_TEST_USER_ID ?? 'alice';
      c.set('user', {
        id,
        username: 'u',
        role: process.env.HAPPYCLAW_TEST_ROLE ?? 'member',
        status: 'active',
        permissions: [],
      });
      c.set('sessionId', process.env.HAPPYCLAW_TEST_SESSION_ID ?? `s-${id}`);
      return next();
    },
  };
});
const postPushMessage = vi.fn();
vi.mock('../src/web-push-transport.js', () => ({
  postPushMessage: (...args: unknown[]) => postPushMessage(...args),
}));
const generateRequestDetails = vi.fn();
vi.mock('web-push', async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, any> }>();
  return {
    default: {
      ...actual.default,
      generateRequestDetails: (...args: unknown[]) => {
        generateRequestDetails(...args);
        return actual.default.generateRequestDetails(...args);
      },
    },
  };
});

const db = await import('../src/db.js');
const routes = (await import('../src/routes/push.js')).default;
const store = await import('../src/web-push-store.js');
const push = await import('../src/web-push.js');
const {
  MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  PUSH_TEST_LIMIT,
  resetPushTestLimitForTests,
} = await import('../src/routes/push.js');

const app = new Hono();
app.route('/api/push', routes);

const KEYS = {
  p256dh:
    'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};

function as(user: string, role = 'member', session = `s-${user}`) {
  process.env.HAPPYCLAW_TEST_USER_ID = user;
  process.env.HAPPYCLAW_TEST_ROLE = role;
  process.env.HAPPYCLAW_TEST_SESSION_ID = session;
}

async function call(method: string, url: string, body?: unknown) {
  const res = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json', 'user-agent': 'TestUA/1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: res.status,
    body: (await res.json().catch(() => null)) as any,
  };
}

const endpoint = (n: number) =>
  `https://fcm.googleapis.com/fcm/send/device-${n}`;

beforeAll(() => {
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
});

beforeEach(() => {
  as('alice');
  postPushMessage.mockReset();
  postPushMessage.mockResolvedValue({ statusCode: 201, body: '' });
  generateRequestDetails.mockReset();
  resetPushTestLimitForTests();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  delete process.env.HAPPYCLAW_TEST_USER_ID;
  delete process.env.HAPPYCLAW_TEST_ROLE;
  delete process.env.HAPPYCLAW_TEST_SESSION_ID;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('/api/push', () => {
  test('guests have no push at all', async () => {
    as('guest-1', 'guest');
    for (const [method, url] of [
      ['GET', '/api/push/vapid-public-key'],
      ['GET', '/api/push/status'],
      ['POST', '/api/push/subscribe'],
      ['POST', '/api/push/unsubscribe'],
      ['POST', '/api/push/test'],
    ]) {
      expect(
        (await call(method, url, method === 'GET' ? undefined : {})).status,
        `${method} ${url}`,
      ).toBe(403);
    }
  });

  test('serves the VAPID public key and keeps the private key in a 0600 file', async () => {
    const res = await call('GET', '/api/push/vapid-public-key');
    expect(res.status).toBe(200);
    expect(res.body.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
    const file = path.join(root, 'config', 'web-push-vapid.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // The private key is never part of a response.
    const privateKey = JSON.parse(fs.readFileSync(file, 'utf-8')).privateKey;
    expect(JSON.stringify(res.body)).not.toContain(privateKey);
  });

  test('subscribe stores the subscription for the caller and refreshes it', async () => {
    expect(
      (
        await call('POST', '/api/push/subscribe', {
          endpoint: endpoint(1),
          keys: KEYS,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('POST', '/api/push/subscribe', {
          endpoint: endpoint(1),
          keys: KEYS,
        })
      ).status,
    ).toBe(200);
    const status = await call('GET', '/api/push/status');
    expect(status.body.available).toBe(true);
    expect(status.body.subscription_count).toBe(1);
    expect(status.body.subscriptions[0]).toMatchObject({
      user_agent: 'TestUA/1',
      last_success_at: null,
    });
    // The endpoint itself is a capability URL: only a short id is shown.
    expect(JSON.stringify(status.body)).not.toContain('device-1');
    expect(store.listWebPushSubscriptions('alice')[0]).toMatchObject({
      endpoint: endpoint(1),
      p256dh: KEYS.p256dh,
      auth: KEYS.auth,
    });
  });

  test.each([
    [
      'an endpoint outside the push services',
      { endpoint: 'https://internal.example/x', keys: KEYS },
    ],
    [
      'a plain http endpoint',
      { endpoint: 'http://fcm.googleapis.com/x', keys: KEYS },
    ],
    ['a loopback endpoint', { endpoint: 'https://127.0.0.1/x', keys: KEYS }],
    [
      'a host url.parse reads as loopback',
      { endpoint: 'https://127.0.0.1;.fcm.googleapis.com/x', keys: KEYS },
    ],
    [
      'a host url.parse reads as a private address',
      { endpoint: 'https://10.0.0.5;.fcm.googleapis.com/admin', keys: KEYS },
    ],
    [
      'a host url.parse reads as another site',
      {
        endpoint: 'https://attacker.example{.web.push.apple.com/y',
        keys: KEYS,
      },
    ],
    [
      'a backtick host',
      { endpoint: 'https://localhost`.notify.windows.com/z', keys: KEYS },
    ],
    [
      'any Google API host',
      { endpoint: 'https://storage.googleapis.com/x', keys: KEYS },
    ],
    ['missing keys', { endpoint: endpoint(2) }],
    [
      'malformed keys',
      {
        endpoint: endpoint(2),
        keys: { p256dh: 'not base64 !!', auth: KEYS.auth },
      },
    ],
    ['a non-object body', 'nope'],
  ])('subscribe rejects %s', async (_name, body) => {
    const res = await call('POST', '/api/push/subscribe', body);
    expect(res.status).toBe(400);
    expect(store.getWebPushSubscription(endpoint(2))).toBeUndefined();
  });

  test('stores the endpoint in its normalized form', async () => {
    as('frank');
    expect(
      (
        await call('POST', '/api/push/subscribe', {
          endpoint: 'https://FCM.googleapis.com:443/fcm/send/device-norm',
          keys: KEYS,
        })
      ).status,
    ).toBe(200);
    expect(
      store.listWebPushSubscriptions('frank').map((r) => r.endpoint),
    ).toEqual(['https://fcm.googleapis.com/fcm/send/device-norm']);
    // Unsubscribing with the browser's spelling finds the same row.
    await call('POST', '/api/push/unsubscribe', {
      endpoint: 'https://FCM.googleapis.com:443/fcm/send/device-norm',
    });
    expect(store.listWebPushSubscriptions('frank')).toEqual([]);
  });

  test("another account registering the device is refused and the device's row dropped", async () => {
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(1),
      keys: KEYS,
    });
    expect(store.getWebPushSubscription(endpoint(1))?.user_id).toBe('alice');
    as('bob');
    const res = await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(1),
      keys: KEYS,
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('push_subscription_conflict');
    // Neither account receives this browser's pushes any more.
    expect(store.getWebPushSubscription(endpoint(1))).toBeUndefined();
    expect(store.listWebPushSubscriptions('alice')).toEqual([]);
    expect(store.listWebPushSubscriptions('bob')).toEqual([]);
  });

  test('a subscription belongs to the login session that registered it', async () => {
    as('grace', 'member', 's-grace-1');
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(400),
      keys: KEYS,
    });
    expect(store.getWebPushSubscription(endpoint(400))?.session_id).toBe(
      's-grace-1',
    );
    // Signing in again on the same browser moves it to the new session.
    as('grace', 'member', 's-grace-2');
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(400),
      keys: KEYS,
    });
    expect(store.getWebPushSubscription(endpoint(400))?.session_id).toBe(
      's-grace-2',
    );
    store.deleteWebPushSubscriptionByEndpoint(endpoint(400));
  });

  test("unsubscribe removes only the caller's own subscription and is idempotent", async () => {
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(3),
      keys: KEYS,
    });
    as('bob');
    expect(
      (await call('POST', '/api/push/unsubscribe', { endpoint: endpoint(3) }))
        .status,
    ).toBe(200);
    expect(store.getWebPushSubscription(endpoint(3))).toBeDefined();
    as('alice');
    expect(
      (await call('POST', '/api/push/unsubscribe', { endpoint: endpoint(3) }))
        .status,
    ).toBe(200);
    expect(
      (await call('POST', '/api/push/unsubscribe', { endpoint: endpoint(3) }))
        .status,
    ).toBe(200);
    expect(store.getWebPushSubscription(endpoint(3))).toBeUndefined();
    expect((await call('POST', '/api/push/unsubscribe', {})).status).toBe(400);
  });

  test('an account keeps the subscriptions refreshed most recently', async () => {
    as('carol');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let now = Date.parse('2026-11-01T00:00:00.000Z');
      const subscribeAt = async (n: number) => {
        vi.setSystemTime((now += 1000));
        await call('POST', '/api/push/subscribe', {
          endpoint: endpoint(n),
          keys: KEYS,
        });
      };
      for (let n = 100; n < 100 + MAX_PUSH_SUBSCRIPTIONS_PER_USER; n += 1) {
        await subscribeAt(n);
      }
      // The oldest device is still in use: it re-registers itself.
      await subscribeAt(100);
      await subscribeAt(500);
      await subscribeAt(501);
    } finally {
      vi.useRealTimers();
    }
    const kept = store
      .listWebPushSubscriptions('carol')
      .map((row) => row.endpoint);
    expect(kept).toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_USER);
    expect(kept).toContain(endpoint(100));
    expect(kept).not.toContain(endpoint(101));
    expect(kept).not.toContain(endpoint(102));
    expect(kept).toContain(endpoint(501));
  });

  test("test push goes to the caller's devices and reports the outcome", async () => {
    as('dave');
    expect((await call('POST', '/api/push/test')).body).toMatchObject({
      success: false,
      attempted: 0,
    });
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(200),
      keys: KEYS,
    });
    as('dave-other');
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(201),
      keys: KEYS,
    });
    as('dave');
    const res = await call('POST', '/api/push/test');
    expect(res.body).toMatchObject({
      success: true,
      attempted: 1,
      delivered: 1,
    });
    expect(postPushMessage).toHaveBeenCalledTimes(1);
    const [request] = postPushMessage.mock.calls[0];
    expect(request.endpoint).toBe(endpoint(200));
    expect(request.headers.Authorization).toMatch(/^vapid t=/);
    expect(Buffer.isBuffer(request.body)).toBe(true);
    const [target, payload, options] = generateRequestDetails.mock.calls[0];
    expect(target.endpoint).toBe(endpoint(200));
    expect(JSON.parse(payload)).toMatchObject({
      kind: 'test',
      path: '/settings',
    });
    expect(options.vapidDetails.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });

  test('test pushes are limited per account', async () => {
    as('heidi');
    for (let i = 0; i < PUSH_TEST_LIMIT; i += 1) {
      expect((await call('POST', '/api/push/test')).status).toBe(200);
    }
    const limited = await call('POST', '/api/push/test');
    expect(limited.status).toBe(429);
    // Another account has its own budget.
    as('ivan');
    expect((await call('POST', '/api/push/test')).status).toBe(200);
  });

  test('a 410 from the push service removes the subscription', async () => {
    as('erin');
    await call('POST', '/api/push/subscribe', {
      endpoint: endpoint(300),
      keys: KEYS,
    });
    postPushMessage.mockResolvedValueOnce({ statusCode: 410, body: '' });
    const res = await call('POST', '/api/push/test');
    expect(res.body).toMatchObject({ success: false, removed: 1 });
    expect(store.getWebPushSubscription(endpoint(300))).toBeUndefined();
  });
});

describe('sendWebPush', () => {
  const row = (endpointValue: string) => ({
    endpoint: endpointValue,
    user_id: 'judy',
    session_id: 's-judy',
    p256dh: KEYS.p256dh,
    auth: KEYS.auth,
    user_agent: null,
    created_at: '2026-11-05T00:00:00.000Z',
    updated_at: '2026-11-05T00:00:00.000Z',
    last_success_at: null,
  });
  const payload = {
    title: 't',
    body: 'b',
    tag: 'conv:x',
    path: '/chat',
    kind: 'reply' as const,
  };

  test('posts to the normalized endpoint and reads the status', async () => {
    expect(await push.sendWebPush(row(endpoint(600)), payload)).toEqual({
      ok: true,
    });
    expect(postPushMessage.mock.calls[0][0].endpoint).toBe(endpoint(600));
    postPushMessage.mockResolvedValueOnce({ statusCode: 404, body: '' });
    expect(await push.sendWebPush(row(endpoint(600)), payload)).toMatchObject({
      ok: false,
      gone: true,
      statusCode: 404,
    });
    postPushMessage.mockResolvedValueOnce({ statusCode: 429, body: '' });
    expect(await push.sendWebPush(row(endpoint(600)), payload)).toMatchObject({
      ok: false,
      gone: false,
      statusCode: 429,
    });
  });

  test('a stored endpoint outside the push services is never contacted', async () => {
    expect(
      await push.sendWebPush(
        row('https://127.0.0.1;.fcm.googleapis.com/x'),
        payload,
      ),
    ).toMatchObject({ ok: false, gone: true });
    expect(postPushMessage).not.toHaveBeenCalled();
  });

  test('a failed or oversized response is a failure, not an exception', async () => {
    postPushMessage.mockRejectedValueOnce(
      new Error('push service response exceeded 16384 bytes'),
    );
    expect(await push.sendWebPush(row(endpoint(601)), payload)).toEqual({
      ok: false,
      gone: false,
      error: 'push service response exceeded 16384 bytes',
    });
  });
});

describe('/api/push/apns v98 device-bind, policy, presence, live-activity routes', () => {
  const secret = 'aa'.repeat(32);

  function seedLiveSession(userId: string, sessionId: string): void {
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    try {
      db.createUser({
        id: userId,
        username: `apns_${userId}`,
        password_hash: '$2b$12$dummy',
        display_name: userId,
        role: 'member',
        status: 'active',
        must_change_password: false,
        notes: '',
        created_at: now,
        updated_at: now,
      });
    } catch {
      /* exists */
    }
    try {
      db.createUserSession({
        id: sessionId,
        user_id: userId,
        ip_address: '127.0.0.1',
        user_agent: 'HappyClaw-iOS/1.0',
        created_at: now,
        expires_at: future,
        last_active_at: now,
      });
    } catch {
      /* exists */
    }
  }

  test('APNS_HIDE_PREVIEW=true with no push channel reports hide_preview & global_hide_preview=true across status/bind/policy/presence', async () => {
    seedLiveSession('v98-u1', 's-v98-u1');
    as('v98-u1', 'member', 's-v98-u1');
    const prevHide = process.env.APNS_HIDE_PREVIEW;
    process.env.APNS_HIDE_PREVIEW = ' TRUE ';
    try {
      const statusRes = await call('GET', '/api/push/apns/status');
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.available).toBe(false);
      expect(statusRes.body.hide_preview).toBe(true);
      expect(statusRes.body.global_hide_preview).toBe(true);
      expect(statusRes.body.device_bind_supported).toBe(true);

      const devId = '11111111-2222-4333-8444-555555555555';
      const bindRes = await call('POST', '/api/push/apns/device-bind', {
        device_id: devId,
        device_secret: secret,
        account_hash: '096ef27f70ecc78e',
        binding_epoch: 1,
        supports_versioned_work_item_actions: true,
      });
      expect(bindRes.status).toBe(200);
      expect(bindRes.body.policy.global_hide_preview).toBe(true);
      expect(Object.keys(bindRes.body.policy).sort()).toEqual([
        'badge_enabled',
        'full_preview_lease_until_ms',
        'global_hide_preview',
        'live_activity_enabled',
        'policy_revision',
        'privacy_epoch',
        'privacy_mode',
        'supports_versioned_work_item_actions',
        'time_sensitive_enabled',
      ]);

      const polRes = await call('PUT', '/api/push/apns/device-policy', {
        device_id: devId,
        device_secret: secret,
        binding_id: bindRes.body.binding_id,
        policy_revision: 1,
        privacy_mode: 'full',
        badge_enabled: true,
        time_sensitive_enabled: false,
        live_activity_enabled: true,
      });
      expect(polRes.status).toBe(200);
      expect(polRes.body.policy.global_hide_preview).toBe(true);
      const leaseBefore = polRes.body.policy.full_preview_lease_until_ms;

      const presRes = await call('POST', '/api/push/apns/device-presence', {
        device_id: devId,
        device_secret: secret,
        binding_id: bindRes.body.binding_id,
        foreground: true,
        renew_full_preview: true,
        expected_policy_revision: 1,
      });
      expect(presRes.status).toBe(200);
      expect(presRes.body.global_hide_preview).toBe(true);
      expect(presRes.body.full_preview_lease_until_ms).toBe(leaseBefore);
    } finally {
      if (prevHide === undefined) delete process.env.APNS_HIDE_PREVIEW;
      else process.env.APNS_HIDE_PREVIEW = prevHide;
    }
  });

  test('device-presence default does NOT renew lease; /update-token 4-way routing protects primary activity from stale/non-primary reports; snapshot & discriminated DELETE work', async () => {
    seedLiveSession('v98-u2', 's-v98-u2');
    as('v98-u2', 'member', 's-v98-u2');
    const devId = '22222222-2222-4333-8444-555555555555';

    const bindRes = await call('POST', '/api/push/apns/device-bind', {
      device_id: devId,
      device_secret: secret,
      account_hash: '096ef27f70ecc78e',
      binding_epoch: 1,
    });
    expect(bindRes.status).toBe(200);
    const bindingId = bindRes.body.binding_id as string;

    // Initial snapshot before any device_state row exists returns state='idle', row_version=0, fleet_instance_id=null.
    const snap0 = await app.request(
      `/api/push/apns/live-activity/snapshot?device_id=${devId}&binding_id=${bindingId}`,
      { headers: { 'x-hc-device-secret': secret } },
    );
    expect(snap0.status).toBe(200);
    const snap0Body = (await snap0.json()) as any;
    expect(snap0Body.state).toBe('idle');
    expect(snap0Body.row_version).toBe(0);
    expect(snap0Body.fleet_instance_id).toBeNull();

    // Set full policy (policy_revision=1).
    const polRes = await call('PUT', '/api/push/apns/device-policy', {
      device_id: devId,
      device_secret: secret,
      binding_id: bindingId,
      policy_revision: 1,
      minimum_privacy_epoch: 3,
      privacy_mode: 'full',
      badge_enabled: true,
      time_sensitive_enabled: true,
      live_activity_enabled: true,
      supports_versioned_work_item_actions: true,
    });
    expect(polRes.status).toBe(200);
    expect(polRes.body.policy.privacy_epoch).toBe(3);
    const originalLease = polRes.body.policy
      .full_preview_lease_until_ms as number;
    expect(originalLease).toBeGreaterThan(Date.now());

    // Default presence without renew_full_preview does NOT change lease.
    const presDefault = await call('POST', '/api/push/apns/device-presence', {
      device_id: devId,
      device_secret: secret,
      binding_id: bindingId,
      foreground: true,
    });
    expect(presDefault.status).toBe(200);
    expect(presDefault.body.full_preview_lease_until_ms).toBe(originalLease);

    // Claim primary activity and register primary update token.
    const claimRes = await call('POST', '/api/push/apns/live-activity/claim', {
      device_id: devId,
      device_secret: secret,
      binding_id: bindingId,
    });
    expect(claimRes.status).toBe(200);
    const instanceId = claimRes.body.fleet_instance_id as string;

    const primaryUpd = await call(
      'POST',
      '/api/push/apns/live-activity/update-token',
      {
        device_id: devId,
        device_secret: secret,
        binding_id: bindingId,
        activity_id: 'act-primary',
        fleet_instance_id: instanceId,
        start_attempt_id: claimRes.body.start_attempt_id,
        push_token: '11'.repeat(32),
        token_op_seq: 1,
      },
    );
    expect(primaryUpd.status).toBe(200);
    expect(primaryUpd.body.should_end).toBe(false);
    expect(primaryUpd.body.state).toBe('active');
    const primaryRowVersion = primaryUpd.body.row_version as number;

    // 4-way branch ②: Non-primary activity_id for same authoritative instance returns should_end=true
    // AND does NOT mutate authoritative row_version or primary_activity_id!
    const nonPrimaryUpd = await call(
      'POST',
      '/api/push/apns/live-activity/update-token',
      {
        device_id: devId,
        device_secret: secret,
        binding_id: bindingId,
        activity_id: 'act-rogue-second',
        fleet_instance_id: instanceId,
        start_attempt_id: claimRes.body.start_attempt_id,
        push_token: '22'.repeat(32),
        token_op_seq: 1,
      },
    );
    expect(nonPrimaryUpd.status).toBe(200);
    expect(nonPrimaryUpd.body.should_end).toBe(true);
    expect(nonPrimaryUpd.body.row_version).toBe(primaryRowVersion);

    // 4-way branch ①: Stale instance returns should_end=true without mutating authoritative state.
    const staleInstUpd = await call(
      'POST',
      '/api/push/apns/live-activity/update-token',
      {
        device_id: devId,
        device_secret: secret,
        binding_id: bindingId,
        activity_id: 'act-stale-inst',
        fleet_instance_id: 'deadbeef00112233',
        start_attempt_id: 'aabbccddeeff',
        push_token: '33'.repeat(32),
        token_op_seq: 1,
      },
    );
    expect(staleInstUpd.status).toBe(200);
    expect(staleInstUpd.body.should_end).toBe(true);
    expect(staleInstUpd.body.row_version).toBe(primaryRowVersion);

    // Discriminated union DELETE rejects claim_aborted with activity_id present (400).
    const badDel = await call('DELETE', '/api/push/apns/live-activity/token', {
      scope: 'activity',
      device_id: devId,
      device_secret: secret,
      binding_id: bindingId,
      fleet_instance_id: instanceId,
      reason: 'claim_aborted',
      start_attempt_id: '000000000000',
      expected_row_version: 1,
      activity_id: 'must-not-be-here',
    });
    expect(badDel.status).toBe(400);

    // Valid scope='activity' user_dismissed succeeds.
    const okDel = await call('DELETE', '/api/push/apns/live-activity/token', {
      scope: 'activity',
      device_id: devId,
      device_secret: secret,
      binding_id: bindingId,
      fleet_instance_id: instanceId,
      reason: 'user_dismissed',
      activity_id: 'act-primary',
      token_op_seq: 2,
    });
    expect(okDel.status).toBe(200);

    // Cross-device unregister attack: Device A's secret CANNOT delete Device B's registration!
    const devB = '66666666-2222-4333-8444-555555555555';
    const secretB = 'bb'.repeat(32);
    const bindB = await call('POST', '/api/push/apns/device-bind', {
      device_id: devB,
      device_secret: secretB,
      account_hash: '096ef27f70ecc78e',
      binding_epoch: 1,
    });
    expect(bindB.status).toBe(200);
    const regB = await call('POST', '/api/push/apns/register', {
      device_token: 'fa'.repeat(32),
      device_id: devB,
      device_secret: secretB,
      binding_id: bindB.body.binding_id,
    });
    expect(regB.status).toBe(200);

    const crossUnreg = await call('POST', '/api/push/apns/unregister', {
      device_token: 'fa'.repeat(32),
      device_id: devId, // Device A's ID + secret targeting Device B's binding!
      device_secret: secret,
      binding_id: bindB.body.binding_id,
      registration_id: regB.body.registration_id,
    });
    expect(crossUnreg.status).toBe(409);

    // Strict DELETE schema rejects contradictory/extraneous keys on token scope (400).
    const badTokDel = await call(
      'DELETE',
      '/api/push/apns/live-activity/token',
      {
        scope: 'token',
        device_id: devB,
        device_secret: secretB,
        binding_id: bindB.body.binding_id,
        token_kind: 'push_to_start',
        registration_id: regB.body.registration_id,
        start_token_op_seq: 1,
        token_op_seq: 2,
      },
    );
    expect(badTokDel.status).toBe(400);

    // APNS_LIVE_ACTIVITY_ENABLED=false blocks /claim (409 live_activity_disabled).
    const prevLa = process.env.APNS_LIVE_ACTIVITY_ENABLED;
    process.env.APNS_LIVE_ACTIVITY_ENABLED = 'false';
    try {
      const disabledClaim = await call(
        'POST',
        '/api/push/apns/live-activity/claim',
        {
          device_id: devB,
          device_secret: secretB,
          binding_id: bindB.body.binding_id,
        },
      );
      expect(disabledClaim.status).toBe(409);
      expect(disabledClaim.body.code).toBe('live_activity_disabled');
    } finally {
      if (prevLa === undefined) delete process.env.APNS_LIVE_ACTIVITY_ENABLED;
      else process.env.APNS_LIVE_ACTIVITY_ENABLED = prevLa;
    }
  });
});
