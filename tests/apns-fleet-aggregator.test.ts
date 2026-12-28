import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apns-fleet-agg-test-'));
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
const {
  buildLiveActivityEndPayload,
  buildLiveActivityStartPayload,
  buildLiveActivityUpdatePayload,
  canonicalJsonStringify,
  computeAccountHash,
  computeBindingTag,
  fitFleetStateToBudget,
  mapWorkStageToFleetKind,
  truncateGraphemeAndBytes,
  utf8ByteLength,
  validateLiveActivityAttributes,
} = await import('../src/apns-fleet-aggregator.js');
const {
  acquireOutboxSendingRights,
  bindApnsDevice,
  casTemplateA,
  casTemplateB1,
  casTemplateB2,
  casTemplateC,
  claimLiveActivity,
  claimOutboxRow,
  clearDevicePresenceForTests,
  enqueueOutboxEvent,
  getApnsLiveActivityDatabase,
  getDeviceState,
  getOutboxRow,
  listOutboxRowsForInstance,
  recoverOutboxStates,
  registerLiveActivityStartToken,
  registerLiveActivityUpdateToken,
  updateApnsDevicePolicy,
  updateApnsDevicePresence,
} = await import('../src/apns-live-activity-store.js');
const {
  canSendSilentBackgroundSync,
  computeLiveActivityStartExpirationSec,
  configureLiveActivityPusherForTests,
  drainDueLiveActivityOutbox,
  evaluateRemoteStartForDevice,
  isLiveActivityOutboxDispatcherRunning,
  resetLiveActivityPusherForTests,
  runLiveActivityPatrolTick,
  startLiveActivityOutboxDispatcher,
  stopLiveActivityOutboxDispatcher,
  syncDeviceWithFleet,
  transitionActiveDeviceToEnding,
  triggerSilentBackgroundSyncNow,
} = await import('../src/apns-live-activity-pusher.js');
const { upsertApnsPushSubscriptionDetailed } =
  await import('../src/apns-push-store.js');
import type { WorkItem } from '../src/work-items.js';
const { deriveWorkStage } = await import('../src/work-items.js');
const {
  getRolloutRole,
  registerRolloutHooks,
  resetRolloutStateForTests,
  rolloutRoutes,
} = await import('../src/rollout.js');
const { sendToBoundDeviceSockets } = await import('../src/web.js');
const { wsClients } = await import('../src/web-context.js');
const { Hono } = await import('hono');

const { privateKey } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});
const keyPath = path.join(tmp, 'AuthKey_TEST.p8');
fs.writeFileSync(
  keyPath,
  privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  { mode: 0o600 },
);

const directEnv: NodeJS.ProcessEnv = {
  APNS_KEY_PATH: keyPath,
  APNS_KEY_ID: 'KEY1234567',
  APNS_TEAM_ID: 'TEAM123456',
  APNS_BUNDLE_ID: 'io.happyclaw.ios',
  APNS_ENV: 'production',
};

function makeUserAndSession(userId: string, sessionId: string): void {
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 86_400_000).toISOString();
  try {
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
  } catch {
    /* exists */
  }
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

afterEach(() => {
  resetLiveActivityPusherForTests();
  clearDevicePresenceForTests();
  wsClients.clear();
  resetRolloutStateForTests();
});

