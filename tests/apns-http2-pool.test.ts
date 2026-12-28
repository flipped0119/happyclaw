import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-h2-pool-test-'));
const storeDir = path.join(tmp, 'db');

vi.mock('../src/config.js', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  DATA_DIR: tmp,
  STORE_DIR: storeDir,
  GROUPS_DIR: path.join(tmp, 'groups'),
}));
vi.mock('../src/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = await import('../src/db.js');
import type { ApnsJwtLeaseRecord } from '../src/apns-http2-pool.js';

const {
  ApnsHttp2Pool,
  ApnsJwtLeaseManager,
  BadDeviceTokenCircuitBreaker,
  buildApnsPoolKey,
  createSqliteJwtPersistence,
  openSanitizedConnectTunnel,
  parseRetryAfterMs,
  resolveApnsProxyStrict,
} = await import('../src/apns-http2-pool.js');
const {
  deliverApnsToUser,
  matchesIndependentApnsConfig,
  sendApnsDirect,
  sendApnsViaRelay,
} = await import('../src/apns-push.js');
const {
  getApnsPushSubscription,
  markApnsPushSuccess,
  upsertApnsPushSubscriptionDetailed,
} = await import('../src/apns-push-store.js');
const { bindApnsDevice, updateApnsDevicePolicy } =
  await import('../src/apns-live-activity-store.js');

const { privateKey: keyA } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const { privateKey: keyB } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const pemA = keyA.export({ type: 'pkcs8', format: 'pem' }).toString();
const pemB = keyB.export({ type: 'pkcs8', format: 'pem' }).toString();

class FakeH2Stream extends EventEmitter {
  id: number | undefined;
  pending = true;
  writableFinished = false;
  rstCode = 0;
  closed = false;
  headers: Record<string, unknown>;
  writtenBody: Buffer | null = null;

  constructor(headers: Record<string, unknown>, id?: number) {
    super();
    this.headers = headers;
    this.id = id;
  }

  end(chunk?: Buffer, cb?: () => void): this {
    this.writtenBody = chunk ?? Buffer.alloc(0);
    this.pending = false;
    this.writableFinished = true;
    cb?.();
    return this;
  }

  close(code = 0): void {
    this.rstCode = code;
    this.closed = true;
    this.emit('close');
  }

  respond(
    status: number,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): void {
    this.emit('response', { ':status': status, ...(extraHeaders ?? {}) });
    if (body) {
      this.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    }
    this.emit('end');
  }
}

class FakeH2Session extends EventEmitter {
  destroyed = false;
  closed = false;
  remoteSettings: { maxConcurrentStreams?: number };
  nextStreamId = 1;
  streams: FakeH2Stream[] = [];
  onRequest?: (stream: FakeH2Stream, headers: Record<string, unknown>) => void;

  constructor(maxConcurrentStreams = 100) {
    super();
    this.remoteSettings = { maxConcurrentStreams };
  }

  request(headers: Record<string, unknown>): FakeH2Stream {
    const id = this.nextStreamId;
    this.nextStreamId += 2;
    const stream = new FakeH2Stream(headers, id);
    this.streams.push(stream);
    queueMicrotask(() => {
      this.onRequest?.(stream, headers);
    });
    return stream;
  }

  ping(cb: (err: Error | null) => void): void {
    queueMicrotask(() => cb(null));
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  destroy(): void {
    this.destroyed = true;
    this.closed = true;
    this.emit('close');
  }
}

function makeUserAndSession(userId: string, sessionId: string): void {
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  db.createUser({
    id: userId,
    username: `u_${userId}`,
    password_hash: '$2b$12$dummy',
    display_name: userId,
    role: 'member',
    status: 'active',
    must_change_password: false,
    notes: '',
    created_at: now,
    updated_at: now,
  });
  db.createUserSession({
    id: sessionId,
    user_id: userId,
    ip_address: '127.0.0.1',
    user_agent: 'HappyClaw-iOS/1.0',
    created_at: now,
    expires_at: future,
    last_active_at: now,
  });
}

beforeAll(() => {
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP = '1';
  db.initDatabase();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('APNs HTTP/2 pool, DRR scheduler, JWT lease, and error isolation', () => {
  const poolsToClose: InstanceType<typeof ApnsHttp2Pool>[] = [];
  afterEach(() => {
    while (poolsToClose.length > 0) {
      poolsToClose.pop()!.closeAll();
    }
  });

  test('poolKey covers origin, proxy, proxy credentials hash, teamId, keyId, and PEM fingerprint', () => {
    const kDirect = buildApnsPoolKey('https://api.push.apple.com', null, {
      keyPem: pemA,
      keyId: 'K1',
      teamId: 'T1',
    });
    const kSandbox = buildApnsPoolKey(
      'https://api.sandbox.push.apple.com',
      null,
      { keyPem: pemA, keyId: 'K1', teamId: 'T1' },
    );
    const kProxy1 = buildApnsPoolKey(
      'https://api.push.apple.com',
      new URL('http://user1:pass1@proxy.local:8080'),
      { keyPem: pemA, keyId: 'K1', teamId: 'T1' },
    );
    const kProxy2 = buildApnsPoolKey(
      'https://api.push.apple.com',
      new URL('http://user1:pass2@proxy.local:8080'),
      { keyPem: pemA, keyId: 'K1', teamId: 'T1' },
    );
    const kPemB = buildApnsPoolKey('https://api.push.apple.com', null, {
      keyPem: pemB,
      keyId: 'K1',
      teamId: 'T1',
    });

    expect(new Set([kDirect, kSandbox, kProxy1, kProxy2, kPemB]).size).toBe(5);
    expect(kDirect).toContain('|direct|direct|T1|K1|');
    // Credentials never appear in poolKey.
    expect(kProxy1).not.toContain('pass1');
    expect(kProxy1).not.toContain('user1');
  });

  test('invalid HTTPS_PROXY or CONNECT rejection NEVER falls back to direct and leaks zero secrets', async () => {
    expect(
      resolveApnsProxyStrict('https://api.push.apple.com', {
        HTTPS_PROXY: 'not a valid url :// ???',
      }),
    ).toEqual({ kind: 'invalid', reason: 'proxy_config_invalid' });

    const connectFactory = vi.fn();
    const pool = new ApnsHttp2Pool({ connectFactory });
    poolsToClose.push(pool);

    const res = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'a'.repeat(64),
      headers: { 'apns-topic': 'io.happyclaw.ios' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'K1', teamId: 'T1' },
      env: { HTTPS_PROXY: 'ftp://secretUser:superSecret@127.0.0.1:7890' },
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('proxy_config_invalid');
    expect(connectFactory).not.toHaveBeenCalled();

    // CONNECT 407 rejection sanitizes error and leaks zero proxy credentials/headers.
    const server = net.createServer((sock) => {
      sock.once('data', () => {
        sock.write(
          'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="secret-corp"\r\n\r\n',
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const port = (server.address() as net.AddressInfo).port;
      await expect(
        openSanitizedConnectTunnel(
          new URL(`http://bob:myTopSecretPass@127.0.0.1:${port}`),
          'api.push.apple.com',
          443,
          2000,
        ),
      ).rejects.toThrow(/^proxy_connect_rejected\(407\)$/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('single-flight connect & sessionGeneration guard prevents old session close from detaching new slot', async () => {
    const sessions: FakeH2Session[] = [];
    let connectCalls = 0;
    const pool = new ApnsHttp2Pool({
      connectFactory: async () => {
        connectCalls += 1;
        const s = new FakeH2Session(10);
        s.onRequest = (stream) => stream.respond(200);
        sessions.push(s);
        await new Promise((r) => setTimeout(r, 15));
        return { session: s as unknown as http2.ClientHttp2Session };
      },
    });
    poolsToClose.push(pool);

    // Fire 3 concurrent sends → single-flight creates only 1 connection!
    const [r1, r2, r3] = await Promise.all([
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: '1'.repeat(64),
        headers: { 'apns-topic': 'io.happyclaw.ios' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KSF', teamId: 'TSF' },
      }),
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: '2'.repeat(64),
        headers: { 'apns-topic': 'io.happyclaw.ios' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KSF', teamId: 'TSF' },
      }),
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: '3'.repeat(64),
        headers: { 'apns-topic': 'io.happyclaw.ios' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KSF', teamId: 'TSF' },
      }),
    ]);
    expect([r1.ok, r2.ok, r3.ok]).toEqual([true, true, true]);
    expect(connectCalls).toBe(1);

    // Emit GOAWAY on session 1, trigger session 2, then close session 1 late:
    // session 2 must remain attached and reused.
    const s1 = sessions[0]!;
    s1.emit('goaway', 0, 1);
    const r4 = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '4'.repeat(64),
      headers: { 'apns-topic': 'io.happyclaw.ios' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KSF', teamId: 'TSF' },
    });
    expect(r4.ok).toBe(true);
    expect(connectCalls).toBe(2);

    s1.emit('close');
    const r5 = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '5'.repeat(64),
      headers: { 'apns-topic': 'io.happyclaw.ios' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KSF', teamId: 'TSF' },
    });
    expect(r5.ok).toBe(true);
    expect(connectCalls).toBe(2);
  });

  test('DRR without aging enforces exact 4:2:1:1 dequeue ratios under saturation', async () => {
    const dequeued: string[] = [];
    const pendingStreams: FakeH2Stream[] = [];
    const session = new FakeH2Session(1);
    session.onRequest = (stream, headers) => {
      dequeued.push(String(headers['x-prio']));
      pendingStreams.push(stream);
    };

    const pool = new ApnsHttp2Pool({
      configuredLocalLimit: 1,
      agingEnabled: false,
      connectFactory: async () => ({
        session: session as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(pool);

    // Warm up first-auth probe.
    const warmPromise = pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '0'.repeat(64),
      headers: { 'x-prio': 'WARM' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P0',
      config: { keyPem: pemA, keyId: 'KDRR', teamId: 'TDRR' },
    });
    await new Promise((r) => setTimeout(r, 10));
    pendingStreams.shift()!.respond(200);
    await warmPromise;
    dequeued.length = 0;

    // Enqueue 16 items per class (64 total) while slot=1 is saturated.
    const allPromises: Promise<unknown>[] = [];
    for (const cls of ['P0', 'P1', 'P2', 'P3'] as const) {
      for (let i = 0; i < 16; i++) {
        allPromises.push(
          pool.send({
            origin: 'https://api.push.apple.com',
            deviceToken: `${cls}-${i}`.padEnd(64, '0'),
            headers: { 'x-prio': cls },
            bodyBytes: Buffer.from('{}'),
            priorityClass: cls,
            config: { keyPem: pemA, keyId: 'KDRR', teamId: 'TDRR' },
          }),
        );
      }
    }

    // Drain first 24 dispatches (3 full DRR rounds of 4+2+1+1 = 8 each → 12:6:3:3).
    for (let step = 0; step < 24; step++) {
      for (let wait = 0; wait < 20 && pendingStreams.length === 0; wait++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      const st = pendingStreams.shift();
      expect(st).toBeDefined();
      st!.respond(200);
    }

    const sample = dequeued.slice(0, 24);
    const counts = {
      P0: sample.filter((x) => x === 'P0').length,
      P1: sample.filter((x) => x === 'P1').length,
      P2: sample.filter((x) => x === 'P2').length,
      P3: sample.filter((x) => x === 'P3').length,
    };
    expect(counts).toEqual({ P0: 12, P1: 6, P2: 3, P3: 3 });

    pool.closeAll();
    await Promise.all(allPromises);
  });

  test('DRR aging promotes P2/P3 waiting >= 2000ms to P1, emergency reserve protects P0/P1, remoteMax=0 recovers, and P3 coalesces', async () => {
    let now = 1_700_000_000_000;
    const dequeued: string[] = [];
    const pending: FakeH2Stream[] = [];
    const session = new FakeH2Session(0); // Start with remoteMax = 0!
    session.onRequest = (stream, headers) => {
      dequeued.push(String(headers['x-tag']));
      pending.push(stream);
    };

    const pool = new ApnsHttp2Pool({
      configuredLocalLimit: 1,
      maxPoolCapacity: 20, // reserve = max(16, floor(20*0.2)) = 16 → normal cap = 4
      agingEnabled: true,
      agingThresholdMs: 2_000,
      nowMs: () => now,
      connectFactory: async () => ({
        session: session as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(pool);

    // Fill P3 with coalescing key: second replaces first (`superseded`).
    const p3Old = pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'a'.repeat(64),
      headers: { 'x-tag': 'p3-old' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P3',
      coalesceKey: 'dev1:act1',
      config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
    });
    const p3New = pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'a'.repeat(64),
      headers: { 'x-tag': 'p3-new' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P3',
      coalesceKey: 'dev1:act1',
      config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
    });
    expect((await p3Old).deliveryState).toBe('superseded');
    // Allow initial connectFactory to resolve with remoteMax = 0 so p3New
    // genuinely hits the remoteMax = 0 gate and stays queued before recovery.
    await new Promise((r) => setTimeout(r, 10));
    expect(dequeued).toHaveLength(0);

    // Fill remaining normal capacity (limitForClass = 4).
    const fillers = [
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: 'b'.repeat(64),
        headers: { 'x-tag': 'p2-1' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
      }),
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: 'c'.repeat(64),
        headers: { 'x-tag': 'p2-2' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
      }),
      pool.send({
        origin: 'https://api.push.apple.com',
        deviceToken: 'd'.repeat(64),
        headers: { 'x-tag': 'p2-3' },
        bodyBytes: Buffer.from('{}'),
        priorityClass: 'P2',
        config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
      }),
    ];

    // Next P2 is rejected by emergency reserve, while P0 is ACCEPTED!
    const p2Rejected = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'e'.repeat(64),
      headers: { 'x-tag': 'p2-overflow' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
    });
    expect(p2Rejected.ok).toBe(false);
    expect(p2Rejected.reason).toBe('queue_full');

    const p0Emergency = pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'f'.repeat(64),
      headers: { 'x-tag': 'p0-emergency' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P0',
      config: { keyPem: pemA, keyId: 'KAG', teamId: 'TAG' },
    });

    // Advance virtual clock by 2500ms so P2/P3 age into P1, then raise remoteSettings > 0!
    now += 2_500;
    session.remoteSettings.maxConcurrentStreams = 10;
    session.emit('remoteSettings', { maxConcurrentStreams: 10 });

    // Drain all 5 accepted entries.
    for (let i = 0; i < 5; i++) {
      for (let w = 0; w < 30 && pending.length === 0; w++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      pending.shift()!.respond(200);
    }

    const results = await Promise.all([p0Emergency, p3New, ...fillers]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(dequeued[0]).toBe('p0-emergency');
    expect(dequeued).toContain('p3-new');
  });

  test('three-layer retry: REFUSED_STREAM transparently retries once; post-write disconnect returns unknown without blind resend', async () => {
    let attempts = 0;
    const session = new FakeH2Session(10);
    session.onRequest = (stream, headers) => {
      attempts += 1;
      if (headers['x-case'] === 'refused' && attempts === 1) {
        stream.pending = true;
        stream.writableFinished = false;
        stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
        return;
      }
      if (headers['x-case'] === 'refused') {
        stream.respond(200);
        return;
      }
      if (headers['x-case'] === 'after-write') {
        // Body already written (writableFinished=true) and transport drops with no response.
        stream.close(0);
      }
    };

    const pool = new ApnsHttp2Pool({
      connectFactory: async () => ({
        session: session as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(pool);

    const retried = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'a'.repeat(64),
      headers: { 'x-case': 'refused' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KRET', teamId: 'TRET' },
    });
    expect(retried.ok).toBe(true);
    expect(attempts).toBe(2);

    const beforeAfterWrite = attempts;
    const unknown = await pool.send({
      origin: 'https://api.push.apple.com',
      deviceToken: 'b'.repeat(64),
      headers: { 'x-case': 'after-write' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P1',
      config: { keyPem: pemA, keyId: 'KRET', teamId: 'TRET' },
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.deliveryState).toBe('unknown');
    expect(unknown.reason).toBe('transport_closed_after_write');
    // Strictly 1 attempt — transport NEVER blindly resends after write!
    expect(attempts - beforeAfterWrite).toBe(1);
  });

  test('JWT lease enforces strict rolling 20m lastBootReissueAtSec across restarts (t=1199/t=1201), clock rollback, and 429 cooldown', () => {
    const store = new Map<string, ApnsJwtLeaseRecord>();
    let nowSec = 10_000;
    const persistence = {
      readLease: (k: string) => store.get(k) ?? null,
      writeLease: (k: string, v: ApnsJwtLeaseRecord) => void store.set(k, v),
    };
    const cfg = { keyPem: pemA, keyId: 'KJWT', teamId: 'TJWT' };

    // Process boot 1 at t=10000: normal initial mint.
    const mgr1 = new ApnsJwtLeaseManager(persistence, () => nowSec * 1000);
    const t1 = mgr1.acquireToken(cfg);
    expect(t1.ok).toBe(true);

    // Crash & reboot 1 at t=10500 (< nextAllowedIssueAtSec=11200): 1 emergency boot mint allowed!
    nowSec = 10_500;
    const mgr2 = new ApnsJwtLeaseManager(persistence, () => nowSec * 1000);
    const t2 = mgr2.acquireToken(cfg);
    expect(t2.ok).toBe(true);

    // Crash & reboot 2 at t=11699 (1199s after lastBootReissueAtSec=10500): THROTTLED!
    nowSec = 11_699;
    const mgr3 = new ApnsJwtLeaseManager(persistence, () => nowSec * 1000);
    const t3 = mgr3.acquireToken(cfg);
    expect(t3.ok).toBe(false);
    if (!t3.ok) expect(t3.reason).toBe('jwt_boot_reissue_throttled');

    // Reboot at t=11701 (1201s after lastBootReissueAtSec=10500): ALLOWED!
    nowSec = 11_701;
    const mgr4 = new ApnsJwtLeaseManager(persistence, () => nowSec * 1000);
    const t4 = mgr4.acquireToken(cfg);
    expect(t4.ok).toBe(true);

    // Wall-clock rollback (nowSec < lastIssuedAtSec): refused on cold boot!
    nowSec = 11_600;
    const mgrRollback = new ApnsJwtLeaseManager(
      persistence,
      () => nowSec * 1000,
    );
    const tRollback = mgrRollback.acquireToken(cfg);
    expect(tRollback.ok).toBe(false);
    if (!tRollback.ok) expect(tRollback.reason).toBe('jwt_clock_rollback');

    // 429 TooManyProviderTokenUpdates sets shared cooldown to max(now + 120, issuedAt + 1200).
    nowSec = 11_800;
    const mgr5 = new ApnsJwtLeaseManager(persistence, () => nowSec * 1000);
    const cooldownMs = mgr5.recordTooManyProviderTokenUpdates(cfg, 11_701);
    expect(cooldownMs).toBe((11_701 + 1200 - 11_800) * 1000);
    const duringCooldown = mgr5.acquireToken(cfg);
    expect(duringCooldown.ok).toBe(false);
    if (!duringCooldown.ok)
      expect(duringCooldown.reason).toBe('jwt_cooldown_active');

    // SQLite router_state persistence round-trip does NOT store plaintext JWT.
    const sqliteMgr = new ApnsJwtLeaseManager(
      createSqliteJwtPersistence(),
      () => 20_000 * 1000,
    );
    const sRes = sqliteMgr.acquireToken(cfg);
    expect(sRes.ok).toBe(true);
    const saved = db.getRouterStateByPrefix('apns_jwt_lease:');
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[0]!.value).not.toContain('eyJ');
    expect(parseRetryAfterMs('120', 0)).toBe(120_000);
  });

  test('UUID registration_id isolation, pre-send lease clamping, BadDeviceToken independent check + circuit breaker + NULL-safe 3-strike, and last_success_at dual-write', async () => {
    const userId = 'u-pool-bad';
    const sessionId = 's-pool-bad';
    makeUserAndSession(userId, sessionId);

    const deviceId = crypto.randomUUID();
    const deviceSecret = 'ab'.repeat(32);
    const bound = bindApnsDevice({
      deviceId,
      deviceSecret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs: 1_700_000_000_000,
    });
    expect(bound.ok).toBe(true);
    if (!bound.ok) return;

    // Enable full preview with a lease that ends shortly.
    const pol = updateApnsDevicePolicy({
      deviceId,
      deviceSecret,
      bindingId: bound.binding_id,
      policyRevision: 1,
      privacyMode: 'full',
      badgeEnabled: true,
      timeSensitiveEnabled: false,
      liveActivityEnabled: true,
      userId,
      sessionId,
      globalHidePreview: false,
      hasActiveWork: false,
      nowMs: 1_700_000_000_000,
    });
    expect(pol.ok).toBe(true);

    const token = 'c'.repeat(64);
    const reg1 = upsertApnsPushSubscriptionDetailed({
      deviceToken: token,
      userId,
      sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      deviceId,
      bindingId: bound.binding_id,
      nowMs: 1_700_000_000_000,
    });
    expect(reg1.status).toBe('ok');
    expect(reg1.registrationId).toBeTruthy();

    // Legacy caller trying to overwrite bound token is rejected!
    const legacyConflict = upsertApnsPushSubscriptionDetailed({
      deviceToken: token,
      userId,
      sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
    });
    expect(legacyConflict.status).toBe('conflict_bound');

    // Same-binding re-registration is idempotent and preserves registration_id!
    const reg2 = upsertApnsPushSubscriptionDetailed({
      deviceToken: token,
      userId,
      sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      deviceId,
      bindingId: bound.binding_id,
      nowMs: 1_700_000_050_000,
    });
    expect(reg2.registrationId).toBe(reg1.registrationId);

    // Pre-send apns-expiration clamping against full_preview_lease_until_ms.
    let capturedHeaders: Record<string, unknown> = {};
    const session = new FakeH2Session(10);
    session.onRequest = (stream, headers) => {
      capturedHeaders = headers;
      stream.respond(200);
    };
    const pool = new ApnsHttp2Pool({
      nowMs: () => 1_700_000_000_000,
      connectFactory: async () => ({
        session: session as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(pool);

    const sub = getApnsPushSubscription(token)!;
    // Set lease to now + 120s in DB to verify clamping below default 86400s!
    const dbInst = (
      await import('../src/apns-live-activity-store.js')
    ).getApnsLiveActivityDatabase()!;
    dbInst
      .prepare(
        'UPDATE apns_device_policies SET full_preview_lease_until_ms = ? WHERE device_id = ?',
      )
      .run(1_700_000_120_000, deviceId);

    const directRes = await sendApnsDirect(
      sub,
      { title: 'WS', body: 'Hello', kind: 'reply', workspaceJid: 'web:w1' },
      {
        mode: 'direct',
        keyPem: pemA,
        keyId: 'KCLAMP',
        teamId: 'TCLAMP',
        defaultBundleId: 'io.happyclaw.ios',
      },
      {},
      { pool, nowMs: () => 1_700_000_000_000 },
    );
    expect(directRes.ok).toBe(true);
    expect(capturedHeaders['apns-expiration']).toBe('1700000120');

    // Dual-write last_success_at + last_success_at_ms without mutating updated_at!
    const beforeUpdatedAt = getApnsPushSubscription(token)!.updated_at;
    markApnsPushSuccess(token, reg1.registrationId, 1_700_000_100_000);
    const afterSuccess = getApnsPushSubscription(token)!;
    expect(afterSuccess.updated_at).toBe(beforeUpdatedAt);
    expect(afterSuccess.last_success_at_ms).toBe(1_700_000_100_000);
    expect(afterSuccess.last_success_at).toBe(
      new Date(1_700_000_100_000).toISOString(),
    );

    // Circuit breaker: <10 samples does NOT open; >=10 with >20% opens!
    const breaker = new BadDeviceTokenCircuitBreaker();
    for (let i = 0; i < 9; i++) breaker.record(true, 1_000_000);
    expect(breaker.isOpen(1_000_000)).toBe(false);
    breaker.record(true, 1_000_000);
    expect(breaker.isOpen(1_000_000)).toBe(true);

    // Independent config check: mismatched APNS_ENV blocks BadDeviceToken deletion.
    expect(matchesIndependentApnsConfig(sub, { APNS_ENV: 'sandbox' })).toBe(
      false,
    );
    expect(
      matchesIndependentApnsConfig(sub, {
        APNS_ENV: 'production',
        APNS_BUNDLE_ID: 'io.happyclaw.ios',
      }),
    ).toBe(true);

    // Relay strict 410: plain text 'BadDeviceToken' or non-JSON 410 does NOT delete!
    const relayBad = await sendApnsViaRelay(
      sub,
      { title: 't', body: 'b', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      async () => new Response('BadDeviceToken', { status: 400 }),
      {},
      { skipDbVerify: true },
    );
    expect(relayBad.gone).toBe(false);

    const relayPlain410 = await sendApnsViaRelay(
      sub,
      { title: 't', body: 'b', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      async () => new Response('Unregistered', { status: 410 }),
      {},
      { skipDbVerify: true },
    );
    expect(relayPlain410.gone).toBe(false);

    const relayJson410 = await sendApnsViaRelay(
      sub,
      { title: 't', body: 'b', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      async () =>
        new Response(JSON.stringify({ reason: 'Unregistered' }), {
          status: 410,
        }),
      {},
      { skipDbVerify: true },
    );
    expect(relayJson410.gone).toBe(true);

    // BadDeviceToken 3-strike with NULL-safe guard & 600s spacing on a fresh never-succeeded token.
    const freshToken = 'd'.repeat(64);
    upsertApnsPushSubscriptionDetailed({
      deviceToken: freshToken,
      userId,
      sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      nowMs: 1_700_000_000_000,
    });
    const sendBad = async (atMs: number) =>
      deliverApnsToUser(
        userId,
        { title: 't', body: 'b', kind: 'reply' },
        {
          resolveConfig: () => ({
            mode: 'direct',
            keyPem: pemA,
            keyId: 'K1',
            teamId: 'T1',
            defaultBundleId: 'io.happyclaw.ios',
          }),
          listSubscriptions: () => {
            const row = getApnsPushSubscription(freshToken);
            return row ? [row] : [];
          },
          sendDirect: async () => ({
            ok: false,
            statusCode: 400,
            reason: 'BadDeviceToken',
            attemptStartedAtMs: atMs,
          }),
          sendRelay: vi.fn(),
          markSuccess: markApnsPushSuccess,
          env: { APNS_ENV: 'production', APNS_BUNDLE_ID: 'io.happyclaw.ios' },
          nowMs: () => atMs,
          isBadTokenCircuitOpen: () => false,
        },
      );

    await sendBad(1_700_001_000_000);
    expect(
      getApnsPushSubscription(freshToken)?.consecutive_bad_token_count,
    ).toBe(1);
    // Within 600s window → does NOT increment!
    await sendBad(1_700_001_300_000);
    expect(
      getApnsPushSubscription(freshToken)?.consecutive_bad_token_count,
    ).toBe(1);
    // >= 600s later → strike 2.
    await sendBad(1_700_001_600_000);
    expect(
      getApnsPushSubscription(freshToken)?.consecutive_bad_token_count,
    ).toBe(2);
    // >= 600s later → strike 3 → deleted!
    const s3 = await sendBad(1_700_002_200_000);
    expect(s3.removed).toBe(1);
    expect(getApnsPushSubscription(freshToken)).toBeUndefined();
  });

  test('review hardening: beforeWrite runs after connect, post-write deadline returns unknown, PEM/hook errors contained, independent config fails closed, and blocked poolKey never starves others', async () => {
    // 1) matchesIndependentApnsConfig fails closed when APNS_ENV or APNS_BUNDLE_ID missing!
    expect(
      matchesIndependentApnsConfig(
        { environment: 'production', bundle_id: 'io.happyclaw.ios' },
        {},
      ),
    ).toBe(false);
    expect(
      matchesIndependentApnsConfig(
        { environment: 'production', bundle_id: 'io.happyclaw.ios' },
        { APNS_ENV: 'production' },
      ),
    ).toBe(false);
    expect(
      matchesIndependentApnsConfig(
        { environment: 'production', bundle_id: 'io.happyclaw.ios' },
        { APNS_ENV: 'production', APNS_BUNDLE_ID: 'io.happyclaw.ios' },
      ),
    ).toBe(true);

    // 2) beforeWrite executes AFTER connectFactory resolves (closing async handshake TOCTOU).
    const events: string[] = [];
    const sOrder = new FakeH2Session(10);
    sOrder.onRequest = (st) => {
      events.push('request');
      st.respond(200);
    };
    const poolOrder = new ApnsHttp2Pool({
      connectFactory: async () => {
        await new Promise((r) => setTimeout(r, 10));
        events.push('connected');
        return { session: sOrder as unknown as http2.ClientHttp2Session };
      },
    });
    poolsToClose.push(poolOrder);
    let allowWrite = true;
    const orderPromise = poolOrder.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '1'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KORD', teamId: 'TORD' },
      beforeWrite: () => {
        events.push('beforeWrite');
        return allowWrite
          ? { ok: true }
          : { ok: false, reason: 'revoked_mid_handshake' };
      },
    });
    // Revoke while connectFactory is in-flight!
    allowWrite = false;
    const orderRes = await orderPromise;
    expect(orderRes.ok).toBe(false);
    expect(orderRes.reason).toBe('revoked_mid_handshake');
    expect(events).toEqual(['connected', 'beforeWrite']);

    // 3) Logical deadline firing AFTER stream body was written settles as `unknown`!
    const sSlow = new FakeH2Session(10);
    sSlow.onRequest = () => {
      // Never respond; body is already written by FakeH2Stream.end().
    };
    const poolSlow = new ApnsHttp2Pool({
      logicalDeadlineMs: 40,
      connectFactory: async () => ({
        session: sSlow as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(poolSlow);
    const slowRes = await poolSlow.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '2'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P1',
      config: { keyPem: pemA, keyId: 'KSLW', teamId: 'TSLW' },
    });
    expect(slowRes.ok).toBe(false);
    expect(slowRes.deliveryState).toBe('unknown');

    // 4) Malformed PEM / throwing beforeWrite is contained and releases global slot!
    const sErr = new FakeH2Session(10);
    const poolErr = new ApnsHttp2Pool({
      connectFactory: async () => ({
        session: sErr as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(poolErr);
    const badPemRes = await poolErr.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '3'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: {
        keyPem: '-----BEGIN PRIVATE KEY-----\nbad\n-----END PRIVATE KEY-----',
        keyId: 'KERR',
        teamId: 'TERR',
      },
    });
    expect(badPemRes.ok).toBe(false);
    expect(badPemRes.reason).toBe('jwt_signing_error');
    expect(poolErr.getMetrics().totalInFlight).toBe(0);

    const throwHookRes = await poolErr.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '4'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P2',
      config: { keyPem: pemA, keyId: 'KERR2', teamId: 'TERR2' },
      beforeWrite: () => {
        throw new Error('sqlite busy');
      },
    });
    expect(throwHookRes.ok).toBe(false);
    expect(throwHookRes.reason).toBe('pre_write_verification_error');
    expect(poolErr.getMetrics().totalInFlight).toBe(0);

    // 5) Blocked sandbox session (remoteMax = 0) NEVER starves unrelated production poolKey!
    const sandboxSession = new FakeH2Session(0);
    const prodSession = new FakeH2Session(10);
    prodSession.onRequest = (st) => st.respond(200);
    const poolIso = new ApnsHttp2Pool({
      configuredLocalLimit: 4,
      connectFactory: async ({ origin }) => ({
        session: (origin.includes('sandbox')
          ? sandboxSession
          : prodSession) as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(poolIso);

    const sandboxBlocked = poolIso.send({
      origin: 'https://api.sandbox.push.apple.com',
      deviceToken: '5'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P0',
      config: { keyPem: pemA, keyId: 'KISO', teamId: 'TISO' },
    });
    await new Promise((r) => setTimeout(r, 15));
    // Production request in the same P0 queue succeeds immediately even while sandbox is capped at 0!
    const prodOk = await poolIso.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '6'.repeat(64),
      headers: {},
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P0',
      config: { keyPem: pemA, keyId: 'KISO', teamId: 'TISO' },
    });
    expect(prodOk.ok).toBe(true);
    poolIso.closeAll();
    await sandboxBlocked;

    // 6) Relay error response never leaks raw body text / headers into reason.
    const relaySan = await sendApnsViaRelay(
      {
        device_token: '7'.repeat(64),
        user_id: 'u1',
        session_id: 's1',
        bundle_id: 'io.happyclaw.ios',
        environment: 'production',
        platform: 'ios',
        user_agent: null,
        created_at: '',
        updated_at: '',
        last_success_at: null,
        device_id: null,
        binding_id: null,
        registration_id: 'r1',
        registered_at_ms: 1,
        last_success_at_ms: null,
        last_error_reason: null,
        consecutive_bad_token_count: 0,
        last_bad_token_at_ms: null,
      },
      { title: 't', body: 'b', kind: 'reply' },
      { mode: 'relay', relayUrl: 'https://relay.example.com/apns' },
      async () =>
        new Response('Authorization: Bearer super-secret-token echoed', {
          status: 502,
        }),
      {},
      { skipDbVerify: true },
    );
    expect(relaySan.reason).toBe('relay_http_502');
    expect(relaySan.reason).not.toContain('super-secret-token');

    // 7) Malformed percent-encoded proxy credentials return structured proxy_config_invalid (no URIError throw).
    expect(
      resolveApnsProxyStrict('https://api.push.apple.com', {
        HTTPS_PROXY: 'http://user:pass%ZZword@127.0.0.1:7890',
      }),
    ).toEqual({ kind: 'invalid', reason: 'proxy_config_invalid' });

    // 8) DRR with configuredLocalLimit=100 and remoteMax=1 produces exact 4:2:1:1!
    const drrLog: string[] = [];
    const drrPending: FakeH2Stream[] = [];
    const drrSess = new FakeH2Session(1);
    drrSess.onRequest = (st, hdrs) => {
      drrLog.push(String(hdrs['x-p']));
      drrPending.push(st);
    };
    const poolDrr100 = new ApnsHttp2Pool({
      configuredLocalLimit: 100,
      agingEnabled: false,
      connectFactory: async () => ({
        session: drrSess as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(poolDrr100);
    const warm = poolDrr100.send({
      origin: 'https://api.push.apple.com',
      deviceToken: '0'.repeat(64),
      headers: { 'x-p': 'W' },
      bodyBytes: Buffer.from('{}'),
      priorityClass: 'P0',
      config: { keyPem: pemA, keyId: 'KD100', teamId: 'TD100' },
    });
    await new Promise((r) => setTimeout(r, 10));
    drrPending.shift()!.respond(200);
    await warm;
    drrLog.length = 0;

    const ps: Promise<unknown>[] = [];
    for (const cls of ['P0', 'P1', 'P2', 'P3'] as const) {
      for (let i = 0; i < 8; i++) {
        ps.push(
          poolDrr100.send({
            origin: 'https://api.push.apple.com',
            deviceToken: `${cls}-${i}`.padEnd(64, 'a'),
            headers: { 'x-p': cls },
            bodyBytes: Buffer.from('{}'),
            priorityClass: cls,
            config: { keyPem: pemA, keyId: 'KD100', teamId: 'TD100' },
          }),
        );
      }
    }
    for (let step = 0; step < 16; step++) {
      for (let w = 0; w < 20 && drrPending.length === 0; w++) {
        await new Promise((r) => setTimeout(r, 2));
      }
      drrPending.shift()!.respond(200);
    }
    // After the P0 warmup emptied P0, cursor sits at P1 and drains exact 2:1:1:4 rounds!
    expect(drrLog.slice(0, 16)).toEqual([
      'P1',
      'P1',
      'P2',
      'P3',
      'P0',
      'P0',
      'P0',
      'P0',
      'P1',
      'P1',
      'P2',
      'P3',
      'P0',
      'P0',
      'P0',
      'P0',
    ]);
    poolDrr100.closeAll();
    await Promise.all(ps);
  });

  test('warm JWT manager enforces shared persisted lease and aged P3 promoted to P1 still coalesces', async () => {
    const sharedStore = new Map<string, ApnsJwtLeaseRecord>();
    const persistence = {
      readLease: (k: string) => sharedStore.get(k) ?? null,
      writeLease: (k: string, rec: ApnsJwtLeaseRecord) => {
        sharedStore.set(k, rec);
      },
      transaction: <T>(fn: () => T) => fn(),
    };
    const cfg = {
      mode: 'direct' as const,
      keyPem: pemA,
      keyId: 'KWARM1',
      teamId: 'TWARM1',
      defaultBundleId: 'io.happyclaw.ios',
    };
    let clockSec = 10_000;
    const mgrA = new ApnsJwtLeaseManager(persistence, () => clockSec * 1000);
    const mgrB = new ApnsJwtLeaseManager(persistence, () => clockSec * 1000);
    const mgrC = new ApnsJwtLeaseManager(persistence, () => clockSec * 1000);
    const mgrD = new ApnsJwtLeaseManager(persistence, () => clockSec * 1000);

    // A mints at t=10000.
    expect(mgrA.acquireToken(cfg).ok).toBe(true);
    // B mints at t=12999 (> 11200 normal lease).
    clockSec = 12_999;
    expect(mgrB.acquireToken(cfg).ok).toBe(true);
    // A hits 50m TTL at t=13000 while still warm -> MUST obey shared lease (not emergency boot!).
    clockSec = 13_000;
    const warmRetry = mgrA.acquireToken(cfg);
    expect(warmRetry.ok).toBe(false);
    if (!warmRetry.ok) {
      expect(warmRetry.reason).toBe('jwt_rotation_throttled');
    }
    // Cold C at t=13001 gets the single rolling 1200s cold-boot mint.
    clockSec = 13_001;
    expect(mgrC.acquireToken(cfg).ok).toBe(true);
    // Cold D at t=13002 is throttled!
    clockSec = 13_002;
    const coldD = mgrD.acquireToken(cfg);
    expect(coldD.ok).toBe(false);
    if (!coldD.ok) {
      expect(coldD.reason).toBe('jwt_boot_reissue_throttled');
    }

    // Aged P3 promoted to P1 must still coalesce on a replacement P3 with same coalesceKey!
    let nowMs = 5_000_000;
    const session = new FakeH2Session(0);
    const deliveredBodies: string[] = [];
    session.onRequest = (stream) => {
      queueMicrotask(() => {
        deliveredBodies.push(stream.writtenBody?.toString('utf8') ?? '');
        stream.respond(200);
      });
    };
    const pool = new ApnsHttp2Pool({
      nowMs: () => nowMs,
      connectFactory: async () => ({
        session: session as unknown as http2.ClientHttp2Session,
      }),
    });
    poolsToClose.push(pool);
    const baseReq = {
      origin: 'https://api.push.apple.com',
      deviceToken: 'aa'.repeat(32),
      headers: { 'apns-topic': 'io.happyclaw.ios' },
      priorityClass: 'P3' as const,
      coalesceKey: 'bg:dev-aged-1',
      config: cfg,
    };

    const pOld = pool.send({
      ...baseReq,
      bodyBytes: Buffer.from('{"v":"old"}'),
    });
    await new Promise((r) => setTimeout(r, 15));
    // Advance clock >= 2000ms and trigger aging promotion via a P2 enqueue (or drain tick).
    nowMs += 3_000;
    session.emit('remoteSettings', { maxConcurrentStreams: 0 });
    await new Promise((r) => setTimeout(r, 10));
    const pNew = pool.send({
      ...baseReq,
      bodyBytes: Buffer.from('{"v":"new"}'),
    });
    const oldRes = await pOld;
    expect(oldRes.deliveryState).toBe('superseded');
    expect(oldRes.reason).toBe('coalesced');

    session.remoteSettings = { maxConcurrentStreams: 10 };
    session.emit('remoteSettings', { maxConcurrentStreams: 10 });
    const newRes = await pNew;
    expect(newRes.ok).toBe(true);
    expect(deliveredBodies).toEqual(['{"v":"new"}']);
  });
});
