/**
 * Production-grade Direct Apple APNs HTTP/2 persistent connection pool
 * (RFC-0002 §2.1).
 *
 * Key guarantees:
 * - Full poolKey covering origin + proxy + proxy credentials hash + team/key/PEM fingerprint;
 * - Single-flight connection setup per poolKey with monotonic `sessionGeneration`;
 * - Strict HTTPS_PROXY enforcement (NO_PROXY respected; invalid proxy URL or
 *   CONNECT rejection NEVER silently falls back to direct); inner TLS verifies ALPN `h2`;
 * - Zero credential/URL/JWT/.p8/CONNECT-header leakage in logs or errors;
 * - Dual-bounded concurrency (`configuredLocalLimit=100`, remote `maxConcurrentStreams`,
 *   first-auth probe = 1, global in-flight cap including draining sessions);
 * - Exact 4:2:1:1 weighted DRR scheduler (P0/P1/P2/P3) preserving `cursor`/`needCredit`
 *   across slot exhaustion, P2/P3 aging >= 2000ms -> P1, P3 coalescing, 20% emergency reserve;
 * - Three-layer decoupled retry (max 1 transparent physical retry ONLY for unsent streams;
 *   post-write disconnect returns `deliveryState: 'unknown'` without blind resend; 10s
 *   logical request deadline);
 * - Cross-restart strict rolling 20m JWT lease in `router_state` (`lastBootReissueAtSec`),
 *   clock-rollback protection, generation-fenced 403 refresh, 429 cooldown & Retry-After;
 * - 5-minute `BadDeviceToken` circuit breaker (`sampleCount >= 10 && rate > 0.20`).
 */
import crypto from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';

import type { SqliteDatabase } from './apns-push-store.js';
import { getApnsLiveActivityDatabase } from './apns-live-activity-store.js';
import { logger } from './logger.js';

export type ApnsPriorityClass = 'P0' | 'P1' | 'P2' | 'P3';

export type ApnsDeliveryState =
  | 'accepted'
  | 'rejected'
  | 'unknown'
  | 'not_sent'
  | 'superseded';

export interface ApnsPoolDirectConfig {
  keyPem: string;
  keyId: string;
  teamId: string;
}

export interface ApnsPoolRequest {
  origin: string;
  deviceToken: string;
  headers: Record<string, string>;
  bodyBytes: Buffer;
  priorityClass: ApnsPriorityClass;
  config: ApnsPoolDirectConfig;
  /** Optional key for P3 coalescing (e.g. `${deviceId}:${activityId}`). */
  coalesceKey?: string;
  /** Optional pre-write callback; returning false aborts sending cleanly. */
  beforeWrite?: () =>
    | boolean
    | { ok: false; reason: string }
    | {
        ok: true;
        headers?: Record<string, string>;
        bodyBytes?: Buffer;
      };
  env?: NodeJS.ProcessEnv;
}

export interface ApnsPoolSendResult {
  ok: boolean;
  deliveryState: ApnsDeliveryState;
  statusCode?: number;
  reason?: string;
  apnsId?: string;
  apnsTimestampMs?: number;
  retryAfterMs?: number;
  attemptStartedAtMs: number;
}

export interface ApnsJwtLeaseRecord {
  lastIssuedAtSec: number;
  nextAllowedIssueAtSec: number;
  cooldownUntilSec: number | null;
  lastBootReissueAtSec: number | null;
}

export interface ApnsJwtPersistence {
  readLease(key: string): ApnsJwtLeaseRecord | null;
  writeLease(key: string, lease: ApnsJwtLeaseRecord): void;
  runImmediate?<T>(fn: () => T): T;
}

export interface ApnsHttp2PoolOptions {
  configuredLocalLimit?: number;
  maxPoolCapacity?: number;
  logicalDeadlineMs?: number;
  idlePingThresholdMs?: number;
  pingTimeoutMs?: number;
  idleCloseMs?: number;
  agingEnabled?: boolean;
  agingThresholdMs?: number;
  nowMs?: () => number;
  jwtPersistence?: ApnsJwtPersistence;
  /** Test seam: custom HTTP/2 session factory. */
  connectFactory?: (params: {
    origin: string;
    proxyUrl: URL | null;
    timeoutMs: number;
  }) => Promise<{
    session: http2.ClientHttp2Session;
    tunnelSocket?: net.Socket | null;
  }>;
}

const DEFAULT_LOCAL_CONCURRENCY_LIMIT = 100;
const DEFAULT_MAX_POOL_CAPACITY = 512;
const DEFAULT_LOGICAL_DEADLINE_MS = 10_000;
const DEFAULT_IDLE_PING_THRESHOLD_MS = 45_000;
const DEFAULT_PING_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_CLOSE_MS = 5 * 60 * 1000;
const DEFAULT_AGING_THRESHOLD_MS = 2_000;
const JWT_TTL_SECONDS = 50 * 60;
const JWT_MIN_ROTATION_SECONDS = 20 * 60;
const JWT_429_MIN_COOLDOWN_SECONDS = 120;
const BAD_TOKEN_WINDOW_MS = 5 * 60 * 1000;
const BAD_TOKEN_MIN_SAMPLES = 10;
const BAD_TOKEN_RATE_THRESHOLD = 0.2;

const PRIORITY_ORDER: readonly ApnsPriorityClass[] = ['P0', 'P1', 'P2', 'P3'];
const DRR_QUANTUM: Record<ApnsPriorityClass, number> = {
  P0: 4,
  P1: 2,
  P2: 1,
  P3: 1,
};

function base64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function sha256Short(input: string): string {
  return crypto
    .createHash('sha256')
    .update(input, 'utf8')
    .digest('hex')
    .slice(0, 12);
}

export function isBypassedByNoProxy(
  hostname: string,
  port: number,
  noProxyRaw: string | undefined,
): boolean {
  if (!noProxyRaw) return false;
  const hostLower = hostname.toLowerCase();
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    const colonIdx = entry.lastIndexOf(':');
    let entryHost = entry;
    let entryPort: number | null = null;
    if (colonIdx > 0 && !entry.includes(']')) {
      const parsedPort = Number.parseInt(entry.slice(colonIdx + 1), 10);
      if (Number.isFinite(parsedPort)) {
        entryHost = entry.slice(0, colonIdx);
        entryPort = parsedPort;
      }
    }
    if (entryPort !== null && entryPort !== port) continue;
    const normalized = entryHost.startsWith('.')
      ? entryHost.slice(1)
      : entryHost;
    if (!normalized) continue;
    if (hostLower === normalized || hostLower.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

export type ResolvedApnsProxy =
  | { kind: 'direct' }
  | { kind: 'proxy'; url: URL }
  | { kind: 'invalid'; reason: 'proxy_config_invalid' };

/**
 * Resolve HTTPS_PROXY for `targetOrigin`. Unlike legacy behavior, an invalid
 * configured HTTPS_PROXY NEVER silently degrades to direct!
 */
export function resolveApnsProxyStrict(
  targetOrigin: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedApnsProxy {
  const rawProxy = (env.HTTPS_PROXY || env.https_proxy || '').trim();
  if (!rawProxy) return { kind: 'direct' };

  let targetUrl: URL;
  try {
    targetUrl = new URL(targetOrigin);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }

  const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
  const noProxy = env.NO_PROXY || env.no_proxy;
  if (isBypassedByNoProxy(targetUrl.hostname, targetPort, noProxy)) {
    return { kind: 'direct' };
  }

  let proxyUrl: URL;
  try {
    proxyUrl = new URL(rawProxy);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  if (
    (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') ||
    !proxyUrl.hostname
  ) {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  // Validate percent-encoded credentials up front so malformed escapes (e.g.
  // literal `%` in password) return structured `proxy_config_invalid` instead
  // of throwing URIError outside the promise!
  try {
    if (proxyUrl.username) decodeURIComponent(proxyUrl.username);
    if (proxyUrl.password) decodeURIComponent(proxyUrl.password);
  } catch {
    return { kind: 'invalid', reason: 'proxy_config_invalid' };
  }
  return { kind: 'proxy', url: proxyUrl };
}

export function buildApnsPoolKey(
  origin: string,
  proxyUrl: URL | null,
  config: ApnsPoolDirectConfig,
): string {
  const keyFingerprint = sha256Short(config.keyPem);
  if (!proxyUrl) {
    return `${origin}|direct|direct|${config.teamId}|${config.keyId}|${keyFingerprint}`;
  }
  const proxyProto = proxyUrl.protocol.replace(/:$/, '');
  const proxyPort = proxyUrl.port
    ? Number(proxyUrl.port)
    : proxyUrl.protocol === 'https:'
      ? 443
      : 80;
  let user = '';
  let pass = '';
  try {
    user = proxyUrl.username ? decodeURIComponent(proxyUrl.username) : '';
    pass = proxyUrl.password ? decodeURIComponent(proxyUrl.password) : '';
  } catch {
    user = proxyUrl.username;
    pass = proxyUrl.password;
  }
  const proxyCredHash = sha256Short(`${user}\0${pass}`);
  return `${origin}|${proxyProto}://${proxyUrl.hostname}:${proxyPort}|${proxyCredHash}|${config.teamId}|${config.keyId}|${keyFingerprint}`;
}

/**
 * Open an HTTP CONNECT tunnel through an HTTP/HTTPS proxy with zero credential
 * or header leakage in thrown errors.
 */
export function openSanitizedConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
  onRegisterCancel?: (cancel: () => void) => void,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const proxyPort = proxyUrl.port
      ? Number(proxyUrl.port)
      : proxyUrl.protocol === 'https:'
        ? 443
        : 80;
    const socket: net.Socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyUrl.hostname,
            port: proxyPort,
            servername: proxyUrl.hostname,
          })
        : net.connect({ host: proxyUrl.hostname, port: proxyPort });

    let settled = false;
    let buf = '';
    const cleanupListeners = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      clearTimeout(timer);
    };
    const fail = (reason: string) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket.destroy();
      reject(new Error(reason));
    };
    onRegisterCancel?.(() => fail('pool_closed'));
    const timer = setTimeout(() => {
      fail('proxy_connect_timeout');
    }, timeoutMs);
    timer.unref?.();

    const onError = () => fail('proxy_connect_transport_error');
    const onClose = () => fail('proxy_connect_closed');
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      if (buf.length > 16_384) {
        fail('proxy_connect_header_too_large');
        return;
      }
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const statusLine = buf.slice(0, buf.indexOf('\r\n'));
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/i.exec(statusLine);
      const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
      if (statusCode !== 200) {
        // Strictly sanitized error: statusCode only, never statusLine/URL/headers.
        fail(`proxy_connect_rejected(${statusCode})`);
        return;
      }
      settled = true;
      cleanupListeners();
      const extraBytes = buf.slice(headerEnd + 4);
      if (extraBytes.length > 0) {
        socket.unshift(Buffer.from(extraBytes, 'latin1'));
      }
      resolve(socket);
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);

    const connectEvent =
      proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect';
    socket.once(connectEvent, () => {
      const headers = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
      ];
      if (proxyUrl.username || proxyUrl.password) {
        const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
        headers.push(
          `Proxy-Authorization: Basic ${Buffer.from(creds, 'utf8').toString('base64')}`,
        );
      }
      socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    });
  });
}

