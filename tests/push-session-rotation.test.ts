/**
 * Web Push subscriptions follow login sessions. A password change made on a
 * device replaces every session, the device's own included: that device
 * keeps its subscription under its new session, every other device loses
 * its own.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

vi.hoisted(() => {
  process.env.WEB_SESSION_SECRET = 'push-session-rotation-test-secret';
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-session-rotation-'));
const storeDir = path.join(tmp, 'db');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: tmp,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmp, 'groups'),
  TRUST_PROXY: true,
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
const store = await import('../src/web-push-store.js');
const apnsLaStore = await import('../src/apns-live-activity-store.js');
const apnsPushStore = await import('../src/apns-push-store.js');
const { saveRegistrationConfig } = await import('../src/runtime-config.js');
const authRoutes = (await import('../src/routes/auth.js')).default;
const adminRoutes = (await import('../src/routes/admin.js')).default;
const pushRoutes = (await import('../src/routes/push.js')).default;

const app = new Hono()
  .route('/api/auth', authRoutes)
  .route('/api/admin', adminRoutes)
  .route('/api/push', pushRoutes);

const KEYS = {
  p256dh:
    'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM',
  auth: 'tBHItJI5svbpez7KI4CCXg',
};
const endpoint = (name: string) =>
  `https://fcm.googleapis.com/fcm/send/${name}`;

async function send(
  method: string,
  url: string,
  options: { cookie?: string; body?: unknown; clientIp?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'x-forwarded-for': options.clientIp ?? '198.51.100.40',
  };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return app.request(`http://happyclaw.test${url}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

/** The Cookie header for the session a response sets. */
function sessionCookie(response: Response): string {
  const line = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .find((pair) => !pair.endsWith('='));
  expect(line).toBeDefined();
  return line!;
}

async function signIn(
  username: string,
  password: string,
  clientIp: string,
): Promise<string> {
  const response = await send('POST', '/api/auth/login', {
    body: { username, password },
    clientIp,
  });
  expect(response.status).toBe(200);
  return sessionCookie(response);
}

async function subscribe(cookie: string, name: string): Promise<void> {
  const response = await send('POST', '/api/push/subscribe', {
    cookie,
    body: { endpoint: endpoint(name), keys: KEYS },
  });
  expect(response.status).toBe(200);
}

function onlySessionOf(userId: string): string {
  const sessions = db.getUserSessions(userId);
  expect(sessions).toHaveLength(1);
  return sessions[0].id;
}