afterAll(() => {
  db.closeDatabase();
  delete process.env.HAPPYCLAW_SKIP_MIGRATION_BACKUP;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Fleet aggregator, Golden Fixtures, SQL CAS templates, state×event matrix, Outbox 6-state, WS & background sync', () => {
  test('accountHash & bindingTag exact cross-platform test vectors', () => {
    expect(computeAccountHash('https://example.com', 'u42')).toBe(
      '096ef27f70ecc78e',
    );
    expect(computeBindingTag('11111111-2222-4333-8444-555555555555')).toBe(
      'cf4c4732fd3b8f8a',
    );
  });

  test('all 6 canonical recursive sorted-key Golden Fixtures match exact RFC-0002 byte counts and builders', () => {
    const goldenPath = path.resolve('tests/fixtures/apns-fleet-golden.json');
    const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8')) as {
      expectedBytes: Record<string, number>;
      attributes: any;
      attributesMaxEpoch: any;
      sampleState: any;
      fixtures: Record<
        string,
        { canonical: string; bytes: number; payload: any }
      >;
    };

    const attrCheck = validateLiveActivityAttributes(golden.attributes);
    expect(attrCheck.ok).toBe(true);
    if (attrCheck.ok) expect(attrCheck.bytes).toBe(152);

    const attrMaxCheck = validateLiveActivityAttributes(
      golden.attributesMaxEpoch,
    );
    expect(attrMaxCheck.ok).toBe(true);
    if (attrMaxCheck.ok) expect(attrMaxCheck.bytes).toBe(160);

    // Out-of-range privacyEpoch rejected.
    expect(
      validateLiveActivityAttributes({
        ...golden.attributes,
        privacyEpoch: 1_000_000_000,
      }).ok,
    ).toBe(false);

    expect(utf8ByteLength(canonicalJsonStringify(golden.sampleState))).toBe(
      389,
    );

    const builtStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: golden.sampleState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtStart.ok).toBe(true);
    if (builtStart.ok) {
      expect(builtStart.bytes).toBe(795);
      expect(builtStart.json).toBe(golden.fixtures['start.json']!.canonical);
    }

    const builtUpdate = buildLiveActivityUpdatePayload({
      state: golden.sampleState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtUpdate.ok).toBe(true);
    if (builtUpdate.ok) {
      expect(builtUpdate.bytes).toBe(500);
      expect(builtUpdate.json).toBe(golden.fixtures['update.json']!.canonical);
    }

    const builtEnd = buildLiveActivityEndPayload({
      state: golden.fixtures['end.json']!.payload.aps['content-state'],
      timestampSec: 1766880300,
      dismissalDateSec: 1766880480,
    });
    expect(builtEnd.ok).toBe(true);
    if (builtEnd.ok) {
      expect(builtEnd.bytes).toBe(221);
      expect(builtEnd.json).toBe(golden.fixtures['end.json']!.canonical);
    }

    const redState =
      golden.fixtures['redacted-start.json']!.payload.aps['content-state'];
    const builtRedStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: redState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtRedStart.ok).toBe(true);
    if (builtRedStart.ok) {
      expect(builtRedStart.bytes).toBe(513);
      expect(builtRedStart.json).toBe(
        golden.fixtures['redacted-start.json']!.canonical,
      );
    }

    const builtRedUpdate = buildLiveActivityUpdatePayload({
      state: redState,
      timestampSec: 1766880000,
      staleDateSec: 1766880300,
    });
    expect(builtRedUpdate.ok).toBe(true);
    if (builtRedUpdate.ok) {
      expect(builtRedUpdate.bytes).toBe(220);
      expect(builtRedUpdate.json).toBe(
        golden.fixtures['redacted-update.json']!.canonical,
      );
    }

    const maxFixture = golden.fixtures['max-budget-start.json']!;
    const builtMaxStart = buildLiveActivityStartPayload({
      attributes: golden.attributes,
      state: maxFixture.payload.aps['content-state'],
      timestampSec: 4102444800,
      staleDateSec: 4102445100,
      alert: maxFixture.payload.aps.alert,
    });
    expect(builtMaxStart.ok).toBe(true);
    if (builtMaxStart.ok) {
      expect(builtMaxStart.bytes).toBe(3479);
      expect(
        utf8ByteLength(canonicalJsonStringify(builtMaxStart.contentState)),
      ).toBe(3072);
      expect(builtMaxStart.json).toBe(maxFixture.canonical);
    }

    // Immediate dismissal-date emitted when no done/failed outcome exists.
    const immediateEnd = buildLiveActivityEndPayload({
      state: {
        v: 2,
        rev: 5,
        eventTs: 1766880300,
        needsYou: 0,
        working: 0,
        failed: 0,
        done: 0,
        redacted: true,
        items: [],
      },
      timestampSec: 1766880300,
    });
    expect(immediateEnd.ok).toBe(true);
    if (immediateEnd.ok) {
      expect(JSON.parse(immediateEnd.json).aps['dismissal-date']).toBe(
        1766880300,
      );
    }

    // CJK + ZWJ grapheme truncation never splits surrogates or exceeds UTF-8 byte cap.
    const zwj = '👨‍👩‍👧‍👦中文测试表情'.repeat(15);
    const trimmed = truncateGraphemeAndBytes(zwj, 12, 32);
    expect(utf8ByteLength(trimmed)).toBeLessThanOrEqual(32);
    expect(trimmed.endsWith('…')).toBe(true);

    // 5-stage trimmer brings oversized state under 3072 B.
    const hugeState = {
      v: 2,
      rev: 10,
      eventTs: 1766880000,
      needsYou: 1,
      working: 3,
      failed: 0,
      done: 0,
      redacted: false,
      items: [0, 1, 2, 3].map((i) => ({
        id: `wf:very-long-workspace-identifier-${i}`,
        kind: 'working' as const,
        title: `中文任务标题-${i}-` + '超长标题内容'.repeat(20),
        place: '超长工作区名称'.repeat(20),
        detail: '超长详情说明包含引号"和换行\n与👨‍👩‍👧‍👦'.repeat(20),
        workflowPhase: '阶段名称'.repeat(10),
        deepLink: `happyclaw://session?workspace=w${i}&id=s${i}`,
      })),
    };
    const fitted = fitFleetStateToBudget(hugeState, 400);
    expect(utf8ByteLength(canonicalJsonStringify(fitted))).toBeLessThanOrEqual(
      400,
    );
  });

  test('WorkStage 7-state mapping via deriveWorkStage never maps blocked to approval', () => {
    const base: Pick<
      WorkItem,
      | 'status'
      | 'attention'
      | 'lastReport'
      | 'mandate'
      | 'approvedAt'
      | 'outcome'
      | 'endedAt'
    > = {
      status: 'open',
      attention: null,
      lastReport: null,
      mandate: {
        strength: 'inferred',
        requesterImId: null,
        requesterName: null,
        requesterListed: false,
        requesterIsOwner: false,
        matchedRules: [],
        settingsVersion: 1,
        writable: false,
      },
      approvedAt: null,
      outcome: null,
      endedAt: null,
    };
    const nowMs = Date.parse('2026-12-28T00:05:00.000Z');

    const approvalItem = { ...base, lastReport: 'ready' as const };
    expect(deriveWorkStage(approvalItem)).toBe('approval');
    expect(mapWorkStageToFleetKind('approval', approvalItem, nowMs)).toBe(
      'approval',
    );

    const blockedItem = { ...base, lastReport: 'blocked' as const };
    expect(deriveWorkStage(blockedItem)).toBe('blocked');
    expect(mapWorkStageToFleetKind('blocked', blockedItem, nowMs)).toBe(
      'blocked',
    );

    const answerItem = { ...base, attention: 'Which branch?' };
    expect(deriveWorkStage(answerItem)).toBe('answer');
    expect(mapWorkStageToFleetKind('answer', answerItem, nowMs)).toBe(
      'question',
    );

    expect(mapWorkStageToFleetKind('failed', base, nowMs)).toBe('failed');
    expect(mapWorkStageToFleetKind('working', base, nowMs)).toBe('working');
    expect(mapWorkStageToFleetKind('idle', base, nowMs)).toBeNull();

    // Ended within 3m: completed -> done, failed -> failed; > 3m -> null.
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'completed', endedAt: '2026-12-28T00:03:00.000Z' },
        nowMs,
      ),
    ).toBe('done');
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'failed', endedAt: '2026-12-28T00:03:00.000Z' },
        nowMs,
      ),
    ).toBe('failed');
    expect(
      mapWorkStageToFleetKind(
        'ended',
        { outcome: 'completed', endedAt: '2026-12-28T00:00:00.000Z' },
        nowMs,
      ),
    ).toBeNull();
  });

  test('SQL CAS templates A/B1/B2/C, first-timeout cooldown (1 extra retry), zero-work start_pending handling, and privacy_epoch advancement reset', async () => {
    const userId = 'u-sm-1';
    const sessionId = 's-sm-1';
    makeUserAndSession(userId, sessionId);
    const deviceId = crypto.randomUUID();
    const secret = '44'.repeat(32);
    let nowMs = 1_700_000_000_000;

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    if (!bound.ok) throw new Error('bind failed');

    registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      startTokenOpSeq: 1,
      pushToStartToken: 'aa'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      nowMs,
    });

    const activeFleet = {
      needsYou: 0,
      working: 1,
      failed: 0,
      done: 0,
      hasActiveWork: true,
      actionableCount: 0,
      items: [],
    };
    const emptyFleet = {
      needsYou: 0,
      working: 0,
      failed: 0,
      done: 1,
      hasActiveWork: false,
      actionableCount: 0,
      items: [],
    };

    const sentPayloads: Array<{
      event: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      aggregateForUser: () => activeFleet,
      sendLiveActivityPush: async ({ outboxRow, headers, bodyBytes }) => {
        sentPayloads.push({
          event: outboxRow.event_kind,
          headers,
          body: bodyBytes.toString('utf8'),
        });
        return {
          ok: true,
          deliveryState: 'accepted',
          statusCode: 200,
          attemptStartedAtMs: nowMs,
        };
      },
    });

    // 1) Remote start via Template B1 → start_pending, Outbox('start', pending).
    expect(
      evaluateRemoteStartForDevice({
        userId,
        deviceId,
        fleet: activeFleet,
        nowMs,
      }),
    ).toBe(true);
    let state = getDeviceState(userId, deviceId)!;
    expect(state.state).toBe('start_pending');
    expect(state.start_retry_count_in_cycle).toBe(0);

    // 2) PUT /device-policy advances privacy_epoch while Outbox is still `pending` →
    // synchronously cancels Outbox & resets to `idle` without burning retry budget or cooldown!
    const polAdv = updateApnsDevicePolicy({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      policyRevision: 1,
      privacyMode: 'full',
      badgeEnabled: true,
      timeSensitiveEnabled: false,
      liveActivityEnabled: true,
      userId,
      sessionId,
      globalHidePreview: false,
      hasActiveWork: true,
      nowMs: nowMs + 1000,
    });
    expect(polAdv.ok).toBe(true);
    if (polAdv.ok) {
      expect(polAdv.resetPendingStartToIdle).toBe(true);
      expect(polAdv.shouldReevaluateStart).toBe(true);
    }
    state = getDeviceState(userId, deviceId)!;
    expect(state.state).toBe('idle');
    expect(state.start_retry_count_in_cycle).toBe(0);
    expect(state.next_start_allowed_at_ms).toBeNull();

    // Re-start under new privacy_epoch=2 via Template B2.
    nowMs += 2000;
    expect(
      evaluateRemoteStartForDevice({
        userId,
        deviceId,
        fleet: activeFleet,
        nowMs,
      }),
    ).toBe(true);
    state = getDeviceState(userId, deviceId)!;
    expect(state.created_privacy_epoch).toBe(2);

    // 3) First timeout (> 600s) → resets idle with 15m cooldown, does NOT increment start_retry_count_in_cycle!
    nowMs += 601_000;
    const tick1 = await runLiveActivityPatrolTick(nowMs);
    expect(tick1.timedOut).toBe(1);
    state = getDeviceState(userId, deviceId)!;
    expect(state.state).toBe('idle');
    expect(state.start_retry_count_in_cycle).toBe(0);
    expect(state.next_start_allowed_at_ms).toBe(nowMs + 900_000);
    expect(state.last_timed_out_instance_id).toBeTruthy();

    // Late update-token when hasActiveWork=false MUST be rejected (`should_end: true`)!
    const rejectedLate = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-late-empty',
      fleetInstanceId: state.last_timed_out_instance_id!,
      startAttemptId: state.last_timed_out_attempt_id!,
      pushToken: 'bb'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      hasActiveWork: false,
      nowMs: nowMs + 1000,
    });
    expect(rejectedLate.ok).toBe(true);
    if (rejectedLate.ok) expect(rejectedLate.should_end).toBe(true);

    // 4) After 15m cooldown expires, 5s patrol triggers EXACTLY 1 extra retry (start_retry_count_in_cycle -> 1)!
    nowMs += 900_000;
    const tick2 = await runLiveActivityPatrolTick(nowMs);
    expect(tick2.retriedAfterCooldown).toBe(1);
    state = getDeviceState(userId, deviceId)!;
    expect(state.state).toBe('start_pending');
    expect(state.start_retry_count_in_cycle).toBe(1);

    // 5) Template A `start_pending -> active` atomically clears start_retry_count_in_cycle & next_start_allowed_at_ms!
    const casActive = casTemplateA({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      expectedInstance: state.fleet_instance_id,
      expectedState: 'start_pending',
      expectedActivityId: null,
      expectedRowVersion: state.row_version,
      nextState: 'active',
      primaryActivityId: 'act-primary',
      nextRestartAfterEnd: 0,
      nextRev: state.last_rev + 1,
      nextTs: Math.floor(nowMs / 1000) + 1,
      nowMs,
    });
    expect(casActive).not.toBeNull();
    state = getDeviceState(userId, deviceId)!;
    expect(state.state).toBe('active');
    expect(state.start_retry_count_in_cycle).toBe(0);
    expect(state.next_start_allowed_at_ms).toBeNull();

    // 6) Zero active work on start_pending with cleaned Outbox sets pending_end=1,
    // and privacy-epoch-induced pending_end=1 is NOT cleared by ordinary work resume!
    casTemplateC({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      expectedState: 'active',
      expectedRowVersion: state.row_version,
      expectedInstance: state.fleet_instance_id,
      nextState: 'start_pending',
      nextClaimSource: 'remote',
      nextPrimaryActivityId: null,
      nextStartAttemptId: '112233445566',
      nextStartExpiresAtMs: nowMs + 600_000,
      nextPendingEnd: 0,
      nextRestartAfterEnd: 0,
      nextEndRetryCount: 0,
      nextEndUnconfirmedUntilMs: null,
      nextStartAllowedAtMs: null,
      nextRetryCountInCycle: 0,
      nextTimedOutInstanceId: null,
      nextTimedOutAttemptId: null,
      nextLateAcceptUntilMs: null,
      nextDismissedId: null,
      nowMs,
    });
    // Outbox is empty (cleaned after 200) → syncDeviceWithFleet(empty) sets pending_end=1.
    syncDeviceWithFleet({ userId, deviceId, fleet: emptyFleet, nowMs });
    expect(getDeviceState(userId, deviceId)!.pending_end).toBe(1);

    // Advance policy privacy_epoch to 3 while created_privacy_epoch is 2, then resume active work:
    // pending_end MUST stay 1 because created_privacy_epoch != policy.privacy_epoch!
    const rawDb = getApnsLiveActivityDatabase()!;
    rawDb
      .prepare(
        'UPDATE apns_device_policies SET privacy_epoch = 3 WHERE device_id = ?',
      )
      .run(deviceId);
    syncDeviceWithFleet({
      userId,
      deviceId,
      fleet: activeFleet,
      nowMs: nowMs + 1000,
    });
    expect(getDeviceState(userId, deviceId)!.pending_end).toBe(1);
  });

  test('unified start apns-expiration formula, EXISTS guards (s.pending_end=0), Outbox 6-state recovery, and 4-point fault injection', async () => {
    const nowSec = 1_700_000_000;
    // Start window 8m (480s), plaintext lease 3s -> clamped to nowSec + 3!
    expect(
      computeLiveActivityStartExpirationSec({
        nowSec,
        startExpiresAtMs: (nowSec + 480) * 1000,
        isPlaintext: true,
        fullPreviewLeaseUntilMs: (nowSec + 3) * 1000,
      }),
    ).toBe(nowSec + 3);
    // Redacted -> ignores lease, uses min(600, 480) = 480!
    expect(
      computeLiveActivityStartExpirationSec({
        nowSec,
        startExpiresAtMs: (nowSec + 480) * 1000,
        isPlaintext: false,
        fullPreviewLeaseUntilMs: (nowSec + 3) * 1000,
      }),
    ).toBe(nowSec + 480);

    const userId = 'u-outbox';
    const sessionId = 's-outbox';
    makeUserAndSession(userId, sessionId);
    const deviceId = crypto.randomUUID();
    const secret = '55'.repeat(32);
    const nowMs = nowSec * 1000;

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    if (!bound.ok) throw new Error('bind failed');
    registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      startTokenOpSeq: 1,
      pushToStartToken: 'cc'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      nowMs,
    });

    // Insert start_pending with pending_end=1 → acquireOutboxSendingRights EXISTS guard MUST reject & delete row!
    casTemplateB1({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      claimSource: 'remote',
      newInstance: 'aabbccddeeff0011',
      policyPrivacyEpoch: 1,
      nextTs: nowSec,
      startAttemptId: '112233445566',
      startExpiresAtMs: nowMs + 600_000,
      nowMs,
    });
    const st0 = getDeviceState(userId, deviceId)!;
    const obBlockedId = enqueueOutboxEvent({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      fleetInstanceId: 'aabbccddeeff0011',
      startAttemptId: '112233445566',
      eventKind: 'start',
      targetRev: 1,
      targetEventTs: nowSec,
      payloadJson: '{}',
      nowMs,
    });
    // Mark pending_end = 1 BEFORE sending right is acquired.
    casTemplateC({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      expectedState: 'start_pending',
      expectedRowVersion: st0.row_version,
      expectedInstance: 'aabbccddeeff0011',
      nextState: 'start_pending',
      nextClaimSource: 'remote',
      nextPrimaryActivityId: null,
      nextStartAttemptId: '112233445566',
      nextStartExpiresAtMs: nowMs + 600_000,
      nextPendingEnd: 1,
      nextRestartAfterEnd: 0,
      nextEndRetryCount: 0,
      nextEndUnconfirmedUntilMs: null,
      nextStartAllowedAtMs: null,
      nextRetryCountInCycle: 0,
      nextTimedOutInstanceId: null,
      nextTimedOutAttemptId: null,
      nextLateAcceptUntilMs: null,
      nextDismissedId: null,
      nowMs,
    });
    const claimBlocked = claimOutboxRow(obBlockedId, nowMs)!;
    const rights = acquireOutboxSendingRights(
      claimBlocked.id,
      claimBlocked.owner_token,
      nowMs,
    );
    expect(rights.allowed).toBe(false);
    expect(getOutboxRow(obBlockedId)).toBeUndefined();

    // Restore pending_end=0 and test 4-point fault injection:
    // Fault point 2 (crash right after marking `sending` on `start`) → startup recovery moves `sending -> unknown` (NEVER resends!).
    const st1 = getDeviceState(userId, deviceId)!;
    casTemplateC({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      expectedState: 'start_pending',
      expectedRowVersion: st1.row_version,
      expectedInstance: 'aabbccddeeff0011',
      nextState: 'start_pending',
      nextClaimSource: 'remote',
      nextPrimaryActivityId: null,
      nextStartAttemptId: '112233445566',
      nextStartExpiresAtMs: nowMs + 600_000,
      nextPendingEnd: 0,
      nextRestartAfterEnd: 0,
      nextEndRetryCount: 0,
      nextEndUnconfirmedUntilMs: null,
      nextStartAllowedAtMs: null,
      nextRetryCountInCycle: 0,
      nextTimedOutInstanceId: null,
      nextTimedOutAttemptId: null,
      nextLateAcceptUntilMs: null,
      nextDismissedId: null,
      nowMs,
    });
    const obFaultId = enqueueOutboxEvent({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      fleetInstanceId: 'aabbccddeeff0011',
      startAttemptId: '112233445566',
      eventKind: 'start',
      targetRev: 1,
      targetEventTs: nowSec,
      payloadJson: '{}',
      nowMs,
    });
    const sendSpy = vi.fn();
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      sendLiveActivityPush: sendSpy,
      faultHooks: {
        afterMarkSending: () => {
          throw new Error('simulated crash right after marking sending');
        },
      },
    });
    await expect(drainDueLiveActivityOutbox(nowMs)).rejects.toThrow(
      'simulated crash right after marking sending',
    );
    expect(getOutboxRow(obFaultId)?.delivery_status).toBe('sending');
    expect(sendSpy).not.toHaveBeenCalled();

    // Process restarts → recoverOutboxStates moves `sending + start` -> `unknown`!
    const rec = recoverOutboxStates(nowMs + 5_000, { startup: true });
    expect(rec.sendingStartToUnknown).toBe(1);
    expect(getOutboxRow(obFaultId)?.delivery_status).toBe('unknown');

    // Second restart while still pending keeps `unknown` and NEVER re-sends!
    recoverOutboxStates(nowMs + 10_000, { startup: true });
    expect(getOutboxRow(obFaultId)?.delivery_status).toBe('unknown');

    // Rollout promote ordering (rollout.ts:499-500): activateFromStandby starts dispatcher
    // BEFORE rollout flips currentRole = 'active'!
    const tokenFile = path.join(tmp, 'rollout.token');
    fs.writeFileSync(tokenFile, 'rollout-secret-token-123456', { mode: 0o600 });
    process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE = tokenFile;
    resetRolloutStateForTests({ slot: 'b', role: 'standby' });
    let roleSeenInsideActivate: string | null = null;
    registerRolloutHooks({
      getActivity: () => ({
        activeSessions: [],
        activeQueryCount: 0,
        activeRunnerCount: 0,
        imDisconnected: false,
      }),
      activateFromStandby: async () => {
        roleSeenInsideActivate = getRolloutRole();
        startLiveActivityOutboxDispatcher({ skipStartupRecovery: true });
      },
      beginDrain: async () => {
        stopLiveActivityOutboxDispatcher();
        return { activeSessions: [], imDisconnected: true };
      },
    });
    const rApp = new Hono().route('/internal/rollout', rolloutRoutes);
    const promoteRes = await rApp.request(
      'http://127.0.0.1/internal/rollout/promote',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer rollout-secret-token-123456',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ handover: true, peerActiveSessionIds: [] }),
      },
    );
    expect(promoteRes.status).toBe(200);
    // Proves activateFromStandby runs while role is still 'standby', yet dispatcher started!
    expect(roleSeenInsideActivate).toBe('standby');
    expect(getRolloutRole()).toBe('active');
    expect(isLiveActivityOutboxDispatcherRunning()).toBe(true);
    delete process.env.HAPPYCLAW_ROLLOUT_TOKEN_FILE;
  });

  test('sendToBoundDeviceSockets targets only verified bound sockets and silent background sync enforces 20m / 2-per-hour + foreground suppression', async () => {
    const userId = 'u-ws-bg';
    const sessionId = 's-ws-bg';
    makeUserAndSession(userId, sessionId);
    const deviceId = crypto.randomUUID();
    const secret = '66'.repeat(32);
    let nowMs = 1_700_000_000_000;

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    if (!bound.ok) throw new Error('bind failed');

    // Mock 2 sockets: one bound to deviceId+bindingId, one unbound browser socket.
    const boundSent: string[] = [];
    const unboundSent: string[] = [];
    const boundSock = {
      readyState: WebSocket.OPEN,
      send: (d: string) => boundSent.push(d),
    } as unknown as WebSocket;
    const unboundSock = {
      readyState: WebSocket.OPEN,
      send: (d: string) => unboundSent.push(d),
    } as unknown as WebSocket;

    wsClients.set(boundSock, {
      sessionId,
      userId,
      role: 'member',
      deviceBinding: { deviceId, bindingId: bound.binding_id },
    });
    wsClients.set(unboundSock, {
      sessionId,
      userId,
      role: 'member',
    });

    const delivered = sendToBoundDeviceSockets({
      userId,
      sessionId,
      deviceId,
      bindingId: bound.binding_id,
      payload: {
        type: 'fleet_snapshot',
        fleetInstanceId: 'f1a2b3c4d5e60718',
        createdPrivacyEpoch: 1,
        bindingTag: bound.binding_tag,
        globalHidePreview: false,
        rev: 1,
        eventTs: 1766880000,
        state: 'active',
        contentState: {
          v: 2,
          rev: 1,
          eventTs: 1766880000,
          needsYou: 0,
          working: 1,
          failed: 0,
          done: 0,
          redacted: false,
          items: [],
        },
      },
    });
    expect(delivered).toBe(1);
    expect(boundSent).toHaveLength(1);
    expect(unboundSent).toHaveLength(0);

    // Silent background rate limiter: 20m min spacing, max 2 per rolling 1h, suppressed when foreground.
    upsertApnsPushSubscriptionDetailed({
      deviceToken: 'ee'.repeat(32),
      userId,
      sessionId,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      deviceId,
      bindingId: bound.binding_id,
      nowMs,
    });
    const bgSendSpy = vi.fn().mockResolvedValue({ ok: true });
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      sendBackgroundPush: bgSendSpy,
    });

    // Foreground presence suppresses background sync!
    updateApnsDevicePresence({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      foreground: true,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    expect(
      (await triggerSilentBackgroundSyncNow(userId, deviceId, nowMs)).reason,
    ).toBe('device_in_foreground');

    // Switch to background → send #1 succeeds.
    updateApnsDevicePresence({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      foreground: false,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    expect(
      (await triggerSilentBackgroundSyncNow(userId, deviceId, nowMs)).sent,
    ).toBe(true);
    // 10m later (<20m) → rate limited!
    expect(
      canSendSilentBackgroundSync(userId, deviceId, nowMs + 10 * 60_000),
    ).toBe(false);
    // 20m later → send #2 succeeds!
    expect(
      (
        await triggerSilentBackgroundSyncNow(
          userId,
          deviceId,
          nowMs + 20 * 60_000,
        )
      ).sent,
    ).toBe(true);
    // 45m later (2 sends already in rolling 1h) → rate limited!
    expect(
      canSendSilentBackgroundSync(userId, deviceId, nowMs + 45 * 60_000),
    ).toBe(false);
    // 61m later (send #1 fell out of rolling 1h window, >=20m since send #2) → allowed!
    expect(
      canSendSilentBackgroundSync(userId, deviceId, nowMs + 61 * 60_000),
    ).toBe(true);
    expect(bgSendSpy).toHaveBeenCalledTimes(2);
  });

  test('review hardening: deepLink grammar, all 4 Outbox crash boundaries, abandoned sending lease recovery, all 3 end retries (5/15/45s), and 410 cooldown', async () => {
    const { sanitizeDeepLink } =
      await import('../src/apns-fleet-aggregator.js');
    expect(sanitizeDeepLink('happyclaw://pending')).toBe('happyclaw://pending');
    expect(sanitizeDeepLink('happyclaw://pending-other')).toBe(
      'happyclaw://pending',
    );
    expect(sanitizeDeepLink('happyclaw://workspace?x=1')).toBe(
      'happyclaw://pending',
    );
    expect(sanitizeDeepLink('happyclaw://session?workspace=w1')).toBe(
      'happyclaw://pending',
    );
    expect(sanitizeDeepLink('happyclaw://session?workspace=w1&id=s1')).toBe(
      'happyclaw://session?workspace=w1&id=s1',
    );
    expect(
      sanitizeDeepLink('happyclaw://session?workspace=w1&id=s1&id=dup'),
    ).toBe('happyclaw://pending');
    expect(sanitizeDeepLink('happyclaw://tab?name=%20inbox%20')).toBe(
      'happyclaw://pending',
    );
    expect(sanitizeDeepLink('happyclaw://tab?name=inbox')).toBe(
      'happyclaw://tab?name=inbox',
    );

    const userId = 'u-4pt';
    const sessionId = 's-4pt';
    makeUserAndSession(userId, sessionId);
    const deviceId = crypto.randomUUID();
    const secret = '99'.repeat(32);
    let nowMs = 1_700_100_000_000;
    const nowSec = Math.floor(nowMs / 1000);

    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    if (!bound.ok) throw new Error('bind failed');
    registerLiveActivityStartToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      startTokenOpSeq: 1,
      pushToStartToken: 'ab'.repeat(32),
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      nowMs,
    });

    // Fault boundary 1: crash right after `claim` → lease expires 30s later → reclaimed cleanly!
    casTemplateB1({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      claimSource: 'remote',
      newInstance: '1122334455667788',
      policyPrivacyEpoch: 1,
      nextTs: nowSec,
      startAttemptId: 'aabbccddeeff',
      startExpiresAtMs: nowMs + 600_000,
      nowMs,
    });
    const ob1 = enqueueOutboxEvent({
      userId,
      deviceId,
      sessionId,
      bindingId: bound.binding_id,
      fleetInstanceId: '1122334455667788',
      startAttemptId: 'aabbccddeeff',
      eventKind: 'start',
      targetRev: 1,
      targetEventTs: nowSec,
      payloadJson: '{"aps":{"event":"start"}}',
      nowMs,
    });
    const activeFleet4Pt = {
      needsYou: 0,
      working: 1,
      failed: 0,
      done: 0,
      hasActiveWork: true,
      actionableCount: 0,
      items: [],
    };
    let sendCount = 0;
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      aggregateForUser: () => activeFleet4Pt,
      sendLiveActivityPush: async () => {
        sendCount += 1;
        return {
          ok: true,
          deliveryState: 'accepted',
          statusCode: 200,
          attemptStartedAtMs: nowMs,
        };
      },
      faultHooks: {
        afterClaim: () => {
          throw new Error('crash-after-claim');
        },
      },
    });
    await expect(drainDueLiveActivityOutbox(nowMs)).rejects.toThrow(
      'crash-after-claim',
    );
    expect(getOutboxRow(ob1)?.delivery_status).toBe('claimed');
    expect(sendCount).toBe(0);

    // After 31s lease expiry, new worker reclaims and crashes at fault boundary 3 (afterSendBeforeSettle)!
    nowMs += 31_000;
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      aggregateForUser: () => activeFleet4Pt,
      sendLiveActivityPush: async () => {
        sendCount += 1;
        return {
          ok: true,
          deliveryState: 'accepted',
          statusCode: 200,
          attemptStartedAtMs: nowMs,
        };
      },
      faultHooks: {
        afterSendBeforeSettle: () => {
          throw new Error('crash-after-send-before-settle');
        },
      },
    });
    await expect(drainDueLiveActivityOutbox(nowMs)).rejects.toThrow(
      'crash-after-send-before-settle',
    );
    expect(sendCount).toBe(1);
    expect(getOutboxRow(ob1)?.delivery_status).toBe('sending');

    // Fault boundary 4: promoted patrol recovers abandoned `sending` lease (startup: false) -> `unknown`, NEVER resends!
    nowMs += 31_000;
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      aggregateForUser: () => activeFleet4Pt,
      sendLiveActivityPush: async () => {
        sendCount += 1;
        return {
          ok: true,
          deliveryState: 'accepted',
          statusCode: 200,
          attemptStartedAtMs: nowMs,
        };
      },
    });
    await runLiveActivityPatrolTick(nowMs);
    expect(getOutboxRow(ob1)?.delivery_status).toBe('unknown');
    expect(sendCount).toBe(1);

    // End retries: initial attempt + 3 retries (5s / 15s / 45s = 4 total sends), then bounded quarantine!
    const updRes = registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-end-retries',
      fleetInstanceId: '1122334455667788',
      startAttemptId: 'aabbccddeeff',
      pushToken: 'cd'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      hasActiveWork: true,
      nowMs,
    });
    expect(updRes.ok).toBe(true);

    transitionActiveDeviceToEnding({
      userId,
      deviceId,
      fleet: {
        needsYou: 0,
        working: 0,
        failed: 0,
        done: 1,
        hasActiveWork: false,
        actionableCount: 0,
        items: [],
      },
      restartAfterEnd: false,
      nowMs,
    });

    let endAttempts = 0;
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
      sendLiveActivityPush: async () => {
        endAttempts += 1;
        return {
          ok: false,
          deliveryState: 'rejected',
          statusCode: 503,
          reason: 'ServiceUnavailable',
          attemptStartedAtMs: nowMs,
        };
      },
    });

    // Attempt 1 (initial) -> schedules +5s.
    await drainDueLiveActivityOutbox(nowMs);
    expect(endAttempts).toBe(1);
    const after1 = listOutboxRowsForInstance(
      userId,
      deviceId,
      '1122334455667788',
    )[0]!;
    expect(after1.delivery_status).toBe('pending');
    expect(after1.next_attempt_at_ms).toBe(nowMs + 5_000);

    // Attempt 2 (retry 1 at +5s) -> schedules +15s.
    nowMs += 5_000;
    await drainDueLiveActivityOutbox(nowMs);
    expect(endAttempts).toBe(2);
    expect(
      listOutboxRowsForInstance(userId, deviceId, '1122334455667788')[0]!
        .next_attempt_at_ms,
    ).toBe(nowMs + 15_000);

    // Attempt 3 (retry 2 at +15s) -> schedules +45s!
    nowMs += 15_000;
    await drainDueLiveActivityOutbox(nowMs);
    expect(endAttempts).toBe(3);
    expect(
      listOutboxRowsForInstance(userId, deviceId, '1122334455667788')[0]!
        .next_attempt_at_ms,
    ).toBe(nowMs + 45_000);

    // Attempt 4 (retry 3 at +45s) -> exhausted -> bounded 15m quarantine & idle!
    nowMs += 45_000;
    await drainDueLiveActivityOutbox(nowMs);
    expect(endAttempts).toBe(4);
    const finalState = getDeviceState(userId, deviceId)!;
    expect(finalState.state).toBe('idle');
    expect(finalState.end_unconfirmed_until_ms).toBe(nowMs + 900_000);
  });

  test('aggregator counts >100 recent terminal work items, WS receives terminal snapshot on active->zero, and silent budget retains future timestamps on clock rollback', async () => {
    const userId = 'u-r9-105';
    const sessionId = 's-r9-105';
    makeUserAndSession(userId, sessionId);
    const wsJid = 'web:r9-105';
    db.setRegisteredGroup(wsJid, {
      name: 'R9 Workspace',
      folder: 'r9-105',
      trigger: '@Andy',
      added_at: '2026-12-28T00:00:00.000Z',
      created_by: userId,
    });

    const nowMs = Date.parse('2026-12-28T06:00:00.000Z');
    const rawDb = getApnsLiveActivityDatabase()!;
    const insertWi = rawDb.prepare(
      `INSERT INTO work_items (
         id, workspace_jid, workspace_folder, seq, channel_jid, agent_id, title,
         source_message_id, source_route_jid, mandate_json, status, outcome,
         created_at, updated_at, ended_at, origin, version
       ) VALUES (?, ?, 'r9-105', ?, ?, ?, ?, ?, ?, '{}', 'ended', ?, ?, ?, ?, 'delegated', 1)`,
    );
    // Insert 105 recent eligible terminal items (70 completed + 35 failed)
    // PLUS 25 even newer 'stopped' items that would have displaced them under LIMIT 100!
    for (let i = 0; i < 105; i++) {
      const outcome = i < 70 ? 'completed' : 'failed';
      const ts = new Date(nowMs - 120_000 + i * 500).toISOString();
      insertWi.run(
        `wi-r9-${i}`,
        wsJid,
        i + 1,
        wsJid,
        `ag-${i}`,
        `Task ${i}`,
        `m-r9-${i}`,
        wsJid,
        outcome,
        ts,
        ts,
        ts,
      );
    }
    for (let i = 0; i < 25; i++) {
      const ts = new Date(nowMs - 5_000 + i * 100).toISOString();
      insertWi.run(
        `wi-r9-stop-${i}`,
        wsJid,
        200 + i,
        wsJid,
        `ag-stop-${i}`,
        `Stopped ${i}`,
        `m-r9-stop-${i}`,
        wsJid,
        'stopped',
        ts,
        ts,
        ts,
      );
    }

    const { aggregateFleetForUser } =
      await import('../src/apns-fleet-aggregator.js');
    const agg = aggregateFleetForUser(userId, { nowMs });
    expect(agg.done).toBe(70);
    expect(agg.failed).toBe(35);

    // WS terminal snapshot delivered when active device transitions active -> zero!
    const deviceId = crypto.randomUUID();
    const secret = 'aa'.repeat(32);
    const bound = bindApnsDevice({
      deviceId,
      deviceSecret: secret,
      accountHash: '096ef27f70ecc78e',
      bindingEpoch: 1,
      userId,
      sessionId,
      globalHidePreview: false,
      nowMs,
    });
    if (!bound.ok) throw new Error('bind failed');
    const claim = claimLiveActivity({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      userId,
      sessionId,
      nowMs,
    });
    if (!claim.ok) throw new Error('claim failed');
    registerLiveActivityUpdateToken({
      deviceId,
      deviceSecret: secret,
      bindingId: bound.binding_id,
      activityId: 'act-ws-end-1',
      fleetInstanceId: claim.fleet_instance_id,
      startAttemptId: claim.start_attempt_id,
      pushToken: 'bb'.repeat(32),
      tokenOpSeq: 1,
      bundleId: 'io.happyclaw.ios',
      environment: 'production',
      userId,
      sessionId,
      nowMs,
    });

    const sentFrames: Array<Record<string, unknown>> = [];
    const boundSock = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => sentFrames.push(JSON.parse(raw)),
    } as unknown as WebSocket;
    wsClients.set(boundSock, {
      sessionId,
      userId,
      role: 'member',
      deviceBinding: { deviceId, bindingId: bound.binding_id },
    });
    const { setBoundDeviceSocketSender } =
      await import('../src/apns-live-activity-pusher.js');
    setBoundDeviceSocketSender(sendToBoundDeviceSockets);
    configureLiveActivityPusherForTests({
      nowMs: () => nowMs,
      env: () => directEnv,
    });
    syncDeviceWithFleet({
      userId,
      deviceId,
      fleet: {
        needsYou: 0,
        working: 0,
        failed: 0,
        done: 1,
        actionableCount: 0,
        hasActiveWork: false,
        items: [],
      },
      nowMs,
    });
    setBoundDeviceSocketSender(null);
    wsClients.delete(boundSock);
    expect(sentFrames.length).toBeGreaterThanOrEqual(1);
    const terminalFrame = sentFrames.at(-1)!;
    expect(terminalFrame.type).toBe('fleet_snapshot');
    expect(terminalFrame.state).toBe('ending');
    expect(
      (terminalFrame.contentState as { working: number; needsYou: number })
        .working,
    ).toBe(0);

    // Silent background push budget retains future-dated timestamp on clock rollback!
    const { reservePersistentBackgroundSyncSlot } =
      await import('../src/apns-live-activity-store.js');
    const r1 = reservePersistentBackgroundSyncSlot({
      userId,
      deviceId,
      nowMs: 2_000_000_000,
      minIntervalMs: 20 * 60_000,
      rollingWindowMs: 60 * 60_000,
      maxPerWindow: 2,
    });
    expect(r1.allowed).toBe(true);
    // Clock rolls backward by 10 seconds -> MUST block, NOT erase the reservation!
    const rRollback = reservePersistentBackgroundSyncSlot({
      userId,
      deviceId,
      nowMs: 1_999_990_000,
      minIntervalMs: 20 * 60_000,
      rollingWindowMs: 60 * 60_000,
      maxPerWindow: 2,
    });
    expect(rRollback.allowed).toBe(false);
    // Still blocked 5 minutes after the original reservation!
    const rStillBlocked = reservePersistentBackgroundSyncSlot({
      userId,
      deviceId,
      nowMs: 2_000_300_000,
      minIntervalMs: 20 * 60_000,
      rollingWindowMs: 60 * 60_000,
      maxPerWindow: 2,
    });
    expect(rStillBlocked.allowed).toBe(false);

    // sendToBoundDeviceSockets rechecks live SQLite privacy_mode before writing,
    // redacting a stale plaintext frame when another rollout slot flipped to redacted!
    rawDb
      .prepare(
        "UPDATE apns_device_policies SET privacy_mode = 'redacted', full_preview_lease_until_ms = NULL WHERE device_id = ?",
      )
      .run(deviceId);
    const redactedFrames: Array<Record<string, unknown>> = [];
    const sock2 = {
      readyState: WebSocket.OPEN,
      send: (raw: string) => redactedFrames.push(JSON.parse(raw)),
    } as unknown as WebSocket;
    wsClients.set(sock2, {
      sessionId,
      userId,
      role: 'member',
      deviceBinding: { deviceId, bindingId: bound.binding_id },
    });
    const deliveredRedacted = sendToBoundDeviceSockets({
      userId,
      sessionId,
      deviceId,
      bindingId: bound.binding_id,
      payload: {
        type: 'fleet_snapshot',
        fleetInstanceId: claim.fleet_instance_id,
        createdPrivacyEpoch: 1,
        bindingTag: bound.binding_tag,
        globalHidePreview: false,
        rev: 9,
        eventTs: Math.floor(Date.now() / 1000),
        state: 'active',
        contentState: {
          v: 2,
          rev: 9,
          eventTs: Math.floor(Date.now() / 1000),
          needsYou: 1,
          working: 0,
          failed: 0,
          done: 0,
          redacted: false,
          items: [
            {
              id: 'wi:secret',
              kind: 'approval',
              title: 'Secret title',
              place: 'Secret WS',
            },
          ],
        },
      },
    });
    wsClients.delete(sock2);
    expect(deliveredRedacted).toBe(1);
    expect(redactedFrames).toHaveLength(1);
    const cs = redactedFrames[0]!.contentState as {
      redacted: boolean;
      items: unknown[];
      needsYou: number;
    };
    expect(cs.redacted).toBe(true);
    expect(cs.items).toEqual([]);
    expect(cs.needsYou).toBe(1);
  });
});