export function parseRetryAfterMs(
  rawHeader: string | string[] | undefined,
  nowMs: number,
): number | undefined {
  const val = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const secs = Number.parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs >= 0 ? secs * 1000 : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return undefined;
}

// ─── Cross-restart Rolling 20m JWT Lease Manager (RFC-0002 §2.1(4)) ─────

export function createSqliteJwtPersistence(
  getDb: () => SqliteDatabase | null = getApnsLiveActivityDatabase,
): ApnsJwtPersistence {
  return {
    readLease(key: string): ApnsJwtLeaseRecord | null {
      const db = getDb();
      if (!db) return null;
      try {
        const row = db
          .prepare('SELECT value FROM router_state WHERE key = ?')
          .get(key) as { value: string } | undefined;
        if (!row?.value) return null;
        const parsed = JSON.parse(row.value) as Partial<ApnsJwtLeaseRecord>;
        if (
          typeof parsed.lastIssuedAtSec !== 'number' ||
          typeof parsed.nextAllowedIssueAtSec !== 'number'
        ) {
          return null;
        }
        return {
          lastIssuedAtSec: parsed.lastIssuedAtSec,
          nextAllowedIssueAtSec: parsed.nextAllowedIssueAtSec,
          cooldownUntilSec:
            typeof parsed.cooldownUntilSec === 'number'
              ? parsed.cooldownUntilSec
              : null,
          lastBootReissueAtSec:
            typeof parsed.lastBootReissueAtSec === 'number'
              ? parsed.lastBootReissueAtSec
              : null,
        };
      } catch {
        return null;
      }
    },
    writeLease(key: string, lease: ApnsJwtLeaseRecord): void {
      const db = getDb();
      if (!db) return;
      db.prepare(
        'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
      ).run(key, JSON.stringify(lease));
    },
    runImmediate<T>(fn: () => T): T {
      const db = getDb();
      if (!db) return fn();
      return db.transaction(fn).immediate();
    },
  };
}

interface CachedJwtEntry {
  token: string;
  issuedAtSec: number;
  generation: number;
  cacheKey: string;
}

export class ApnsJwtLeaseManager {
  private readonly cache = new Map<string, CachedJwtEntry>();
  private readonly cooldowns = new Map<string, number>();
  private generationCounter = 0;