let adminId = '';
let memberId = '';

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
  saveRegistrationConfig({ allowRegistration: true, requireInviteCode: false });
  const setup = await send('POST', '/api/auth/setup', {
    body: { username: 'admin', password: 'admin-password-1' },
  });
  expect(setup.status).toBe(201);
  adminId = ((await setup.json()) as { user: { id: string } }).user.id;
  const register = await send('POST', '/api/auth/register', {
    body: { username: 'member', password: 'member-password-1' },
    clientIp: '198.51.100.41',
  });
  expect(register.status).toBe(201);
  memberId = ((await register.json()) as { user: { id: string } }).user.id;
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a password change keeps push on the device that made it', () => {
  test('PUT /api/auth/password', async () => {
    const phone = await signIn('member', 'member-password-1', '198.51.100.42');
    const laptop = await signIn('member', 'member-password-1', '198.51.100.43');
    await subscribe(phone, 'member-phone');
    await subscribe(laptop, 'member-laptop');

    const response = await send('PUT', '/api/auth/password', {
      cookie: phone,
      body: {
        current_password: 'member-password-1',
        new_password: 'member-password-2',
      },
    });
    expect(response.status).toBe(200);
    const next = sessionCookie(response);

    const kept = store.getWebPushSubscription(endpoint('member-phone'));
    expect(kept?.session_id).toBe(onlySessionOf(memberId));
    expect(store.getWebPushSubscription(endpoint('member-laptop'))).toBe(
      undefined,
    );

    // The moved row still ends with its (new) session.
    expect(
      (await send('POST', '/api/auth/logout', { cookie: next })).status,
    ).toBe(200);
    expect(store.getWebPushSubscription(endpoint('member-phone'))).toBe(
      undefined,
    );
  });

  test('PATCH /api/admin/users/:id by an admin on their own account', async () => {
    const desk = await signIn('admin', 'admin-password-1', '198.51.100.44');
    const tablet = await signIn('admin', 'admin-password-1', '198.51.100.45');
    await subscribe(desk, 'admin-desk');
    await subscribe(tablet, 'admin-tablet');

    const response = await send('PATCH', `/api/admin/users/${adminId}`, {
      cookie: desk,
      body: {
        password: 'admin-password-2',
        current_password: 'admin-password-1',
      },
    });
    expect(response.status).toBe(200);
    sessionCookie(response);

    expect(
      store.getWebPushSubscription(endpoint('admin-desk'))?.session_id,
    ).toBe(onlySessionOf(adminId));
    expect(store.getWebPushSubscription(endpoint('admin-tablet'))).toBe(
      undefined,
    );
  });

  test(
    'PUT /api/auth/password migrates all 7 APNs v98 session tables for current device and revokes other devices',
    { timeout: 15_000 },
    async () => {
      const regUser = await send('POST', '/api/auth/register', {
        body: { username: 'apns_rot_user', password: 'apns-rot-password-1' },
        clientIp: '198.51.100.48',
      });
      expect(regUser.status).toBe(201);
      const apnsUserId = ((await regUser.json()) as { user: { id: string } })
        .user.id;

      const phone = await signIn(
        'apns_rot_user',
        'apns-rot-password-1',
        '198.51.100.46',
      );
      const other = await signIn(
        'apns_rot_user',
        'apns-rot-password-1',
        '198.51.100.47',
      );
      const phoneDevId = '33333333-2222-4333-8444-555555555555';
      const otherDevId = '44444444-2222-4333-8444-555555555555';
      const secret = '99'.repeat(32);

      const bindPhone = await send('POST', '/api/push/apns/device-bind', {
        cookie: phone,
        body: {
          device_id: phoneDevId,
          device_secret: secret,
          account_hash: '096ef27f70ecc78e',
          binding_epoch: 1,
        },
      });
      expect(bindPhone.status).toBe(200);
      const phoneBindingId = (
        (await bindPhone.json()) as { binding_id: string }
      ).binding_id;

      const bindOther = await send('POST', '/api/push/apns/device-bind', {
        cookie: other,
        body: {
          device_id: otherDevId,
          device_secret: secret,
          account_hash: '096ef27f70ecc78e',
          binding_epoch: 1,
        },
      });
      expect(bindOther.status).toBe(200);

      // Populate all 7 session tables for phoneDevId.
      const regPhone = await send('POST', '/api/push/apns/register', {
        cookie: phone,
        body: {
          device_token: 'ab'.repeat(32),
          device_id: phoneDevId,
          device_secret: secret,
          binding_id: phoneBindingId,
        },
      });
      expect(regPhone.status).toBe(200);
      const stPhone = await send(
        'POST',
        '/api/push/apns/live-activity/start-token',
        {
          cookie: phone,
          body: {
            device_id: phoneDevId,
            device_secret: secret,
            binding_id: phoneBindingId,
            start_token_op_seq: 1,
            push_to_start_token: 'cd'.repeat(32),
          },
        },
      );
      expect(stPhone.status).toBe(200);
      const clPhone = await send('POST', '/api/push/apns/live-activity/claim', {
        cookie: phone,
        body: {
          device_id: phoneDevId,
          device_secret: secret,
          binding_id: phoneBindingId,
        },
      });
      expect(clPhone.status).toBe(200);
      const clBody = (await clPhone.json()) as {
        fleet_instance_id: string;
        start_attempt_id: string;
      };
      const updPhone = await send(
        'POST',
        '/api/push/apns/live-activity/update-token',
        {
          cookie: phone,
          body: {
            device_id: phoneDevId,
            device_secret: secret,
            binding_id: phoneBindingId,
            activity_id: 'act-rot',
            fleet_instance_id: clBody.fleet_instance_id,
            start_attempt_id: clBody.start_attempt_id,
            push_token: 'ef'.repeat(32),
            token_op_seq: 1,
          },
        },
      );
      expect(updPhone.status).toBe(200);

      const oldPhoneSessionId =
        apnsLaStore.getDevicePolicy(phoneDevId)!.session_id;
      apnsLaStore.insertTombstone(
        apnsUserId,
        phoneDevId,
        oldPhoneSessionId,
        '0011223344556677',
      );
      apnsLaStore.enqueueOutboxEvent({
        userId: apnsUserId,
        deviceId: phoneDevId,
        sessionId: oldPhoneSessionId,
        bindingId: phoneBindingId,
        fleetInstanceId: clBody.fleet_instance_id,
        eventKind: 'update',
        targetRev: 2,
        targetEventTs: Math.floor(Date.now() / 1000) + 1,
        payloadJson: '{}',
      });

      // Change password on phone → phone's 7 APNs tables migrate to new session; other device is revoked!
      const pwRes = await send('PUT', '/api/auth/password', {
        cookie: phone,
        body: {
          current_password: 'apns-rot-password-1',
          new_password: 'apns-rot-password-2',
        },
      });
      expect(pwRes.status).toBe(200);
      const newSessionId = onlySessionOf(apnsUserId);

      expect(
        apnsPushStore.getApnsPushSubscription('ab'.repeat(32))?.session_id,
      ).toBe(newSessionId);
      expect(apnsLaStore.getDevicePolicy(phoneDevId)?.session_id).toBe(
        newSessionId,
      );
      expect(
        apnsLaStore.getDeviceState(apnsUserId, phoneDevId)?.session_id,
      ).toBe(newSessionId);
      expect(apnsLaStore.getStartTokenForDevice(phoneDevId)?.session_id).toBe(
        newSessionId,
      );
      expect(
        apnsLaStore.listOutboxRowsForInstance(
          apnsUserId,
          phoneDevId,
          clBody.fleet_instance_id,
        )[0]?.session_id,
      ).toBe(newSessionId);
      // Other device policy was deleted, installation high-watermark retained with current_binding_id = NULL!
      expect(apnsLaStore.getDevicePolicy(otherDevId)).toBeUndefined();
      expect(
        apnsLaStore.getDeviceInstallation(otherDevId)?.current_binding_id,
      ).toBeNull();
      expect(
        apnsLaStore.getDeviceInstallation(otherDevId)?.max_binding_epoch,
      ).toBe(1);
    },
  );
});
