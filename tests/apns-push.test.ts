import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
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
const { signSessionToken, generateSessionToken, sessionExpiresAt } =
  await import('../src/auth.js');
const pushRoutes = (await import('../src/routes/push.js')).default;
const {
  listApnsPushSubscriptions,
  upsertApnsPushSubscription,
  deleteApnsPushSubscription,
} = await import('../src/apns-push-store.js');
const {
  buildApnsBody,
  buildApnsJwt,
  deliverApnsToUser,
  getApnsStatus,
  openHttpConnectTunnel,
  resetApnsJwtCacheForTests,
  resolveApnsConfig,
  resolveApnsProxyUrl,
  resolveGlobalHidePreview,
  sendApnsViaRelay,
} = await import('../src/apns-push.js');

const app = new Hono().route('/api/push', pushRoutes);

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

beforeEach(() => {
  resetApnsJwtCacheForTests();
});

afterAll(() => {
  db.closeDatabase();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('APNs push store, routes, JWT, and delivery', () => {
  const sampleToken = 'a'.repeat(64);

  test('buildApnsJwt produces verifiable ES256 JWT with kid and iss claims', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'P-256',
    });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const jwt = buildApnsJwt(
      { keyPem: pem, keyId: 'KEY1234567', teamId: 'TEAM123456' },
      1700000000,
    );
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);

    const header = JSON.parse(
      Buffer.from(parts[0]!, 'base64url').toString('utf8'),
    ) as { alg: string; kid: string };
    const claims = JSON.parse(
      Buffer.from(parts[1]!, 'base64url').toString('utf8'),
    ) as { iss: string; iat: number };
    expect(header).toMatchObject({ alg: 'ES256', kid: 'KEY1234567' });
    expect(claims).toMatchObject({ iss: 'TEAM123456', iat: 1700000000 });

    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2]!, 'base64url'),
    );
    expect(verified).toBe(true);
  });

  test('APNs routes register, replace previous account on device switch, list status, and cascade-delete on session end', async () => {
    const alice = makeUserAndCookie('alice_apns', 'u-alice-apns');
    const bob = makeUserAndCookie('bob_apns', 'u-bob-apns');

    const regRes = await app.request(
      'http://happyclaw.test/api/push/apns/register',
      {
        method: 'POST',
        headers: {
          cookie: alice.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          device_token: sampleToken.toUpperCase(),
          bundle_id: 'io.happyclaw.ios',
          platform: 'ios',
          environment: 'production',
        }),
      },
    );
    expect(regRes.status).toBe(200);
    expect(listApnsPushSubscriptions('u-alice-apns')).toHaveLength(1);
    expect(listApnsPushSubscriptions('u-alice-apns')[0]?.device_token).toBe(
      sampleToken,
    );

    // Switching accounts on the same device replaces Alice's registration so
    // Alice stops receiving notifications on Bob's device immediately.
    const switchRes = await app.request(
      'http://happyclaw.test/api/push/apns/register',
      {
        method: 'POST',
        headers: {
          cookie: bob.cookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          device_token: sampleToken,
          bundle_id: 'io.happyclaw.ios',
        }),
      },
    );
    expect(switchRes.status).toBe(200);
    const switchBody = (await switchRes.json()) as {
      success: boolean;
      replaced_previous_account: boolean;
    };
    expect(switchBody.success).toBe(true);
    expect(switchBody.replaced_previous_account).toBe(true);
    expect(listApnsPushSubscriptions('u-alice-apns')).toHaveLength(0);
    expect(listApnsPushSubscriptions('u-bob-apns')).toHaveLength(1);

    const statusRes = await app.request(
      'http://happyclaw.test/api/push/apns/status',
      {
        method: 'GET',
        headers: { cookie: bob.cookie },
      },
    );
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      device_count: number;
      devices: Array<{ device_token_preview: string }>;
    };
    expect(statusJson.device_count).toBe(1);
    expect(statusJson.devices[0]?.device_token_preview).toContain('…');

    // Deleting Bob's session automatically removes his APNs device row via SQLite trigger
    db.deleteUserSession(bob.sessionId);
    expect(listApnsPushSubscriptions('u-bob-apns')).toHaveLength(0);
  });

  test('deliverApnsToUser removes expired tokens on 410 gone and delivers via relay cleanly', async () => {
    const deadToken = 'b'.repeat(64);
    const liveToken = 'c'.repeat(64);
    const user = makeUserAndCookie('carol_apns', 'u-carol-apns');
    upsertApnsPushSubscription({
      deviceToken: deadToken,
      userId: 'u-carol-apns',
      sessionId: user.sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    upsertApnsPushSubscription({
      deviceToken: liveToken,
      userId: 'u-carol-apns',
      sessionId: user.sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });

    const summary = await deliverApnsToUser(
      'u-carol-apns',
      {
        title: 'HappyClaw',
        body: '任务已完成',
        workspaceJid: 'web:main',
        sessionId: 'sess-1',
      },
      {
        resolveConfig: () => ({
          mode: 'relay',
          relayUrl: 'https://relay.example.com/apns',
          relayToken: 'secret',
        }),
        listSubscriptions: listApnsPushSubscriptions,
        sendDirect: vi.fn(),
        sendRelay: async (sub, payload, cfg) =>
          sendApnsViaRelay(sub, payload, cfg, async (_url, init) => {
            const parsed = JSON.parse(String(init?.body)) as {
              device_token: string;
            };
            if (parsed.device_token === deadToken) {
              return new Response(JSON.stringify({ reason: 'Unregistered' }), {
                status: 410,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response('{"ok":true}', { status: 200 });
          }),
        deleteSubscription: (token) => void deleteApnsPushSubscription(token),
        markSuccess: vi.fn(),
      },
    );

    expect(summary).toEqual({ attempted: 2, delivered: 1, removed: 1 });
    expect(
      listApnsPushSubscriptions('u-carol-apns').map((r) => r.device_token),
    ).toEqual([liveToken]);
  });

  test('replaceUserSessions keeps current device APNs subscription and revokes other devices', () => {
    const userId = 'u-dave-apns-rot';
    const { sessionId: phoneSession } = makeUserAndCookie('dave_apns', userId);
    const now = new Date().toISOString();
    const ipadSession = generateSessionToken();
    db.createUserSession({
      id: ipadSession,
      user_id: userId,
      ip_address: '127.0.0.1',
      user_agent: 'HappyClaw-iPad/0.3',
      created_at: now,
      expires_at: sessionExpiresAt(),
      last_active_at: now,
    });

    const phoneToken = 'a'.repeat(64);
    const ipadToken = 'b'.repeat(64);
    upsertApnsPushSubscription({
      deviceToken: phoneToken,
      userId,
      sessionId: phoneSession,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    upsertApnsPushSubscription({
      deviceToken: ipadToken,
      userId,
      sessionId: ipadSession,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });

    const nextSessionId = generateSessionToken();
    db.replaceUserSessions(userId, phoneSession, {
      id: nextSessionId,
      user_id: userId,
      ip_address: '127.0.0.1',
      user_agent: 'HappyClaw-iOS/0.3',
      created_at: now,
      expires_at: sessionExpiresAt(),
      last_active_at: now,
    });

    const remaining = listApnsPushSubscriptions(userId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      device_token: phoneToken,
      session_id: nextSessionId,
    });

    // Ending the rotated session still removes its moved APNs subscription.
    db.deleteUserSession(nextSessionId);
    expect(listApnsPushSubscriptions(userId)).toEqual([]);
  });

  test('buildApnsJwt re-mints when system clock steps backward', () => {
    const { privateKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const keyPem = privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }) as string;
    const cfg = { keyPem, keyId: 'KEY1234567', teamId: 'TEAM123456' };

    const first = buildApnsJwt(cfg, 1_700_000_000);
    const cached = buildApnsJwt(cfg, 1_700_000_100);
    expect(cached).toBe(first);

    const afterStepBack = buildApnsJwt(cfg, 1_699_999_900);
    expect(afterStepBack).not.toBe(first);
  });

  test('relay mode hides plaintext previews by default and honors APNS_HIDE_PREVIEW / APNS_RELAY_TOKEN_FILE', async () => {
    const tokenFile = path.join(tmp, 'relay.token');
    fs.writeFileSync(tokenFile, 'file-relay-secret\n', { mode: 0o600 });

    const defaultRelay = resolveApnsConfig({
      APNS_RELAY_URL: 'https://relay.example.com/apns',
      APNS_RELAY_TOKEN_FILE: tokenFile,
      APNS_RELAY_TOKEN: 'env-ignored',
    });
    expect(defaultRelay).toMatchObject({
      mode: 'relay',
      relayToken: 'file-relay-secret',
      hidePreview: true,
    });

    const optInPreview = resolveApnsConfig({
      APNS_RELAY_URL: 'https://relay.example.com/apns',
      APNS_HIDE_PREVIEW: 'false',
    });
    expect(optInPreview?.hidePreview).toBe(false);

    // Generic copy hides workspace name and message preview.
    const genericReply = buildApnsBody(
      {
        title: 'SecretWorkspace · Session 1',
        body: 'Sensitive reply content',
        workspaceJid: 'web:ws1',
        sessionId: 'sess-1',
        kind: 'reply',
      },
      { hidePreview: true },
    ) as { aps: { alert: { title: string; body: string } } };
    expect(genericReply.aps.alert).toEqual({
      title: 'HappyClaw',
      body: '收到一条新回复',
    });

    const genericError = buildApnsBody(
      {
        title: 'SecretWorkspace',
        body: 'Stack trace details',
        kind: 'error',
      },
      { hidePreview: true },
    ) as { aps: { alert: { title: string; body: string } } };
    expect(genericError.aps.alert).toEqual({
      title: 'HappyClaw',
      body: '任务执行失败',
    });

    // sendApnsViaRelay strips preview by default when hidePreview is omitted,
    // and rejects unregistered/missing subscriptions when DB verification is active.
    const relayUser = makeUserAndCookie('relay_u', 'u-relay-priv');
    const relayTok = 'd'.repeat(64);
    upsertApnsPushSubscription({
      deviceToken: relayTok,
      userId: 'u-relay-priv',
      sessionId: relayUser.sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    let sentBody: Record<string, unknown> | null = null;
    await sendApnsViaRelay(
      listApnsPushSubscriptions('u-relay-priv')[0]!,
      { title: 'My Private WS', body: 'Private text', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      async (_url, init) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response('{"ok":true}', { status: 200 });
      },
    );
    expect(
      (
        sentBody as unknown as {
          payload: { aps: { alert: { title: string; body: string } } };
        }
      )?.payload.aps.alert,
    ).toEqual({ title: 'HappyClaw', body: '收到一条新回复' });

    // Deleted subscription is rejected before calling relay fetch!
    deleteApnsPushSubscription(relayTok, 'u-relay-priv');
    const fetchAfterDelete = vi.fn();
    const afterDeleteRes = await sendApnsViaRelay(
      {
        device_token: relayTok,
        user_id: 'u-relay-priv',
        session_id: relayUser.sessionId,
        bundle_id: 'io.happyclaw.ios',
        environment: 'production',
        platform: 'ios',
        user_agent: null,
        created_at: '',
        updated_at: '',
        last_success_at: null,
        device_id: null,
        binding_id: null,
        registration_id: 'reg-deleted',
        registered_at_ms: 1,
        last_success_at_ms: null,
        last_error_reason: null,
        consecutive_bad_token_count: 0,
        last_bad_token_at_ms: null,
      },
      { title: 'x', body: 'y', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      fetchAfterDelete,
    );
    expect(afterDeleteRes.ok).toBe(false);
    expect(afterDeleteRes.reason).toBe('subscription_missing_before_send');
    expect(fetchAfterDelete).not.toHaveBeenCalled();
  });

  test('direct APNs resolves HTTPS_PROXY with NO_PROXY bypass and establishes HTTP CONNECT tunnel', async () => {
    expect(
      resolveApnsProxyUrl('https://api.push.apple.com', {
        HTTPS_PROXY: 'http://user:pass@127.0.0.1:7890',
      })?.href,
    ).toBe('http://user:pass@127.0.0.1:7890/');

    expect(
      resolveApnsProxyUrl('https://api.push.apple.com', {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,.apple.com',
      }),
    ).toBeNull();

    // Spin up a minimal local HTTP CONNECT proxy to verify tunnel handshake + auth header.
    let receivedRequest = '';
    const server = net.createServer((sock) => {
      sock.once('data', (chunk) => {
        receivedRequest = chunk.toString('utf8');
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    try {
      const addr = server.address() as net.AddressInfo;
      const proxyUrl = new URL(`http://alice:s3cr3t@127.0.0.1:${addr.port}`);
      const tunnel = await openHttpConnectTunnel(
        proxyUrl,
        'api.push.apple.com',
        443,
        5_000,
      );
      expect(receivedRequest).toContain(
        'CONNECT api.push.apple.com:443 HTTP/1.1',
      );
      expect(receivedRequest).toContain(
        `Proxy-Authorization: Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`,
      );
      tunnel.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each(['true', '1', 'yes', 'on', ' TRUE ', ' Yes '])(
    'APNS_HIDE_PREVIEW=%s reports hidePreview=true even when unconfigured via parseOptionalBool',
    (rawVal) => {
      const env = { APNS_HIDE_PREVIEW: rawVal };
      expect(resolveGlobalHidePreview(env)).toBe(true);
      const status = getApnsStatus(env);
      expect(status).toEqual({
        available: false,
        mode: 'unconfigured',
        hidePreview: true,
        liveActivitySupported: false,
      });
    },
  );

  test('buildApnsBody hidePreview=true strips sensitive fields, routes thread-id to hc-redacted, and omits approval category', () => {
    const body = buildApnsBody(
      {
        title: 'PrivateWorkspace · SecretSession',
        body: 'Sensitive approval details',
        workspaceJid: 'web:secret',
        sessionId: 'sess-secret',
        workItemId: 'wi-secret',
        workflowTaskId: 'wf-secret',
        expectedVersion: 3,
        kind: 'approval',
        threadId: 'web:secret',
      },
      {
        hidePreview: true,
        supportsVersionedWorkItemActions: true,
        accountHash: '096ef27f70ecc78e',
        bindingTag: 'cf4c4732fd3b8f8a',
        approvalToken: 'secret.token',
      },
    ) as { aps: Record<string, unknown>; [key: string]: unknown };

    expect(body.aps.alert).toEqual({
      title: 'HappyClaw',
      body: '有任务需要查看',
    });
    expect(body.aps['thread-id']).toBe('hc-redacted');
    expect(body.aps.category).toBeUndefined();
    expect(body.workspaceJid).toBeUndefined();
    expect(body.sessionId).toBeUndefined();
    expect(body.workItemId).toBeUndefined();
    expect(body.workflowTaskId).toBeUndefined();
    expect(body.expectedVersion).toBeUndefined();
    expect(body.approvalToken).toBeUndefined();
  });
});