  constructor(
    private readonly persistence: ApnsJwtPersistence = createSqliteJwtPersistence(),
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private cacheKeyOf(config: ApnsPoolDirectConfig): string {
    return `${config.teamId}:${config.keyId}:${sha256Short(config.keyPem)}`;
  }

  private leaseKeyOf(cacheKey: string): string {
    return `apns_jwt_lease:${cacheKey}`;
  }

  private mintRawJwt(
    config: ApnsPoolDirectConfig,
    issuedAtSec: number,
  ): string {
    const header = base64Url(
      JSON.stringify({ alg: 'ES256', kid: config.keyId, typ: 'JWT' }),
    );
    const claims = base64Url(
      JSON.stringify({ iss: config.teamId, iat: issuedAtSec }),
    );
    const signingInput = `${header}.${claims}`;
    const signature = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
      key: config.keyPem,
      dsaEncoding: 'ieee-p1363',
    });
    return `${signingInput}.${base64Url(signature)}`;
  }

  acquireToken(
    config: ApnsPoolDirectConfig,
    options?: { forceRefreshAfterGeneration?: number },
  ):
    | { ok: true; token: string; generation: number; issuedAtSec: number }
    | { ok: false; reason: string; retryAfterMs?: number } {
    const cacheKey = this.cacheKeyOf(config);
    const leaseKey = this.leaseKeyOf(cacheKey);
    const nowSec = Math.floor(this.nowMs() / 1000);
    const runTx = this.persistence.runImmediate
      ? <T>(fn: () => T) => this.persistence.runImmediate!(fn)
      : <T>(fn: () => T) => fn();

    let pendingEntryToPublish: CachedJwtEntry | null = null;
    const txResult = runTx(() => {
      const persisted = this.persistence.readLease(leaseKey);
      const mem = this.cache.get(cacheKey);

      const effectiveCooldown = Math.max(
        this.cooldowns.get(cacheKey) ?? 0,
        persisted?.cooldownUntilSec ?? 0,
      );
      if (effectiveCooldown > nowSec) {
        return {
          ok: false as const,
          reason: 'jwt_cooldown_active',
          retryAfterMs: (effectiveCooldown - nowSec) * 1000,
        };
      }

      // Wall-clock rollback detection against persisted or in-memory lastIssuedAtSec.
      const lastIssuedRef = Math.max(
        persisted?.lastIssuedAtSec ?? -1,
        mem?.issuedAtSec ?? -1,
      );
      if (lastIssuedRef > 0 && nowSec < lastIssuedRef) {
        logger.error(
          { keyId: config.keyId, teamId: config.teamId },
          'APNs JWT wall-clock rollback detected; refusing rapid token reissue',
        );
        // If we already hold a live in-memory token and it isn't explicitly rejected, reuse it.
        if (mem && options?.forceRefreshAfterGeneration === undefined) {
          return {
            ok: true as const,
            token: mem.token,
            generation: mem.generation,
            issuedAtSec: mem.issuedAtSec,
          };
        }
        return { ok: false as const, reason: 'jwt_clock_rollback' };
      }

      // Concurrent 403 ExpiredProviderToken: if another request already rotated past failedGeneration, reuse!
      if (
        mem &&
        options?.forceRefreshAfterGeneration !== undefined &&
        mem.generation > options.forceRefreshAfterGeneration
      ) {
        return {
          ok: true as const,
          token: mem.token,
          generation: mem.generation,
          issuedAtSec: mem.issuedAtSec,
        };
      }

      // Normal in-memory reuse within 50m TTL (unless forced refresh requested).
      if (
        mem &&
        options?.forceRefreshAfterGeneration === undefined &&
        nowSec - mem.issuedAtSec < JWT_TTL_SECONDS
      ) {
        return {
          ok: true as const,
          token: mem.token,
          generation: mem.generation,
          issuedAtSec: mem.issuedAtSec,
        };
      }

      // Forced refresh in-process still obeys strict 20m minimum rotation interval.
      if (mem && nowSec - mem.issuedAtSec < JWT_MIN_ROTATION_SECONDS) {
        return {
          ok: false as const,
          reason: 'jwt_rotation_throttled',
          retryAfterMs:
            (mem.issuedAtSec + JWT_MIN_ROTATION_SECONDS - nowSec) * 1000,
        };
      }

      // Enforce persisted rolling 20m lease for ALL managers (both warm and cold).
      // Only a cold manager (`!mem`) may consume the single rolling 1200s
      // emergency cold-boot mint; warm managers (including draining rollout
      // processes whose 50m local TTL expired) must obey `nextAllowedIssueAtSec`!
      let nextBootReissueAtSec = persisted?.lastBootReissueAtSec ?? null;
      if (persisted && nowSec < persisted.nextAllowedIssueAtSec) {
        if (mem) {
          return {
            ok: false as const,
            reason: 'jwt_rotation_throttled',
            retryAfterMs:
              Math.max(1, persisted.nextAllowedIssueAtSec - nowSec) * 1000,
          };
        }
        const bootWindowElapsed =
          persisted.lastBootReissueAtSec === null ||
          nowSec - persisted.lastBootReissueAtSec >= JWT_MIN_ROTATION_SECONDS;
        if (!bootWindowElapsed) {
          const waitSec = Math.max(
            1,
            Math.min(
              persisted.nextAllowedIssueAtSec - nowSec,
              persisted.lastBootReissueAtSec! +
                JWT_MIN_ROTATION_SECONDS -
                nowSec,
            ),
          );
          return {
            ok: false as const,
            reason: 'jwt_boot_reissue_throttled',
            retryAfterMs: waitSec * 1000,
          };
        }
        // Single emergency cold-boot mint allowed within rolling 1200s window.
        nextBootReissueAtSec = nowSec;
      }

      // Persist lease BEFORE sending any push (never persist plaintext JWT!).
      const nextLease: ApnsJwtLeaseRecord = {
        lastIssuedAtSec: nowSec,
        nextAllowedIssueAtSec: nowSec + JWT_MIN_ROTATION_SECONDS,
        cooldownUntilSec: null,
        lastBootReissueAtSec: nextBootReissueAtSec,
      };
      this.persistence.writeLease(leaseKey, nextLease);

      const token = this.mintRawJwt(config, nowSec);
      const nextGen = this.generationCounter + 1;
      pendingEntryToPublish = {
        token,
        issuedAtSec: nowSec,
        generation: nextGen,
        cacheKey,
      };
      return {
        ok: true as const,
        token,
        generation: nextGen,
        issuedAtSec: nowSec,
      };
    });

    // Publish cache entry strictly AFTER SQLite lease transaction commits!
    if (pendingEntryToPublish) {
      this.generationCounter = (
        pendingEntryToPublish as CachedJwtEntry
      ).generation;
      this.cache.set(cacheKey, pendingEntryToPublish);
      this.cooldowns.delete(cacheKey);
    }
    return txResult;
  }

  recordTooManyProviderTokenUpdates(
    config: ApnsPoolDirectConfig,
    issuedAtSec: number,
  ): number {
    const cacheKey = this.cacheKeyOf(config);
    const leaseKey = this.leaseKeyOf(cacheKey);
    const nowSec = Math.floor(this.nowMs() / 1000);
    let effectiveCooldownUntilSec = Math.max(
      this.cooldowns.get(cacheKey) ?? 0,
      nowSec + JWT_429_MIN_COOLDOWN_SECONDS,
      issuedAtSec + JWT_MIN_ROTATION_SECONDS,
    );
    this.cooldowns.set(cacheKey, effectiveCooldownUntilSec);
    try {
      const runTx = this.persistence.runImmediate
        ? <T>(fn: () => T) => this.persistence.runImmediate!(fn)
        : <T>(fn: () => T) => fn();
      runTx(() => {
        const existing = this.persistence.readLease(leaseKey);
        effectiveCooldownUntilSec = Math.max(
          effectiveCooldownUntilSec,
          existing?.cooldownUntilSec ?? 0,
        );
        this.persistence.writeLease(leaseKey, {
          lastIssuedAtSec: existing?.lastIssuedAtSec ?? issuedAtSec,
          nextAllowedIssueAtSec: Math.max(
            existing?.nextAllowedIssueAtSec ??
              issuedAtSec + JWT_MIN_ROTATION_SECONDS,
            effectiveCooldownUntilSec,
          ),
          cooldownUntilSec: effectiveCooldownUntilSec,
          lastBootReissueAtSec: existing?.lastBootReissueAtSec ?? null,
        });
      });
      this.cooldowns.set(cacheKey, effectiveCooldownUntilSec);
    } catch {
      logger.warn(
        { keyId: config.keyId, teamId: config.teamId },
        'APNs JWT cooldown persistence failed; in-memory cooldown remains active',
      );
    }
    return Math.max(0, effectiveCooldownUntilSec - nowSec) * 1000;
  }

  clearMemoryCacheForTests(): void {
    this.cache.clear();
    this.cooldowns.clear();
  }
}

// ─── BadDeviceToken 5-Minute Rolling Circuit Breaker ────────────────────

export class BadDeviceTokenCircuitBreaker {
  private readonly samples: Array<{ atMs: number; bad: boolean }> = [];

  record(isBadDeviceToken: boolean, nowMs = Date.now()): void {
    this.prune(nowMs);
    this.samples.push({ atMs: nowMs, bad: isBadDeviceToken });
  }

  isOpen(nowMs = Date.now()): boolean {
    this.prune(nowMs);
    if (this.samples.length < BAD_TOKEN_MIN_SAMPLES) return false;
    let badCount = 0;
    for (const s of this.samples) {
      if (s.bad) badCount += 1;
    }
    return badCount / this.samples.length > BAD_TOKEN_RATE_THRESHOLD;
  }

  getStats(nowMs = Date.now()): {
    sampleCount: number;
    badCount: number;
    rate: number;
    open: boolean;
  } {
    this.prune(nowMs);
    const sampleCount = this.samples.length;
    let badCount = 0;
    for (const s of this.samples) {
      if (s.bad) badCount += 1;
    }
    const rate = sampleCount > 0 ? badCount / sampleCount : 0;
    return {
      sampleCount,
      badCount,
      rate,
      open:
        sampleCount >= BAD_TOKEN_MIN_SAMPLES && rate > BAD_TOKEN_RATE_THRESHOLD,
    };
  }

  reset(): void {
    this.samples.length = 0;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - BAD_TOKEN_WINDOW_MS;
    while (this.samples.length > 0 && this.samples[0]!.atMs < cutoff) {
      this.samples.shift();
    }
  }
}

// ─── Pooled HTTP/2 Session & DRR Scheduler ──────────────────────────────

interface PooledSession {
  poolKey: string;
  generation: number;
  session: http2.ClientHttp2Session;
  tunnelSocket: net.Socket | null;
  remoteMaxConcurrentStreams: number | null;
  hasCompletedFirstAuth: boolean;
  inFlight: number;
  draining: boolean;
  closed: boolean;
  lastActivityAtMs: number;
  pingPromise: Promise<boolean> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeStreams: Map<
    http2.ClientHttp2Stream,
    { onGoaway: (lastStreamID: number) => void }
  >;
}

interface PoolSlot {
  poolKey: string;
  origin: string;
  proxyUrl: URL | null;
  activeSession: PooledSession | null;
  connectPromise: Promise<PooledSession> | null;
  drainingSessions: Set<PooledSession>;
  /** Synchronously reserved in-flight count (including connecting attempts). */
  reservedInFlight: number;
  /** Retry-After cooldown deadline (ms) for 429/500/503 responses on this poolKey. */
  cooldownUntilMs: number;
  cooldownTimer: ReturnType<typeof setTimeout> | null;
}

interface QueuedEntry {
  request: ApnsPoolRequest;
  poolKey: string;
  proxyUrl: URL | null;
  priorityClass: ApnsPriorityClass;
  enqueuedAtMs: number;
  deadlineAtMs: number;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  retriedUnsent: boolean;
  forcedJwtRefreshGen?: number;
  activeAttempt: {
    isWritten: () => boolean;
    cancel: () => void;
    attemptStartedAtMs: number;
  } | null;
  resolve: (result: ApnsPoolSendResult) => void;
}

export class ApnsHttp2Pool {
  private readonly configuredLocalLimit: number;
  private readonly maxPoolCapacity: number;
  private readonly logicalDeadlineMs: number;
  private readonly idlePingThresholdMs: number;
  private readonly pingTimeoutMs: number;
  private readonly idleCloseMs: number;
  private readonly agingEnabled: boolean;
  private readonly agingThresholdMs: number;
  private readonly nowMs: () => number;
  private readonly connectFactory?: ApnsHttp2PoolOptions['connectFactory'];

  readonly jwtManager: ApnsJwtLeaseManager;
  readonly badTokenBreaker = new BadDeviceTokenCircuitBreaker();

  private readonly slots = new Map<string, PoolSlot>();
  private readonly queues: Record<ApnsPriorityClass, QueuedEntry[]> = {
    P0: [],
    P1: [],
    P2: [],
    P3: [],
  };
  private readonly deficit: Record<ApnsPriorityClass, number> = {
    P0: 0,
    P1: 0,
    P2: 0,
    P3: 0,
  };
  private cursor = 0;
  private needCredit = true;

  private nextSessionGeneration = 0;
  private totalInFlight = 0;
  private backoffWaiting = 0;
  private closed = false;
  private pumpScheduled = false;
  private readonly pendingConnectCancels = new Set<() => void>();

  constructor(options: ApnsHttp2PoolOptions = {}) {
    this.configuredLocalLimit =
      options.configuredLocalLimit ?? DEFAULT_LOCAL_CONCURRENCY_LIMIT;
    this.maxPoolCapacity = options.maxPoolCapacity ?? DEFAULT_MAX_POOL_CAPACITY;
    this.logicalDeadlineMs =
      options.logicalDeadlineMs ?? DEFAULT_LOGICAL_DEADLINE_MS;
    this.idlePingThresholdMs =
      options.idlePingThresholdMs ?? DEFAULT_IDLE_PING_THRESHOLD_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
    this.agingEnabled = options.agingEnabled ?? true;
    this.agingThresholdMs =
      options.agingThresholdMs ?? DEFAULT_AGING_THRESHOLD_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.connectFactory = options.connectFactory;
    this.jwtManager = new ApnsJwtLeaseManager(
      options.jwtPersistence,
      this.nowMs,
    );
  }

  getMetrics(): {
    totalInFlight: number;
    queued: number;
    backoffWaiting: number;
    activeSlots: number;
    drainingSessions: number;
  } {
    let drainingSessions = 0;
    for (const slot of this.slots.values()) {
      drainingSessions += slot.drainingSessions.size;
    }
    return {
      totalInFlight: this.totalInFlight,
      queued: this.totalQueuedCount(),
      backoffWaiting: this.backoffWaiting,
      activeSlots: this.slots.size,
      drainingSessions,
    };
  }

  private totalQueuedCount(): number {
    return (
      this.queues.P0.length +
      this.queues.P1.length +
      this.queues.P2.length +
      this.queues.P3.length
    );
  }

  private emergencyReserve(): number {
    return Math.max(16, Math.floor(this.maxPoolCapacity * 0.2));
  }

  private effectiveSessionLimit(pooled: PooledSession): number {
    const remoteMax =
      pooled.remoteMaxConcurrentStreams ?? this.configuredLocalLimit;
    const baseLimit = Math.min(
      this.configuredLocalLimit,
      Math.max(0, remoteMax),
    );
    return !pooled.hasCompletedFirstAuth ? Math.min(1, baseLimit) : baseLimit;
  }

  private globalAvailableSlots(): number {
    // Global in-flight cap includes both active and draining sessions!
    return Math.max(0, this.configuredLocalLimit - this.totalInFlight);
  }

  send(request: ApnsPoolRequest): Promise<ApnsPoolSendResult> {
    const attemptStartedAtMs = this.nowMs();
    if (this.closed) {
      return Promise.resolve({
        ok: false,
        deliveryState: 'not_sent',
        reason: 'pool_closed',
        attemptStartedAtMs,
      });
    }

    const proxyRes = resolveApnsProxyStrict(request.origin, request.env);
    if (proxyRes.kind === 'invalid') {
      return Promise.resolve({
        ok: false,
        deliveryState: 'not_sent',
        reason: proxyRes.reason,
        attemptStartedAtMs,
      });
    }
    const proxyUrl = proxyRes.kind === 'proxy' ? proxyRes.url : null;
    const poolKey = buildApnsPoolKey(request.origin, proxyUrl, request.config);

    // P3 coalescing: locate any existing queued P3 entry with the same
    // coalesceKey (including aged P3 entries already promoted into queues.P1).
    // Replacing an existing queued entry is capacity-neutral, so do NOT evict
    // the old entry until after admission succeeds!
    let coalesceTarget: { queue: QueuedEntry[]; idx: number } | null = null;
    if (request.priorityClass === 'P3' && request.coalesceKey) {
      for (const q of [this.queues.P3, this.queues.P1]) {
        const idx = q.findIndex(
          (e) =>
            !e.settled &&
            e.request.priorityClass === 'P3' &&
            e.poolKey === poolKey &&
            e.request.coalesceKey === request.coalesceKey,
        );
        if (idx !== -1) {
          coalesceTarget = { queue: q, idx };
          break;
        }
      }
    }

    // Capacity check with 20% emergency reserve for P0/P1.
    // A coalesced P3 replacement frees 1 slot as it admits 1 slot (net 0).
    const used =
      this.totalInFlight + this.totalQueuedCount() + this.backoffWaiting;
    const isEmergency =
      request.priorityClass === 'P0' || request.priorityClass === 'P1';
    const limitForClass = isEmergency
      ? this.maxPoolCapacity
      : Math.max(0, this.maxPoolCapacity - this.emergencyReserve());
    if (coalesceTarget === null && used >= limitForClass) {
      return Promise.resolve({
        ok: false,
        deliveryState: 'not_sent',
        reason: 'queue_full',
        attemptStartedAtMs,
      });
    }

    if (coalesceTarget !== null) {
      const replaced = coalesceTarget.queue.splice(coalesceTarget.idx, 1)[0]!;
      this.settleEntry(replaced, {
        ok: false,
        deliveryState: 'superseded',
        reason: 'coalesced',
        attemptStartedAtMs: replaced.enqueuedAtMs,
      });
    }

    return new Promise<ApnsPoolSendResult>((resolve) => {
      const entry: QueuedEntry = {
        request,
        poolKey,
        proxyUrl,
        priorityClass: request.priorityClass,
        enqueuedAtMs: attemptStartedAtMs,
        deadlineAtMs: attemptStartedAtMs + this.logicalDeadlineMs,
        deadlineTimer: null,
        settled: false,
        retriedUnsent: false,
        activeAttempt: null,
        resolve,
      };
      entry.deadlineTimer = setTimeout(() => {
        if (entry.settled) return;
        this.removeQueuedEntry(entry);
        const attempt = entry.activeAttempt;
        const written = attempt?.isWritten() ?? false;
        attempt?.cancel();
        this.settleEntry(entry, {
          ok: false,
          deliveryState: written ? 'unknown' : 'not_sent',
          reason: written
            ? 'logical_deadline_after_write'
            : 'logical_deadline_exceeded',
          attemptStartedAtMs: attempt?.attemptStartedAtMs ?? entry.enqueuedAtMs,
        });
      }, this.logicalDeadlineMs);
      entry.deadlineTimer.unref?.();

      this.queues[request.priorityClass].push(entry);
      this.schedulePump();
    });
  }

  private removeQueuedEntry(target: QueuedEntry): void {
    for (const q of PRIORITY_ORDER) {
      const arr = this.queues[q];
      const idx = arr.indexOf(target);
      if (idx !== -1) {
        arr.splice(idx, 1);
        return;
      }
    }
  }

  private settleEntry(entry: QueuedEntry, result: ApnsPoolSendResult): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.deadlineTimer) {
      clearTimeout(entry.deadlineTimer);
      entry.deadlineTimer = null;
    }
    entry.resolve(result);
  }

  private schedulePump(): void {
    if (this.closed || this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pumpScheduler();
    });
  }

  private applyAging(nowMs: number): void {
    if (!this.agingEnabled) return;
    for (const q of ['P2', 'P3'] as const) {
      const list = this.queues[q];
      while (
        list.length > 0 &&
        nowMs - list[0]!.enqueuedAtMs >= this.agingThresholdMs
      ) {
        const promoted = list.shift()!;
        if (!promoted.settled) {
          this.queues.P1.push(promoted);
        }
      }
    }
  }

  private isPoolKeyAtSessionCap(poolKey: string): boolean {
    const slot = this.slots.get(poolKey);
    if (!slot) return false;
    if (slot.cooldownUntilMs > this.nowMs()) {
      return true;
    }
    if (
      slot.activeSession &&
      !slot.activeSession.closed &&
      !slot.activeSession.draining
    ) {
      const sessionLimit = this.effectiveSessionLimit(slot.activeSession);
      return (
        slot.activeSession.inFlight + slot.reservedInFlight >= sessionLimit
      );
    }
    // Cold or connecting slot (even while GOAWAY draining sessions exist on
    // older generations!): cap pending replacement reservations to 1 so a
    // draining session never blocks opening a replacement connection while
    // still counting against `this.totalInFlight`.
    return slot.reservedInFlight >= 1;
  }

  private applySlotRetryAfter(slot: PoolSlot, retryAfterMs: number): void {
    const delayMs = Math.max(0, Math.trunc(retryAfterMs));
    if (delayMs <= 0) return;
    const until = this.nowMs() + delayMs;
    if (until <= slot.cooldownUntilMs) return;
    slot.cooldownUntilMs = until;
    const scheduleChunk = () => {
      if (slot.cooldownTimer) {
        clearTimeout(slot.cooldownTimer);
        slot.cooldownTimer = null;
      }
      if (this.closed) return;
      const remaining = slot.cooldownUntilMs - this.nowMs();
      if (remaining <= 0) {
        this.schedulePump();
        return;
      }
      // Honor full Retry-After (even > 5m) using Node's max safe setTimeout chunk.
      const chunkMs = Math.min(remaining, 2_147_483_647);
      slot.cooldownTimer = setTimeout(() => {
        slot.cooldownTimer = null;
        scheduleChunk();
      }, chunkMs);
      slot.cooldownTimer.unref?.();
    };
    scheduleChunk();
  }

  private findEligibleIndexInQueue(q: ApnsPriorityClass): number {
    const list = this.queues[q];
    const seenBlockedKeys = new Set<string>();
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      if (item.settled) continue;
      if (seenBlockedKeys.has(item.poolKey)) continue;
      if (this.isPoolKeyAtSessionCap(item.poolKey)) {
        seenBlockedKeys.add(item.poolKey);
        continue;
      }
      return i;
    }
    return -1;
  }

  private hasAnyOtherQueueEligible(excludeQueue: ApnsPriorityClass): boolean {
    for (const other of PRIORITY_ORDER) {
      if (other === excludeQueue) continue;
      if (this.findEligibleIndexInQueue(other) !== -1) return true;
    }
    return false;
  }

  /**
   * Exact DRR 4:2:1:1 scheduler (RFC-0002 §2.1(2)).
   * Synchronously reserves per-slot capacity before charging DRR credits and
   * preserves `cursor` + `needCredit = false` whenever all queues are blocked
   * on global or per-session caps (yielding strict 4:2:1:1 even when local=100
   * and remoteMax=1), while advancing to unrelated non-capped poolKeys so a
   * blocked sandbox session never starves production traffic.
   */
  private pumpScheduler(): void {
    if (this.closed) return;
    const nowMs = this.nowMs();
    this.applyAging(nowMs);

    let visitedNoProgress = 0;
    while (this.globalAvailableSlots() > 0 && this.totalQueuedCount() > 0) {
      const q = PRIORITY_ORDER[this.cursor]!;
      const list = this.queues[q];

      // Prune any already-settled entries at the head.
      while (list.length > 0 && list[0]!.settled) {
        list.shift();
      }

      if (list.length === 0) {
        this.deficit[q] = 0;
        this.cursor = (this.cursor + 1) % 4;
        this.needCredit = true;
        visitedNoProgress += 1;
        if (visitedNoProgress >= 4) break;
        continue;
      }

      const firstEligible = this.findEligibleIndexInQueue(q);
      if (firstEligible === -1) {
        if (!this.hasAnyOtherQueueEligible(q)) {
          // Every remaining queue is capped on per-session capacity:
          // preserve cursor & needCredit so DRR resumes cleanly when a slot frees!
          break;
        }
        this.cursor = (this.cursor + 1) % 4;
        this.needCredit = true;
        visitedNoProgress += 1;
        if (visitedNoProgress >= 4) break;
        continue;
      }

      if (this.needCredit) {
        this.deficit[q] = Math.min(
          this.deficit[q] + DRR_QUANTUM[q],
          2 * DRR_QUANTUM[q],
        );
        this.needCredit = false;
      }

      let dispatchedInQueue = 0;
      while (
        this.deficit[q] >= 1 &&
        this.globalAvailableSlots() > 0 &&
        list.length > 0
      ) {
        const idx = this.findEligibleIndexInQueue(q);
        if (idx === -1) break;
        const [entry] = list.splice(idx, 1);
        if (!entry || entry.settled) continue;
        this.deficit[q] -= 1;
        dispatchedInQueue += 1;
        this.dispatchEntry(entry);
      }

      if (dispatchedInQueue > 0) {
        visitedNoProgress = 0;
      } else {
        visitedNoProgress += 1;
      }

      if (list.length === 0) {
        this.deficit[q] = 0;
        this.cursor = (this.cursor + 1) % 4;
        this.needCredit = true;
      } else if (this.deficit[q] < 1) {
        this.cursor = (this.cursor + 1) % 4;
        this.needCredit = true;
      } else if (
        this.globalAvailableSlots() === 0 ||
        !this.hasAnyOtherQueueEligible(q)
      ) {
        // Global slots exhausted or every remaining queue is at session cap:
        // preserve cursor & needCredit = false so next wakeup continues draining
        // remaining deficit without ever double-adding quantum!
        break;
      } else {
        // Another queue has eligible work for an unrelated poolKey: serve it!
        this.cursor = (this.cursor + 1) % 4;
        this.needCredit = true;
        if (visitedNoProgress >= 4) break;
      }
    }
  }

  private getOrCreateSlot(entry: QueuedEntry): PoolSlot {
    let slot = this.slots.get(entry.poolKey);
    if (!slot) {
      slot = {
        poolKey: entry.poolKey,
        origin: entry.request.origin,
        proxyUrl: entry.proxyUrl,
        activeSession: null,
        connectPromise: null,
        drainingSessions: new Set(),
        reservedInFlight: 0,
        cooldownUntilMs: 0,
        cooldownTimer: null,
      };
      this.slots.set(entry.poolKey, slot);
    }
    return slot;
  }

  private async ensureSession(
    slot: PoolSlot,
    remainingMs: number,
  ): Promise<PooledSession> {
    if (
      slot.activeSession &&
      !slot.activeSession.closed &&
      !slot.activeSession.draining &&
      !slot.activeSession.session.destroyed &&
      !slot.activeSession.session.closed
    ) {
      const existing = slot.activeSession;
      const idleMs = this.nowMs() - existing.lastActivityAtMs;
      if (idleMs > this.idlePingThresholdMs) {
        const alive = await this.pingSession(slot, existing);
        if (alive && !existing.closed && !existing.draining) {
          return existing;
        }
      } else {
        return existing;
      }
    }

    if (slot.connectPromise) {
      return slot.connectPromise;
    }

    const connectPromise = this.createSession(
      slot,
      Math.max(1000, remainingMs),
    );
    slot.connectPromise = connectPromise;
    try {
      const created = await connectPromise;
      return created;
    } finally {
      if (slot.connectPromise === connectPromise) {
        slot.connectPromise = null;
      }
    }
  }

  private pingSession(slot: PoolSlot, pooled: PooledSession): Promise<boolean> {
    if (pooled.pingPromise) return pooled.pingPromise;
    const generation = pooled.generation;
    const p = new Promise<boolean>((resolve) => {
      if (pooled.closed || pooled.session.destroyed || pooled.session.closed) {
        resolve(false);
        return;
      }
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok) {
          this.destroySession(slot, pooled, generation);
        } else {
          pooled.lastActivityAtMs = this.nowMs();
        }
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), this.pingTimeoutMs);
      timer.unref?.();
      try {
        pooled.session.ping((err) => {
          finish(!err);
        });
      } catch {
        finish(false);
      }
    }).finally(() => {
      pooled.pingPromise = null;
    });
    pooled.pingPromise = p;
    return p;
  }

  private async createSession(
    slot: PoolSlot,
    timeoutMs: number,
  ): Promise<PooledSession> {
    if (this.closed) {
      throw new Error('pool_closed');
    }
    let h2Session: http2.ClientHttp2Session;
    let tunnelSocket: net.Socket | null = null;
    let abortPendingSocket: (() => void) | null = null;
    const registerCancel = (fn: () => void) => {
      if (abortPendingSocket)
        this.pendingConnectCancels.delete(abortPendingSocket);
      abortPendingSocket = fn;
      this.pendingConnectCancels.add(fn);
    };

    try {
      if (this.connectFactory) {
        const built = await this.connectFactory({
          origin: slot.origin,
          proxyUrl: slot.proxyUrl,
          timeoutMs,
        });
        h2Session = built.session;
        tunnelSocket = built.tunnelSocket ?? null;
      } else {
        const parsedOrigin = new URL(slot.origin);
        const targetPort = parsedOrigin.port ? Number(parsedOrigin.port) : 443;
        if (slot.proxyUrl) {
          tunnelSocket = await openSanitizedConnectTunnel(
            slot.proxyUrl,
            parsedOrigin.hostname,
            targetPort,
            timeoutMs,
            registerCancel,
          );
          if (this.closed) {
            tunnelSocket.destroy();
            throw new Error('pool_closed');
          }
          const tlsSocket = await new Promise<tls.TLSSocket>(
            (resolve, reject) => {
              let settled = false;
              const sock = tls.connect({
                socket: tunnelSocket!,
                servername: parsedOrigin.hostname,
                ALPNProtocols: ['h2'],
              });
              const cancel = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                sock.destroy();
                tunnelSocket?.destroy();
                reject(new Error('pool_closed'));
              };
              registerCancel(cancel);
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                sock.destroy();
                tunnelSocket?.destroy();
                reject(new Error('tls_handshake_timeout'));
              }, timeoutMs);
              timer.unref?.();
              sock.once('secureConnect', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (sock.alpnProtocol !== 'h2') {
                  sock.destroy();
                  tunnelSocket?.destroy();
                  reject(new Error('tls_alpn_not_h2'));
                  return;
                }
                resolve(sock);
              });
              sock.once('error', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                sock.destroy();
                tunnelSocket?.destroy();
                reject(new Error('tls_handshake_failed'));
              });
            },
          );
          h2Session = http2.connect(slot.origin, {
            createConnection: () => tlsSocket,
          });
        } else {
          // Await actual TCP+TLS+ALPN 'h2' connect BEFORE returning session so
          // `beforeWrite` never runs while `session.connecting` is true!
          h2Session = await new Promise<http2.ClientHttp2Session>(
            (resolve, reject) => {
              let settled = false;
              const sess = http2.connect(slot.origin, {
                ALPNProtocols: ['h2'],
              });
              const cleanup = () => {
                clearTimeout(timer);
                sess.off('connect', onConnect);
                sess.off('error', onError);
                sess.off('close', onClose);
              };
              const failConnect = (reason: string) => {
                if (settled) return;
                settled = true;
                cleanup();
                try {
                  sess.destroy();
                } catch {
                  /* ignore */
                }
                reject(new Error(reason));
              };
              registerCancel(() => failConnect('pool_closed'));
              const timer = setTimeout(
                () => failConnect('tls_handshake_timeout'),
                timeoutMs,
              );
              timer.unref?.();
              const onConnect = (
                _session: http2.ClientHttp2Session,
                sock: net.Socket | tls.TLSSocket,
              ) => {
                if (settled) return;
                // Strictly require negotiated ALPN 'h2' on every TLS socket
                // (rejecting `alpnProtocol === false` or any non-h2 protocol!).
                const isTlsSocket =
                  sock instanceof tls.TLSSocket ||
                  typeof (sock as tls.TLSSocket).alpnProtocol !== 'undefined';
                if (
                  isTlsSocket &&
                  (sock as tls.TLSSocket).alpnProtocol !== 'h2'
                ) {
                  failConnect('tls_alpn_not_h2');
                  return;
                }
                settled = true;
                cleanup();
                resolve(sess);
              };
              const onError = () => failConnect('apns_connect_failed');
              const onClose = () => failConnect('apns_connect_closed');
              sess.once('connect', onConnect);
              sess.once('error', onError);
              sess.once('close', onClose);
            },
          );
        }
      }
    } finally {
      if (abortPendingSocket) {
        this.pendingConnectCancels.delete(abortPendingSocket);
      }
    }

    if (this.closed) {
      try {
        h2Session.destroy();
      } catch {
        /* ignore */
      }
      try {
        tunnelSocket?.destroy();
      } catch {
        /* ignore */
      }
      throw new Error('pool_closed');
    }

    this.nextSessionGeneration += 1;
    const generation = this.nextSessionGeneration;
    const pooled: PooledSession = {
      poolKey: slot.poolKey,
      generation,
      session: h2Session,
      tunnelSocket,
      remoteMaxConcurrentStreams:
        typeof h2Session.remoteSettings?.maxConcurrentStreams === 'number'
          ? h2Session.remoteSettings.maxConcurrentStreams
          : null,
      hasCompletedFirstAuth: false,
      inFlight: 0,
      draining: false,
      closed: false,
      lastActivityAtMs: this.nowMs(),
      pingPromise: null,
      idleTimer: null,
      activeStreams: new Map(),
    };

    const resetIdleTimer = () => {
      if (pooled.idleTimer) clearTimeout(pooled.idleTimer);
      if (pooled.closed || pooled.draining || pooled.inFlight > 0) return;
      pooled.idleTimer = setTimeout(() => {
        if (pooled.inFlight === 0 && !pooled.closed) {
          this.closeSessionGracefully(slot, pooled, generation);
        }
      }, this.idleCloseMs);
      pooled.idleTimer.unref?.();
    };

    h2Session.on('remoteSettings', (settings) => {
      if (typeof settings.maxConcurrentStreams === 'number') {
        pooled.remoteMaxConcurrentStreams = settings.maxConcurrentStreams;
      }
      this.schedulePump();
    });

    h2Session.on('goaway', (_errorCode, lastStreamID) => {
      this.handleGoaway(slot, pooled, generation, lastStreamID);
    });

    h2Session.on('error', () => {
      this.destroySession(slot, pooled, generation);
    });

    h2Session.on('close', () => {
      this.detachAndCleanupSession(slot, pooled, generation);
    });

    slot.activeSession = pooled;
    resetIdleTimer();
    return pooled;
  }

  private handleGoaway(
    slot: PoolSlot,
    pooled: PooledSession,
    generation: number,
    lastStreamID: number,
  ): void {
    if (pooled.closed) return;
    pooled.draining = true;
    if (slot.activeSession?.generation === generation) {
      slot.activeSession = null;
    }
    slot.drainingSessions.add(pooled);
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    for (const handlers of pooled.activeStreams.values()) {
      handlers.onGoaway(lastStreamID);
    }
    if (pooled.inFlight === 0) {
      this.closeSessionGracefully(slot, pooled, generation);
    }
    this.schedulePump();
  }

  private closeSessionGracefully(
    slot: PoolSlot,
    pooled: PooledSession,
    generation: number,
  ): void {
    if (pooled.closed) return;
    pooled.closed = true;
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    if (slot.activeSession?.generation === generation) {
      slot.activeSession = null;
    }
    slot.drainingSessions.delete(pooled);
    try {
      if (!pooled.session.closed && !pooled.session.destroyed) {
        pooled.session.close();
      }
    } catch {
      /* ignore */
    }
  }

  private destroySession(
    slot: PoolSlot,
    pooled: PooledSession,
    generation: number,
  ): void {
    pooled.closed = true;
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    if (slot.activeSession?.generation === generation) {
      slot.activeSession = null;
    }
    slot.drainingSessions.delete(pooled);
    try {
      if (!pooled.session.destroyed) {
        pooled.session.destroy();
      }
    } catch {
      /* ignore */
    }
    try {
      if (pooled.tunnelSocket && !pooled.tunnelSocket.destroyed) {
        pooled.tunnelSocket.destroy();
      }
    } catch {
      /* ignore */
    }
    this.schedulePump();
  }

  private detachAndCleanupSession(
    slot: PoolSlot,
    pooled: PooledSession,
    generation: number,
  ): void {
    pooled.closed = true;
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }
    if (slot.activeSession?.generation === generation) {
      slot.activeSession = null;
    }
    slot.drainingSessions.delete(pooled);
    this.schedulePump();
  }

  private dispatchEntry(entry: QueuedEntry): void {
    const slot = this.getOrCreateSlot(entry);
    this.totalInFlight += 1;
    slot.reservedInFlight += 1;
    let pendingReservedReleased = false;
    const releasePendingReservation = () => {
      if (pendingReservedReleased) return;
      pendingReservedReleased = true;
      slot.reservedInFlight = Math.max(0, slot.reservedInFlight - 1);
    };
    let slotReleased = false;
    const releaseGlobalSlot = () => {
      releasePendingReservation();
      if (slotReleased) return;
      slotReleased = true;
      this.totalInFlight = Math.max(0, this.totalInFlight - 1);
      this.schedulePump();
    };

    void this.executeEntry(
      entry,
      releaseGlobalSlot,
      releasePendingReservation,
      entry.forcedJwtRefreshGen,
    ).catch(() => {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: 'apns_internal_dispatch_error',
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
    });
  }

  private async executeEntry(
    entry: QueuedEntry,
    releaseGlobalSlot: () => void,
    releasePendingReservation: () => void,
    forcedJwtRefreshGen?: number,
  ): Promise<void> {
    if (this.closed || entry.settled) {
      releaseGlobalSlot();
      if (this.closed && !entry.settled) {
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'pool_closed',
          attemptStartedAtMs: entry.enqueuedAtMs,
        });
      }
      return;
    }

    if (this.nowMs() >= entry.deadlineAtMs) {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: 'logical_deadline_exceeded',
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }

    // 1. Establish / verify pooled HTTP/2 session FIRST so synchronous pre-write
    // authorization + payload reconstruction runs right before session.request()
    // with zero async gap (RFC-0002 §2.1(5)).
    const slot = this.getOrCreateSlot(entry);
    let pooled: PooledSession;
    try {
      pooled = await this.ensureSession(
        slot,
        Math.max(1000, entry.deadlineAtMs - this.nowMs()),
      );
    } catch (err) {
      releaseGlobalSlot();
      const rawReason = err instanceof Error ? err.message : 'connect_failed';
      const sanitizedReason =
        rawReason === 'pool_closed' ||
        rawReason.startsWith('proxy_') ||
        rawReason.startsWith('tls_')
          ? rawReason
          : 'apns_connect_failed';
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: sanitizedReason,
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }

    if (this.closed) {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: 'pool_closed',
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }

    if (entry.settled || pooled.closed || pooled.draining) {
      releaseGlobalSlot();
      if (
        !entry.settled &&
        !entry.retriedUnsent &&
        this.nowMs() < entry.deadlineAtMs
      ) {
        entry.retriedUnsent = true;
        this.queues[entry.priorityClass].unshift(entry);
        this.schedulePump();
      } else {
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'session_unavailable',
          attemptStartedAtMs: entry.enqueuedAtMs,
        });
      }
      return;
    }

    const sessionLimit = this.effectiveSessionLimit(pooled);
    if (pooled.inFlight >= sessionLimit) {
      releaseGlobalSlot();
      this.queues[entry.priorityClass].unshift(entry);
      return;
    }

    // 2. Acquire JWT (contained against malformed PEM / SQLite errors) right before write.
    let jwtRes: ReturnType<ApnsJwtLeaseManager['acquireToken']>;
    try {
      jwtRes = this.jwtManager.acquireToken(entry.request.config, {
        forceRefreshAfterGeneration: forcedJwtRefreshGen,
      });
    } catch {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: 'jwt_signing_error',
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }
    if (!jwtRes.ok) {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: jwtRes.reason,
        retryAfterMs: jwtRes.retryAfterMs,
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }

    // 3. Synchronous pre-write DB re-verification & payload reconstruction
    // immediately before `pooled.session.request()` on every physical attempt!
    let effectiveHeaders = { ...entry.request.headers };
    let effectiveBody = entry.request.bodyBytes;
    if (entry.request.beforeWrite) {
      let check: ReturnType<NonNullable<ApnsPoolRequest['beforeWrite']>>;
      try {
        check = entry.request.beforeWrite();
      } catch {
        releaseGlobalSlot();
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'pre_write_verification_error',
          attemptStartedAtMs: entry.enqueuedAtMs,
        });
        return;
      }
      if (check === false) {
        releaseGlobalSlot();
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'pre_write_aborted',
          attemptStartedAtMs: entry.enqueuedAtMs,
        });
        return;
      }
      if (typeof check === 'object') {
        if (!check.ok) {
          releaseGlobalSlot();
          this.settleEntry(entry, {
            ok: false,
            deliveryState: 'not_sent',
            reason: check.reason,
            attemptStartedAtMs: entry.enqueuedAtMs,
          });
          return;
        }
        if (check.headers) effectiveHeaders = { ...check.headers };
        if (check.bodyBytes) effectiveBody = check.bodyBytes;
      }
    }

    if (this.nowMs() >= entry.deadlineAtMs) {
      releaseGlobalSlot();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: 'not_sent',
        reason: 'logical_deadline_exceeded',
        attemptStartedAtMs: entry.enqueuedAtMs,
      });
      return;
    }

    // Hand reservation cleanly from `slot.reservedInFlight` to `pooled.inFlight`
    // so GOAWAY draining on `pooled` never blocks opening a replacement session!
    pooled.inFlight += 1;
    releasePendingReservation();
    if (pooled.idleTimer) {
      clearTimeout(pooled.idleTimer);
      pooled.idleTimer = null;
    }

    let attemptReleased = false;
    const releaseAttemptOnce = () => {
      if (attemptReleased) return;
      attemptReleased = true;
      entry.activeAttempt = null;
      pooled.inFlight = Math.max(0, pooled.inFlight - 1);
      pooled.lastActivityAtMs = this.nowMs();
      if (pooled.draining && pooled.inFlight === 0) {
        this.closeSessionGracefully(slot, pooled, pooled.generation);
      } else if (!pooled.closed && !pooled.draining && pooled.inFlight === 0) {
        pooled.idleTimer = setTimeout(() => {
          if (pooled.inFlight === 0 && !pooled.closed) {
            this.closeSessionGracefully(slot, pooled, pooled.generation);
          }
        }, this.idleCloseMs);
        pooled.idleTimer.unref?.();
      }
      releaseGlobalSlot();
    };

    const attemptStartedAtMs = this.nowMs();
    const requestHeaders: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': `/3/device/${entry.request.deviceToken}`,
      authorization: `bearer ${jwtRes.token}`,
      'content-type': 'application/json',
      'content-length': String(effectiveBody.length),
      ...effectiveHeaders,
    };

    let req: http2.ClientHttp2Stream;
    try {
      req = pooled.session.request(requestHeaders);
    } catch {
      releaseAttemptOnce();
      if (!entry.retriedUnsent && this.nowMs() < entry.deadlineAtMs) {
        entry.retriedUnsent = true;
        this.queues[entry.priorityClass].unshift(entry);
        this.schedulePump();
      } else {
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'stream_create_failed',
          attemptStartedAtMs,
        });
      }
      return;
    }

    let bodyWritten = false;
    let statusCode = 0;
    let responseApnsId: string | undefined;
    let retryAfterMs: number | undefined;
    let receivedResponse = false;
    let finishedStream = false;
    const chunks: Buffer[] = [];

    const isWritten = () =>
      bodyWritten ||
      (!req.pending && req.id !== undefined && req.writableFinished);

    const remainingMs = Math.max(50, entry.deadlineAtMs - this.nowMs());
    const streamTimer = setTimeout(() => {
      if (finishedStream) return;
      finishedStream = true;
      pooled.activeStreams.delete(req);
      const written = isWritten();
      try {
        req.close(http2.constants.NGHTTP2_CANCEL);
      } catch {
        /* ignore */
      }
      releaseAttemptOnce();
      this.settleEntry(entry, {
        ok: false,
        deliveryState: written ? 'unknown' : 'not_sent',
        reason: written ? 'timeout_after_write' : 'timeout',
        attemptStartedAtMs,
      });
    }, remainingMs);
    streamTimer.unref?.();

    entry.activeAttempt = {
      isWritten,
      attemptStartedAtMs,
      cancel: () => {
        if (finishedStream) return;
        finishedStream = true;
        clearTimeout(streamTimer);
        pooled.activeStreams.delete(req);
        try {
          req.close(http2.constants.NGHTTP2_CANCEL);
        } catch {
          /* ignore */
        }
        releaseAttemptOnce();
      },
    };

    const finishStream = (outcome: {
      retryUnsent?: boolean;
      retry403Jwt?: boolean;
      result?: ApnsPoolSendResult;
    }) => {
      if (finishedStream) return;
      finishedStream = true;
      clearTimeout(streamTimer);
      pooled.activeStreams.delete(req);
      releaseAttemptOnce();

      if (
        outcome.retryUnsent &&
        !entry.retriedUnsent &&
        !entry.settled &&
        this.nowMs() < entry.deadlineAtMs
      ) {
        entry.retriedUnsent = true;
        this.queues[entry.priorityClass].unshift(entry);
        this.schedulePump();
        return;
      }

      if (
        outcome.retry403Jwt &&
        !entry.retriedUnsent &&
        !this.closed &&
        !entry.settled &&
        this.nowMs() < entry.deadlineAtMs
      ) {
        entry.retriedUnsent = true;
        entry.forcedJwtRefreshGen = jwtRes.generation;
        // Re-enqueue through normal scheduler admission so slot Retry-After
        // cooldowns, remoteSettings caps, and firstAuthProbe remain enforced
        // while keeping the original logical deadline!
        this.queues[entry.priorityClass].unshift(entry);
        this.schedulePump();
        return;
      }

      if (outcome.result) {
        this.settleEntry(entry, outcome.result);
      }
    };

    pooled.activeStreams.set(req, {
      onGoaway: (lastStreamID: number) => {
        if (finishedStream) return;
        const sid = req.id;
        if (req.pending || sid === undefined || sid > lastStreamID) {
          try {
            req.close(http2.constants.NGHTTP2_CANCEL);
          } catch {
            /* ignore */
          }
          finishStream({
            retryUnsent: true,
            result: {
              ok: false,
              deliveryState: 'not_sent',
              reason: 'goaway_unprocessed_stream',
              attemptStartedAtMs,
            },
          });
        }
      },
    });

    req.on('response', (headers) => {
      receivedResponse = true;
      statusCode = Number(headers[':status'] ?? 0);
      const rawId = headers['apns-id'];
      if (typeof rawId === 'string') responseApnsId = rawId;
      retryAfterMs = parseRetryAfterMs(headers['retry-after'], this.nowMs());
    });

    req.on('data', (chunk: Buffer) => {
      if (chunks.reduce((sum, b) => sum + b.length, 0) < 4096) {
        chunks.push(chunk);
      }
    });

    req.on('frameError', () => {
      // Stream-level frameError closes only this stream, keeping session alive.
      try {
        req.close(http2.constants.NGHTTP2_PROTOCOL_ERROR);
      } catch {
        /* ignore */
      }
      finishStream({
        result: {
          ok: false,
          deliveryState: bodyWritten ? 'unknown' : 'not_sent',
          reason: 'stream_frame_error',
          attemptStartedAtMs,
        },
      });
    });

    req.on('end', () => {
      // Headerless stream end (e.g. NGHTTP2_NO_ERROR reset before response headers)
      // MUST NOT unlock first-auth or classify as a clean rejection!
      if (!receivedResponse || statusCode === 0) {
        const written = isWritten();
        finishStream({
          result: {
            ok: false,
            deliveryState: written ? 'unknown' : 'not_sent',
            reason: written
              ? 'stream_ended_without_response'
              : 'stream_ended_before_send',
            attemptStartedAtMs,
          },
        });
        return;
      }
      if (statusCode >= 200 && statusCode < 300) {
        pooled.hasCompletedFirstAuth = true;
        this.badTokenBreaker.record(false, this.nowMs());
        finishStream({
          result: {
            ok: true,
            deliveryState: 'accepted',
            statusCode,
            apnsId: responseApnsId,
            attemptStartedAtMs,
          },
        });
        return;
      }

      let reason: string | undefined;
      let apnsTimestampMs: number | undefined;
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          reason?: unknown;
          timestamp?: unknown;
        };
        if (typeof parsed.reason === 'string') reason = parsed.reason;
        if (
          typeof parsed.timestamp === 'number' &&
          Number.isFinite(parsed.timestamp)
        ) {
          apnsTimestampMs = parsed.timestamp;
        }
      } catch {
        // non-JSON response
      }

      if (statusCode === 403 && reason === 'ExpiredProviderToken') {
        finishStream({
          retry403Jwt: true,
          result: {
            ok: false,
            deliveryState: 'rejected',
            statusCode,
            reason,
            apnsId: responseApnsId,
            attemptStartedAtMs,
          },
        });
        return;
      }

      if (statusCode === 429 && reason === 'TooManyProviderTokenUpdates') {
        const cooldownMs = this.jwtManager.recordTooManyProviderTokenUpdates(
          entry.request.config,
          jwtRes.issuedAtSec,
        );
        finishStream({
          result: {
            ok: false,
            deliveryState: 'rejected',
            statusCode,
            reason,
            apnsId: responseApnsId,
            retryAfterMs: Math.max(retryAfterMs ?? 0, cooldownMs),
            attemptStartedAtMs,
          },
        });
        return;
      }

      // Any non-403 auth response proves the provider token was accepted by APNs.
      if (statusCode !== 403) {
        pooled.hasCompletedFirstAuth = true;
      }

      if (statusCode === 400 && reason === 'BadDeviceToken') {
        this.badTokenBreaker.record(true, this.nowMs());
      } else if (statusCode >= 400 && statusCode < 500) {
        this.badTokenBreaker.record(false, this.nowMs());
      }

      // Honor APNs Retry-After on 429 / 500 / 503 by pausing further dispatches
      // for this poolKey until cooldown expires (without affecting other poolKeys!).
      if (
        (statusCode === 429 || statusCode === 500 || statusCode === 503) &&
        typeof retryAfterMs === 'number' &&
        retryAfterMs > 0
      ) {
        this.applySlotRetryAfter(slot, retryAfterMs);
      }

      finishStream({
        result: {
          ok: false,
          deliveryState: 'rejected',
          statusCode,
          reason,
          apnsId: responseApnsId,
          apnsTimestampMs,
          retryAfterMs,
          attemptStartedAtMs,
        },
      });
    });

    req.on('close', () => {
      if (finishedStream) return;
      const rstCode = req.rstCode;
      const unsent =
        req.pending ||
        req.id === undefined ||
        rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
      if (unsent && !receivedResponse) {
        finishStream({
          retryUnsent: true,
          result: {
            ok: false,
            deliveryState: 'not_sent',
            reason:
              rstCode === http2.constants.NGHTTP2_REFUSED_STREAM
                ? 'refused_stream'
                : 'stream_closed_before_send',
            attemptStartedAtMs,
          },
        });
        return;
      }
      // Body already written and transport closed without response → NEVER blind resend!
      const written = isWritten();
      finishStream({
        result: {
          ok: false,
          deliveryState: written ? 'unknown' : 'not_sent',
          reason: written ? 'transport_closed_after_write' : 'transport_closed',
          attemptStartedAtMs,
        },
      });
    });

    req.on('error', () => {
      if (finishedStream) return;
      const rstCode = req.rstCode;
      const unsent =
        req.pending ||
        req.id === undefined ||
        rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
      if (unsent && !receivedResponse) {
        finishStream({
          retryUnsent: true,
          result: {
            ok: false,
            deliveryState: 'not_sent',
            reason:
              rstCode === http2.constants.NGHTTP2_REFUSED_STREAM
                ? 'refused_stream'
                : 'stream_error_before_send',
            attemptStartedAtMs,
          },
        });
        return;
      }
      const written = isWritten();
      finishStream({
        result: {
          ok: false,
          deliveryState: written ? 'unknown' : 'not_sent',
          reason: written ? 'transport_closed_after_write' : 'transport_error',
          attemptStartedAtMs,
        },
      });
    });

    try {
      req.end(effectiveBody, () => {
        bodyWritten = true;
      });
    } catch {
      finishStream({
        result: {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'stream_write_failed',
          attemptStartedAtMs,
        },
      });
    }
  }

  closeAll(): void {
    this.closed = true;
    for (const cancel of [...this.pendingConnectCancels]) {
      try {
        cancel();
      } catch {
        /* ignore */
      }
    }
    this.pendingConnectCancels.clear();
    for (const q of PRIORITY_ORDER) {
      const list = this.queues[q];
      while (list.length > 0) {
        const entry = list.shift()!;
        this.settleEntry(entry, {
          ok: false,
          deliveryState: 'not_sent',
          reason: 'pool_closed',
          attemptStartedAtMs: entry.enqueuedAtMs,
        });
      }
    }
    for (const slot of this.slots.values()) {
      if (slot.cooldownTimer) {
        clearTimeout(slot.cooldownTimer);
        slot.cooldownTimer = null;
      }
      if (slot.activeSession) {
        this.destroySession(
          slot,
          slot.activeSession,
          slot.activeSession.generation,
        );
      }
      for (const draining of [...slot.drainingSessions]) {
        this.destroySession(slot, draining, draining.generation);
      }
    }
    this.slots.clear();
  }
}

let sharedPool: ApnsHttp2Pool | null = null;

export function getSharedApnsHttp2Pool(): ApnsHttp2Pool {
  if (!sharedPool) {
    sharedPool = new ApnsHttp2Pool();
  }
  return sharedPool;
}

export function closeSharedApnsHttp2Pool(): void {
  if (!sharedPool) return;
  sharedPool.closeAll();
  sharedPool = null;
}
