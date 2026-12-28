/**
 * Live Activity state-machine pusher, 5s patrol & Outbox 6-state Dispatcher,
 * silent background widget refresh rate-limiter (20m / 2 per rolling hour),
 * and device-targeted WS `fleet_snapshot` publisher (RFC-0002 §2.2 & §2.5).
 */
import crypto from 'node:crypto';

import {
  aggregateFleetForUser,
  buildLiveActivityEndPayload,
  buildLiveActivityStartPayload,
  buildLiveActivityUpdatePayload,
  buildRedactedFleetState,
  canonicalJsonStringify,
  fitFleetStateToBudget,
  type AggregatedUserFleet,
  type HCFleetState,
} from './apns-fleet-aggregator.js';
import {
  getSharedApnsHttp2Pool,
  type ApnsHttp2Pool,
  type ApnsPoolSendResult,
  type ApnsPriorityClass,
} from './apns-http2-pool.js';
import {
  ACTIVITY_MAX_LIFETIME_MS,
  acquireOutboxSendingRights,
  casTemplateA,
  casTemplateB1,
  casTemplateB2,
  casTemplateC,
  claimOutboxRow,
  clearPersistentBackgroundSyncStateForTests,
  computeEndRetryBackoffMs,
  consumeExpiredForegroundPresences,
  deleteLiveActivityTokenOnUnregistered,
  deleteOutboxRowsByStatus,
  END_UNCONFIRMED_QUARANTINE_MS,
  enqueueOutboxEvent,
  getApnsLiveActivityDatabase,
  getDeviceInstallation,
  getDevicePolicy,
  getDeviceState,
  getOutboxRow,
  getStartTokenForDevice,
  getUpdateTokenForActivity,
  hasDevicePoliciesForUser,
  insertTombstone,
  isDeviceInForeground,
  LATE_ACCEPT_WINDOW_MS,
  listAllDeviceStates,
  listDevicePoliciesForUser,
  listDueOutboxCandidates,
  listOutboxRowsForInstance,
  listUsersWithDevicePolicies,
  markLiveActivityTokenSuccess,
  MAX_END_OUTBOX_ATTEMPTS,
  pruneExpiredTombstones,
  randomHex16,
  randomNonZeroHex12,
  recordLiveActivityBadDeviceToken,
  recordLiveActivityDiagnosticError,
  recoverOutboxStates,
  REMOTE_START_EXPIRES_MS,
  reservePersistentBackgroundSyncSlot,
  settleOutboxSendingRow,
  START_COOLDOWN_MS,
  verifyDeviceBindingForDelivery,
  type ApnsDevicePolicyRow,
  type ApnsLiveActivityDeviceStateRow,
  type ApnsLiveActivityOutboxRow,
  type ApnsLiveActivityTokenRow,
} from './apns-live-activity-store.js';
import {
  APNS_PRODUCTION_ORIGIN,
  APNS_SANDBOX_ORIGIN,
  deliverApnsBadgeZeroToUser,
  isBundleIdAllowedByServer,
  isLiveActivityGloballyEnabled,
  isPermanentApnsQuarantineReason,
  matchesIndependentApnsConfig,
  resolveApnsConfig,
  resolveGlobalHidePreview,
  sendApnsBackgroundSyncDirect,
  type ApnsDirectConfig,
} from './apns-push.js';
import {
  deleteApnsPushSubscriptionOnUnregistered,
  isUserSessionAlive,
  listApnsPushSubscriptions,
  markApnsPushSuccess,
  recordApnsBadDeviceToken,
  recordApnsSubscriptionDiagnosticError,
} from './apns-push-store.js';
import { getRolloutRole } from './rollout.js';
import { logger } from './logger.js';

export const HIGH_PRIORITY_BATCH_MS = 1_500;
export const NORMAL_COALESCE_MS = 45_000;
export const STALE_DATE_RENEWAL_MS = 210_000;
export const ACTIVITY_ROLLOVER_MS = Math.floor(7.5 * 60 * 60 * 1000); // 7.5 hours
export const PATROL_INTERVAL_MS = 5_000;
export const MAX_LA_DEVICES_PER_USER = 20;

export const BACKGROUND_MIN_INTERVAL_MS = 20 * 60 * 1000; // 20m
export const BACKGROUND_ROLLING_WINDOW_MS = 60 * 60 * 1000; // 1h
export const BACKGROUND_MAX_PER_HOUR = 2;
export const BACKGROUND_DEBOUNCE_MS = 10_000;

export interface FleetSnapshotWsFrame {
  type: 'fleet_snapshot';
  fleetInstanceId: string | null;
  createdPrivacyEpoch: number | null;
  bindingTag: string;
  globalHidePreview: boolean;
  rev: number;
  eventTs: number;
  state: string;
  contentState: HCFleetState;
}

export type BoundDeviceSocketSender = (input: {
  userId: string;
  sessionId: string;
  deviceId: string;
  bindingId: string;
  payload: FleetSnapshotWsFrame;
}) => number;

export interface LiveActivitySendOverrideParams {
  outboxRow: ApnsLiveActivityOutboxRow;
  tokenRow: ApnsLiveActivityTokenRow;
  headers: Record<string, string>;
  bodyBytes: Buffer;
  priorityClass: ApnsPriorityClass;
  config: ApnsDirectConfig;
}

export interface LiveActivityPusherDeps {
  nowMs?: () => number;
  env?: () => NodeJS.ProcessEnv;
  pool?: () => ApnsHttp2Pool;
  aggregateForUser?: (userId: string, nowMs: number) => AggregatedUserFleet;
  sendLiveActivityPush?: (
    params: LiveActivitySendOverrideParams,
  ) => Promise<ApnsPoolSendResult>;
  sendBackgroundPush?: typeof sendApnsBackgroundSyncDirect;
  /** Test-only fault-injection hooks for the 4 critical Outbox steps. */
  faultHooks?: {
    afterClaim?: (outboxId: string, claimToken: string) => void;
    afterMarkSending?: (row: ApnsLiveActivityOutboxRow) => void;
    afterSendBeforeSettle?: (
      row: ApnsLiveActivityOutboxRow,
      result: ApnsPoolSendResult,
    ) => void;
  };
}

let boundDeviceSocketSender: BoundDeviceSocketSender | null = null;
let pusherDeps: LiveActivityPusherDeps = {};

export function setBoundDeviceSocketSender(
  sender: BoundDeviceSocketSender | null,
): void {
  boundDeviceSocketSender = sender;
}

export function configureLiveActivityPusherForTests(
  deps: LiveActivityPusherDeps,
): void {
  pusherDeps = deps;
}

const NONZERO_BADGE_USER_PREFIX = 'apns_nonzero_badge:';
const MAX_BADGE_ZERO_RETRIES = 5;
const urgentUpdateOutboxIds = new Set<string>();
const badgeZeroInFlight = new Set<string>();
const badgeZeroRetryCounts = new Map<string, number>();
/** Keyed strictly by `deviceId` holding SHA-256 digest only (zero plaintext retention, 1 entry/device). */
const lastPublishedProjectionHash = new Map<
  string,
  { fleetInstanceId: string; digest: string }
>();

function listPersistedNonzeroBadgeUsers(): string[] {
  const db = getApnsLiveActivityDatabase();
  if (!db) return [];
  try {
    const rows = db
      .prepare(
        "SELECT key FROM router_state WHERE key LIKE 'apns_nonzero_badge:%'",
      )
      .all() as Array<{ key: string }>;
    return rows
      .map((r) => r.key.slice(NONZERO_BADGE_USER_PREFIX.length))
      .filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

function readPersistedNonzeroBadgeMarker(userId: string): string | null {
  const db = getApnsLiveActivityDatabase();
  if (!db) return null;
  try {
    const row = db
      .prepare('SELECT value FROM router_state WHERE key = ? LIMIT 1')
      .get(`${NONZERO_BADGE_USER_PREFIX}${userId}`) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function hasPersistedNonzeroBadgeUser(userId: string): boolean {
  return readPersistedNonzeroBadgeMarker(userId) !== null;
}

/**
 * Record per-user nonzero badge marker atomically in SQLite (`router_state`)
 * with a unique generation token so concurrent draining & promoted rollout
 * processes never clobber or delete a newer delivery's marker!
 */
export function noteNonzeroBadgeDelivered(userId: string): string {
  if (!userId) return '';
  const marker = `${currentNowMs()}:${crypto.randomUUID()}`;
  const db = getApnsLiveActivityDatabase();
  if (!db) return marker;
  try {
    db.prepare(
      'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
    ).run(`${NONZERO_BADGE_USER_PREFIX}${userId}`, marker);
  } catch {
    /* best effort */
  }
  return marker;
}

function clearNonzeroBadgeTracked(
  userId: string,
  expectedMarker: string,
): void {
  badgeZeroRetryCounts.delete(userId);
  const db = getApnsLiveActivityDatabase();
  if (!db) return;
  try {
    db.prepare('DELETE FROM router_state WHERE key = ? AND value = ?').run(
      `${NONZERO_BADGE_USER_PREFIX}${userId}`,
      expectedMarker,
    );
  } catch {
    /* best effort */
  }
}

/**
 * Attempt badge=0 delivery and retain the per-user persisted marker until
 * delivery succeeds across all eligible devices (or reaches bounded retry cap),
 * fencing deletion strictly against the marker generation captured at start.
 */
function attemptDurableBadgeZeroClear(userId: string): void {
  if (badgeZeroInFlight.has(userId)) return;
  const marker =
    readPersistedNonzeroBadgeMarker(userId) ??
    noteNonzeroBadgeDelivered(userId);
  badgeZeroInFlight.add(userId);
  void deliverApnsBadgeZeroToUser(userId, currentEnv(), {
    verifyZeroActionable: () =>
      currentAggregate(userId, currentNowMs()).actionableCount === 0,
  })
    .then((res) => {
      if (!res.configured) {
        const tries = (badgeZeroRetryCounts.get(userId) ?? 0) + 1;
        badgeZeroRetryCounts.set(userId, tries);
        if (tries >= MAX_BADGE_ZERO_RETRIES) {
          clearNonzeroBadgeTracked(userId, marker);
        }
        return;
      }
      if (res.failed === 0) {
        clearNonzeroBadgeTracked(userId, marker);
      } else {
        const tries = (badgeZeroRetryCounts.get(userId) ?? 0) + 1;
        badgeZeroRetryCounts.set(userId, tries);
        if (tries >= MAX_BADGE_ZERO_RETRIES) {
          clearNonzeroBadgeTracked(userId, marker);
        }
      }
    })
    .catch((err) => {
      logger.debug({ err, userId }, 'APNs badge-zero clear failed');
      const tries = (badgeZeroRetryCounts.get(userId) ?? 0) + 1;
      badgeZeroRetryCounts.set(userId, tries);
      if (tries >= MAX_BADGE_ZERO_RETRIES) {
        clearNonzeroBadgeTracked(userId, marker);
      }
    })
    .finally(() => {
      badgeZeroInFlight.delete(userId);
    });
}

export function resetLiveActivityPusherForTests(): void {
  stopLiveActivityOutboxDispatcher();
  pusherDeps = {};
  for (const entry of dirtyTimers.values()) clearTimeout(entry.timer);
  dirtyTimers.clear();
  lastUserFleetSummary.clear();
  urgentUpdateOutboxIds.clear();
  badgeZeroInFlight.clear();
  badgeZeroRetryCounts.clear();
  const db = getApnsLiveActivityDatabase();
  if (db) {
    try {
      db.prepare(
        "DELETE FROM router_state WHERE key LIKE 'apns_nonzero_badge:%'",
      ).run();
    } catch {
      /* ignore */
    }
  }
  lastPublishedProjectionHash.clear();
  clearPersistentBackgroundSyncStateForTests();
  backgroundDebounceTimers.forEach((t) => clearTimeout(t));
  backgroundDebounceTimers.clear();
}

function currentNowMs(): number {
  return pusherDeps.nowMs ? pusherDeps.nowMs() : Date.now();
}

function currentEnv(): NodeJS.ProcessEnv {
  return pusherDeps.env ? pusherDeps.env() : process.env;
}

function currentPool(): ApnsHttp2Pool {
  return pusherDeps.pool ? pusherDeps.pool() : getSharedApnsHttp2Pool();
}

function currentAggregate(userId: string, nowMs: number): AggregatedUserFleet {
  return pusherDeps.aggregateForUser
    ? pusherDeps.aggregateForUser(userId, nowMs)
    : aggregateFleetForUser(userId, { nowMs });
}

/**
 * Unified `start` `apns-expiration` formula (RFC-0002 §2.2 & §2.5):
 * `min(nowSec + 600, floor(startExpiresAtMs / 1000), isPlaintext ? floor(fullPreviewLeaseUntilMs / 1000) : Infinity)`.
 */
export function computeLiveActivityStartExpirationSec(input: {
  nowSec: number;
  startExpiresAtMs: number;
  isPlaintext: boolean;
  fullPreviewLeaseUntilMs?: number | null;
}): number {
  return Math.min(
    input.nowSec + 600,
    Math.floor(input.startExpiresAtMs / 1000),
    input.isPlaintext &&
      typeof input.fullPreviewLeaseUntilMs === 'number' &&
      Number.isFinite(input.fullPreviewLeaseUntilMs)
      ? Math.floor(input.fullPreviewLeaseUntilMs / 1000)
      : Number.POSITIVE_INFINITY,
  );
}

export function isPolicyPlaintextAllowed(
  policy: ApnsDevicePolicyRow,
  globalHidePreview: boolean,
  nowMs: number,
): boolean {
  if (globalHidePreview) return false;
  if (policy.privacy_mode !== 'full') return false;
  if (policy.full_preview_lease_until_ms === null) return false;
  return policy.full_preview_lease_until_ms - nowMs >= 1000;
}

export function buildContentStateForDevice(input: {
  fleet: AggregatedUserFleet;
  policy: ApnsDevicePolicyRow;
  globalHidePreview: boolean;
  rev: number;
  eventTs: number;
  nowMs: number;
  includeAnonymousItems?: boolean;
}): HCFleetState {
  const plaintext = isPolicyPlaintextAllowed(
    input.policy,
    input.globalHidePreview,
    input.nowMs,
  );
  if (!plaintext) {
    return buildRedactedFleetState({
      rev: input.rev,
      eventTs: input.eventTs,
      needsYou: input.fleet.needsYou,
      working: input.fleet.working,
      failed: input.fleet.failed,
      done: input.fleet.done,
      sourceItems: input.fleet.items,
      includeAnonymousItems: input.includeAnonymousItems ?? false,
    });
  }
  // Always apply canonical 3072 B budget trimmer so REST (/claim, /snapshot,
  // /update-token) and WS `fleet_snapshot` frames never exceed ActivityKit limits!
  return fitFleetStateToBudget({
    done: input.fleet.done,
    eventTs: input.eventTs,
    failed: input.fleet.failed,
    items: input.fleet.items,
    needsYou: input.fleet.needsYou,
    redacted: false,
    rev: input.rev,
    v: 2,
    working: input.fleet.working,
  });
}

function pushWsFleetSnapshot(
  policy: ApnsDevicePolicyRow,
  stateRow: ApnsLiveActivityDeviceStateRow | undefined,
  contentState: HCFleetState,
  globalHidePreview: boolean,
): void {
  if (!boundDeviceSocketSender) return;
  boundDeviceSocketSender({
    userId: policy.user_id,
    sessionId: policy.session_id,
    deviceId: policy.device_id,
    bindingId: policy.binding_id,
    payload: {
      type: 'fleet_snapshot',
      fleetInstanceId: stateRow?.fleet_instance_id ?? null,
      createdPrivacyEpoch: stateRow?.created_privacy_epoch ?? null,
      bindingTag: policy.binding_tag,
      globalHidePreview,
      rev: contentState.rev,
      eventTs: contentState.eventTs,
      state: stateRow?.state ?? 'idle',
      contentState,
    },
  });
}

// ─── State Machine Transitions per Device ───────────────────────────────

export function evaluateRemoteStartForDevice(input: {
  userId: string;
  deviceId: string;
  fleet: AggregatedUserFleet;
  isTimeoutRetry?: boolean;
  expectedBindingId?: string;
  nowMs?: number;
}): boolean {
  const db = getApnsLiveActivityDatabase();
  if (!db) return false;
  const env = currentEnv();
  if (!isLiveActivityGloballyEnabled(env)) return false;
  const cfg = resolveApnsConfig(env);
  if (!cfg || cfg.mode !== 'direct') return false;

  const nowMs = input.nowMs ?? currentNowMs();
  const nowSec = Math.floor(nowMs / 1000);
  const globalHide = resolveGlobalHidePreview(env);

  if (!input.fleet.hasActiveWork) return false;

  const policy = getDevicePolicy(input.deviceId);
  if (
    !policy ||
    policy.user_id !== input.userId ||
    policy.live_activity_enabled !== 1
  ) {
    return false;
  }

  // Only push-to-start background devices (not actively in foreground).
  if (isDeviceInForeground(policy.device_id, policy.binding_id, nowMs)) {
    return false;
  }

  const startToken = getStartTokenForDevice(policy.device_id);
  if (!startToken || startToken.binding_id !== policy.binding_id) {
    return false;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const started = db
      .transaction(() => {
        // Re-read authoritative installation, policy, session, presence, and
        // start token INSIDE BEGIN IMMEDIATE so a concurrent higher-epoch rebind
        // can NEVER leave a stale-binding `start_pending` row wedged!
        const liveInst = getDeviceInstallation(input.deviceId);
        const livePolicy = getDevicePolicy(input.deviceId);
        if (
          !liveInst ||
          !livePolicy ||
          liveInst.revoked_at_ms !== null ||
          livePolicy.user_id !== input.userId ||
          livePolicy.live_activity_enabled !== 1 ||
          liveInst.current_binding_id !== livePolicy.binding_id ||
          (input.expectedBindingId &&
            livePolicy.binding_id !== input.expectedBindingId)
        ) {
          return false;
        }
        if (
          !isUserSessionAlive(livePolicy.user_id, livePolicy.session_id, nowMs)
        ) {
          return false;
        }
        if (
          isDeviceInForeground(
            livePolicy.device_id,
            livePolicy.binding_id,
            nowMs,
          )
        ) {
          return false;
        }
        const liveStartToken = getStartTokenForDevice(livePolicy.device_id);
        if (
          !liveStartToken ||
          liveStartToken.binding_id !== livePolicy.binding_id ||
          liveStartToken.session_id !== livePolicy.session_id
        ) {
          return false;
        }

        const existing = getDeviceState(input.userId, livePolicy.device_id);
        if (existing && existing.state !== 'idle') return false;
        if (existing && existing.user_dismissed_instance_id !== null) {
          // User dismissed island; suppress auto-start until active work drops to 0 and restarts.
          return false;
        }

        const newInstance = randomHex16();
        const startAttemptId = randomNonZeroHex12();
        const startExpiresAtMs = nowMs + REMOTE_START_EXPIRES_MS;

        const cas = !existing
          ? casTemplateB1({
              userId: input.userId,
              deviceId: livePolicy.device_id,
              sessionId: livePolicy.session_id,
              bindingId: livePolicy.binding_id,
              claimSource: 'remote',
              newInstance,
              policyPrivacyEpoch: livePolicy.privacy_epoch,
              nextTs: Math.max(1, nowSec),
              startAttemptId,
              startExpiresAtMs,
              nowMs,
            })
          : casTemplateB2({
              userId: input.userId,
              deviceId: livePolicy.device_id,
              sessionId: livePolicy.session_id,
              bindingId: livePolicy.binding_id,
              claimSource: 'remote',
              newInstance,
              policyPrivacyEpoch: livePolicy.privacy_epoch,
              nextTs: Math.max(1, nowSec),
              startAttemptId,
              startExpiresAtMs,
              isTimeoutRetry: input.isTimeoutRetry ? 1 : 0,
              expectedRowVersion: existing.row_version,
              nowMs,
            });
        if (!cas) return null;

        const contentState = buildContentStateForDevice({
          fleet: input.fleet,
          policy: livePolicy,
          globalHidePreview: globalHide,
          rev: cas.last_rev,
          eventTs: cas.last_event_ts,
          nowMs,
        });

        const built = buildLiveActivityStartPayload({
          attributes: {
            accountHash: livePolicy.account_hash,
            bindingTag: livePolicy.binding_tag,
            fleetInstanceId: newInstance,
            privacyEpoch: livePolicy.privacy_epoch,
            startAttemptId,
          },
          state: contentState,
          timestampSec: cas.last_event_ts,
        });
        if (!built.ok) {
          logger.warn(
            { reason: built.reason, deviceId: livePolicy.device_id },
            'Live Activity start payload rejected by budget guard',
          );
          return false;
        }

        enqueueOutboxEvent({
          userId: input.userId,
          deviceId: livePolicy.device_id,
          sessionId: livePolicy.session_id,
          bindingId: livePolicy.binding_id,
          fleetInstanceId: newInstance,
          startAttemptId,
          eventKind: 'start',
          targetRev: cas.last_rev,
          targetEventTs: cas.last_event_ts,
          payloadJson: built.json,
          nowMs,
        });
        return true;
      })
      .immediate();

    if (started !== null) return started;
  }
  return false;
}

export function transitionActiveDeviceToEnding(input: {
  userId: string;
  deviceId: string;
  fleet: AggregatedUserFleet;
  restartAfterEnd: boolean;
  nowMs?: number;
}): boolean {
  const db = getApnsLiveActivityDatabase();
  if (!db) return false;
  const nowMs = input.nowMs ?? currentNowMs();
  const nowSec = Math.floor(nowMs / 1000);
  const globalHide = resolveGlobalHidePreview(currentEnv());

  for (let attempt = 0; attempt < 2; attempt++) {
    const done = db
      .transaction(() => {
        const policy = getDevicePolicy(input.deviceId);
        const state = getDeviceState(input.userId, input.deviceId);
        if (
          !policy ||
          !state ||
          state.binding_id !== policy.binding_id ||
          state.state !== 'active'
        ) {
          return false;
        }
        const nextRev = state.last_rev + 1;
        const nextTs = Math.max(nowSec, state.last_event_ts + 1);
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: policy.session_id,
          bindingId: policy.binding_id,
          expectedInstance: state.fleet_instance_id,
          expectedState: 'active',
          expectedActivityId: state.primary_activity_id,
          expectedRowVersion: state.row_version,
          nextState: 'ending',
          primaryActivityId: state.primary_activity_id,
          nextRestartAfterEnd: input.restartAfterEnd ? 1 : 0,
          nextRev,
          nextTs,
          nowMs,
        });
        if (!cas) return null;

        lastPublishedProjectionHash.delete(input.deviceId);
        deleteOutboxRowsByStatus(
          input.userId,
          input.deviceId,
          state.fleet_instance_id,
          ['pending', 'claimed'],
          'update',
        );

        const endState = buildContentStateForDevice({
          fleet: input.fleet,
          policy,
          globalHidePreview: globalHide,
          rev: cas.last_rev,
          eventTs: cas.last_event_ts,
          nowMs,
        });
        const built = buildLiveActivityEndPayload({
          state: endState,
          timestampSec: cas.last_event_ts,
        });
        if (built.ok) {
          enqueueOutboxEvent({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: policy.session_id,
            bindingId: policy.binding_id,
            fleetInstanceId: state.fleet_instance_id,
            eventKind: 'end',
            targetRev: cas.last_rev,
            targetEventTs: cas.last_event_ts,
            payloadJson: built.json,
            nowMs,
          });
        }
        return true;
      })
      .immediate();

    if (done !== null) return done;
  }
  return false;
}

export function publishUpdateForActiveDevice(input: {
  userId: string;
  deviceId: string;
  fleet: AggregatedUserFleet;
  forceRedacted?: boolean;
  /** True ONLY on an actual `needsYou` increase (promotes update to P1 / priority 10). */
  urgentNeedsYouTransition?: boolean;
  /** True for 210s unchanged-state `stale-date` renewals. */
  isStaleRenewal?: boolean;
  nowMs?: number;
}): boolean {
  const db = getApnsLiveActivityDatabase();
  if (!db) return false;
  const env = currentEnv();
  if (!isLiveActivityGloballyEnabled(env)) return false;
  const nowMs = input.nowMs ?? currentNowMs();
  const nowSec = Math.floor(nowMs / 1000);
  const globalHide = resolveGlobalHidePreview(env);

  for (let attempt = 0; attempt < 2; attempt++) {
    const updated = db
      .transaction(() => {
        const policy = getDevicePolicy(input.deviceId);
        const state = getDeviceState(input.userId, input.deviceId);
        if (
          !policy ||
          !state ||
          state.binding_id !== policy.binding_id ||
          state.state !== 'active'
        ) {
          return false;
        }

        // 7.5h ActivityKit 8h lifetime rollover.
        if (nowMs - state.instance_started_at_ms >= ACTIVITY_ROLLOVER_MS) {
          return 'rollover' as const;
        }

        const previewState = buildContentStateForDevice({
          fleet: input.fleet,
          policy,
          globalHidePreview: globalHide || Boolean(input.forceRedacted),
          rev: state.last_rev + 1,
          eventTs: Math.max(nowSec, state.last_event_ts + 1),
          nowMs,
        });

        // Suppress unchanged Fleet projections until the 210s stale-date renewal
        // (storing ONLY a SHA-256 digest per deviceId so zero plaintext task
        // details ever persist in memory!).
        const projDigest = crypto
          .createHash('sha256')
          .update(
            canonicalJsonStringify({
              done: previewState.done,
              failed: previewState.failed,
              items: previewState.items,
              needsYou: previewState.needsYou,
              redacted: previewState.redacted,
              working: previewState.working,
            }),
            'utf8',
          )
          .digest('hex');
        const prevProj = lastPublishedProjectionHash.get(input.deviceId);
        if (
          !input.forceRedacted &&
          !input.isStaleRenewal &&
          prevProj &&
          prevProj.fleetInstanceId === state.fleet_instance_id &&
          prevProj.digest === projDigest
        ) {
          return false;
        }

        const nextRev = state.last_rev + 1;
        const nextTs = Math.max(nowSec, state.last_event_ts + 1);
        const cas = casTemplateA({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: policy.session_id,
          bindingId: policy.binding_id,
          expectedInstance: state.fleet_instance_id,
          expectedState: 'active',
          expectedActivityId: state.primary_activity_id,
          expectedRowVersion: state.row_version,
          nextState: 'active',
          primaryActivityId: state.primary_activity_id,
          nextRestartAfterEnd: state.restart_after_end ? 1 : 0,
          nextRev,
          nextTs,
          nowMs,
        });
        if (!cas) return null;

        const contentState = {
          ...previewState,
          rev: cas.last_rev,
          eventTs: cas.last_event_ts,
        };
        lastPublishedProjectionHash.set(input.deviceId, {
          fleetInstanceId: state.fleet_instance_id,
          digest: projDigest,
        });

        const built = buildLiveActivityUpdatePayload({
          state: contentState,
          timestampSec: cas.last_event_ts,
        });
        if (built.ok) {
          // Supersede older unsent updates for this instance.
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            state.fleet_instance_id,
            ['pending'],
            'update',
          );
          const outboxId = enqueueOutboxEvent({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: policy.session_id,
            bindingId: policy.binding_id,
            fleetInstanceId: state.fleet_instance_id,
            eventKind: 'update',
            targetRev: cas.last_rev,
            targetEventTs: cas.last_event_ts,
            payloadJson: built.json,
            nowMs,
          });
          if (input.urgentNeedsYouTransition) {
            urgentUpdateOutboxIds.add(outboxId);
          }
        }

        const freshState = getDeviceState(input.userId, input.deviceId);
        pushWsFleetSnapshot(policy, freshState, contentState, globalHide);
        return true;
      })
      .immediate();

    if (updated === 'rollover') {
      return transitionActiveDeviceToEnding({
        userId: input.userId,
        deviceId: input.deviceId,
        fleet: input.fleet,
        restartAfterEnd: input.fleet.hasActiveWork,
        nowMs,
      });
    }
    if (updated !== null) return updated;
  }
  return false;
}

/**
 * Reconcile a single device against the user's current aggregated fleet state
 * (covers `0→>0`, `>0→0` with all Outbox-present/absent `start_pending` paths,
 * privacy-epoch-guarded `pending_end` clearing, and active updates).
 */
export function syncDeviceWithFleet(input: {
  userId: string;
  deviceId: string;
  fleet: AggregatedUserFleet;
  urgentNeedsYouTransition?: boolean;
  nowMs?: number;
}): void {
  const db = getApnsLiveActivityDatabase();
  if (!db) return;
  const nowMs = input.nowMs ?? currentNowMs();
  const nowSec = Math.floor(nowMs / 1000);
  const globalHide = resolveGlobalHidePreview(currentEnv());
  const policy = getDevicePolicy(input.deviceId);
  if (!policy || policy.user_id !== input.userId) return;

  const state = getDeviceState(input.userId, input.deviceId);

  if (!input.fleet.hasActiveWork) {
    // Active work dropped to zero (>0 -> 0).
    if (!state) {
      const contentState = buildContentStateForDevice({
        fleet: input.fleet,
        policy,
        globalHidePreview: globalHide,
        rev: 0,
        eventTs: nowSec,
        nowMs,
      });
      pushWsFleetSnapshot(policy, undefined, contentState, globalHide);
      return;
    }

    if (state.state === 'idle') {
      if (
        state.start_retry_count_in_cycle > 0 ||
        state.next_start_allowed_at_ms !== null ||
        state.user_dismissed_instance_id !== null
      ) {
        casTemplateC({
          userId: input.userId,
          deviceId: input.deviceId,
          sessionId: policy.session_id,
          bindingId: policy.binding_id,
          expectedState: 'idle',
          expectedRowVersion: state.row_version,
          expectedInstance: state.fleet_instance_id,
          nextState: 'idle',
          nextClaimSource: null,
          nextPrimaryActivityId: null,
          nextStartAttemptId: null,
          nextStartExpiresAtMs: null,
          nextPendingEnd: 0,
          nextRestartAfterEnd: 0,
          nextEndRetryCount: 0,
          nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
          nextStartAllowedAtMs: null,
          nextRetryCountInCycle: 0,
          nextTimedOutInstanceId: state.last_timed_out_instance_id,
          nextTimedOutAttemptId: state.last_timed_out_attempt_id,
          nextLateAcceptUntilMs: state.late_accept_until_ms,
          nextDismissedId: null,
          nowMs,
        });
      }
      const freshIdle = getDeviceState(input.userId, input.deviceId);
      const idleContentState = buildContentStateForDevice({
        fleet: input.fleet,
        policy,
        globalHidePreview: globalHide,
        rev: freshIdle?.last_rev ?? state.last_rev,
        eventTs: freshIdle?.last_event_ts ?? nowSec,
        nowMs,
      });
      pushWsFleetSnapshot(policy, freshIdle, idleContentState, globalHide);
      return;
    }

    if (state.state === 'start_pending') {
      db.transaction(() => {
        const fresh = getDeviceState(input.userId, input.deviceId);
        if (!fresh || fresh.state !== 'start_pending') return;
        const outboxRows = listOutboxRowsForInstance(
          input.userId,
          input.deviceId,
          fresh.fleet_instance_id,
        );
        const unsentRemote =
          fresh.claim_source === 'remote' &&
          outboxRows.length > 0 &&
          outboxRows.every(
            (r) =>
              r.delivery_status === 'pending' ||
              r.delivery_status === 'claimed',
          );
        if (unsentRemote) {
          // ① Remote Outbox still pending/claimed → cancel Outbox & reset idle (no late-accept).
          deleteOutboxRowsByStatus(
            input.userId,
            input.deviceId,
            fresh.fleet_instance_id,
            ['pending', 'claimed'],
          );
          casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: policy.session_id,
            bindingId: policy.binding_id,
            expectedState: 'start_pending',
            expectedRowVersion: fresh.row_version,
            expectedInstance: fresh.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: fresh.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: null,
            nextRetryCountInCycle: 0,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: null,
            nowMs,
          });
        } else {
          // ② Remote sending/unknown/accepted OR Outbox cleaned after 200 OR local claim →
          // set pending_end = 1 AND reset cycle retry budget/cooldown on active->zero!
          casTemplateC({
            userId: input.userId,
            deviceId: input.deviceId,
            sessionId: policy.session_id,
            bindingId: policy.binding_id,
            expectedState: 'start_pending',
            expectedRowVersion: fresh.row_version,
            expectedInstance: fresh.fleet_instance_id,
            nextState: 'start_pending',
            nextClaimSource: fresh.claim_source,
            nextPrimaryActivityId: fresh.primary_activity_id,
            nextStartAttemptId: fresh.start_attempt_id,
            nextStartExpiresAtMs: fresh.start_expires_at_ms,
            nextPendingEnd: 1,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: fresh.end_retry_count,
            nextEndUnconfirmedUntilMs: fresh.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: null,
            nextRetryCountInCycle: 0,
            nextTimedOutInstanceId: fresh.last_timed_out_instance_id,
            nextTimedOutAttemptId: fresh.last_timed_out_attempt_id,
            nextLateAcceptUntilMs: fresh.late_accept_until_ms,
            nextDismissedId: fresh.user_dismissed_instance_id,
            nowMs,
          });
        }
      }).immediate();
      const freshAfterPending = getDeviceState(input.userId, input.deviceId);
      const pendingEndContent = buildContentStateForDevice({
        fleet: input.fleet,
        policy,
        globalHidePreview: globalHide,
        rev: freshAfterPending?.last_rev ?? state.last_rev,
        eventTs: freshAfterPending?.last_event_ts ?? nowSec,
        nowMs,
      });
      pushWsFleetSnapshot(
        policy,
        freshAfterPending,
        pendingEndContent,
        globalHide,
      );
      return;
    }

    if (state.state === 'active') {
      transitionActiveDeviceToEnding({
        userId: input.userId,
        deviceId: input.deviceId,
        fleet: input.fleet,
        restartAfterEnd: false,
        nowMs,
      });
    }
    // Always publish the committed terminal/empty Fleet snapshot to bound WS
    // clients so foreground islands converge even when APNs is unavailable!
    const freshTerminal = getDeviceState(input.userId, input.deviceId);
    const terminalContentState = buildContentStateForDevice({
      fleet: input.fleet,
      policy,
      globalHidePreview: globalHide,
      rev: freshTerminal?.last_rev ?? state.last_rev,
      eventTs: freshTerminal?.last_event_ts ?? nowSec,
      nowMs,
    });
    pushWsFleetSnapshot(
      policy,
      freshTerminal,
      terminalContentState,
      globalHide,
    );
    return;
  }

  // Active work > 0.
  if (!state || state.state === 'idle') {
    evaluateRemoteStartForDevice({
      userId: input.userId,
      deviceId: input.deviceId,
      fleet: input.fleet,
      nowMs,
    });
    const fresh = getDeviceState(input.userId, input.deviceId);
    const contentState = buildContentStateForDevice({
      fleet: input.fleet,
      policy,
      globalHidePreview: globalHide,
      rev: fresh?.last_rev ?? 0,
      eventTs: fresh?.last_event_ts ?? nowSec,
      nowMs,
    });
    pushWsFleetSnapshot(policy, fresh, contentState, globalHide);
    return;
  }

  if (state.state === 'start_pending') {
    // ③ Only clear pending_end=0 when privacy_epoch STILL matches & LA enabled!
    // NEVER clear pending_end=1 set by privacy_epoch advancement!
    if (
      state.pending_end === 1 &&
      state.created_privacy_epoch === policy.privacy_epoch &&
      policy.live_activity_enabled === 1
    ) {
      casTemplateC({
        userId: input.userId,
        deviceId: input.deviceId,
        sessionId: policy.session_id,
        bindingId: policy.binding_id,
        expectedState: 'start_pending',
        expectedRowVersion: state.row_version,
        expectedInstance: state.fleet_instance_id,
        nextState: 'start_pending',
        nextClaimSource: state.claim_source,
        nextPrimaryActivityId: state.primary_activity_id,
        nextStartAttemptId: state.start_attempt_id,
        nextStartExpiresAtMs: state.start_expires_at_ms,
        nextPendingEnd: 0,
        nextRestartAfterEnd: state.restart_after_end ? 1 : 0,
        nextEndRetryCount: state.end_retry_count,
        nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
        nextStartAllowedAtMs: state.next_start_allowed_at_ms,
        nextRetryCountInCycle: state.start_retry_count_in_cycle,
        nextTimedOutInstanceId: state.last_timed_out_instance_id,
        nextTimedOutAttemptId: state.last_timed_out_attempt_id,
        nextLateAcceptUntilMs: state.late_accept_until_ms,
        nextDismissedId: state.user_dismissed_instance_id,
        nowMs,
      });
    }
    return;
  }

  if (state.state === 'active') {
    publishUpdateForActiveDevice({
      userId: input.userId,
      deviceId: input.deviceId,
      fleet: input.fleet,
      urgentNeedsYouTransition: input.urgentNeedsYouTransition,
      nowMs,
    });
    return;
  }

  if (
    state.state === 'ending' &&
    state.restart_after_end === 0 &&
    policy.live_activity_enabled === 1
  ) {
    casTemplateC({
      userId: input.userId,
      deviceId: input.deviceId,
      sessionId: policy.session_id,
      bindingId: policy.binding_id,
      expectedState: 'ending',
      expectedRowVersion: state.row_version,
      expectedInstance: state.fleet_instance_id,
      nextState: 'ending',
      nextClaimSource: state.claim_source,
      nextPrimaryActivityId: state.primary_activity_id,
      nextStartAttemptId: state.start_attempt_id,
      nextStartExpiresAtMs: state.start_expires_at_ms,
      nextPendingEnd: state.pending_end ? 1 : 0,
      nextRestartAfterEnd: 1,
      nextEndRetryCount: state.end_retry_count,
      nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
      nextStartAllowedAtMs: state.next_start_allowed_at_ms,
      nextRetryCountInCycle: state.start_retry_count_in_cycle,
      nextTimedOutInstanceId: state.last_timed_out_instance_id,
      nextTimedOutAttemptId: state.last_timed_out_attempt_id,
      nextLateAcceptUntilMs: state.late_accept_until_ms,
      nextDismissedId: state.user_dismissed_instance_id,
      nowMs,
    });
  }
}

// ─── Outbox Execution & 5s Patrol Loop (Rollout-Owned) ──────────────────

async function dispatchSingleOutboxRow(
  row: ApnsLiveActivityOutboxRow,
): Promise<void> {
  const nowMs = currentNowMs();
  const claim = claimOutboxRow(row.id, nowMs);
  if (!claim) return;

  pusherDeps.faultHooks?.afterClaim?.(claim.id, claim.owner_token);

  const sending = acquireOutboxSendingRights(
    claim.id,
    claim.owner_token,
    currentNowMs(),
  );
  if (!sending.allowed || !sending.row) return;
  const lockedRow = sending.row;

  pusherDeps.faultHooks?.afterMarkSending?.(lockedRow);

  const env = currentEnv();
  const cfg = resolveApnsConfig(env);
  if (!cfg || cfg.mode !== 'direct') {
    // Route unsendable rows through owner-fenced business settlement so
    // `start` resets to idle and `end` enters bounded quarantine instead of
    // leaving device_state stuck!
    handleOutboxDeliveryFailure(lockedRow, claim.owner_token, undefined, {
      ok: false,
      deliveryState: 'not_sent',
      statusCode: 400,
      reason: 'apns_direct_unconfigured',
      attemptStartedAtMs: currentNowMs(),
    });
    return;
  }

  // Honor APNS_LIVE_ACTIVITY_ENABLED=false emergency switch for `start` and `update`
  // while still permitting necessary `end` cleanup!
  if (lockedRow.event_kind !== 'end' && !isLiveActivityGloballyEnabled(env)) {
    handleOutboxDeliveryFailure(lockedRow, claim.owner_token, undefined, {
      ok: false,
      deliveryState: 'not_sent',
      statusCode: 400,
      reason: 'live_activity_disabled',
      attemptStartedAtMs: currentNowMs(),
    });
    return;
  }

  const apnsId = crypto.randomUUID();
  let lastVerifiedTokenRow: ApnsLiveActivityTokenRow | undefined;

  /**
   * Re-authorize Outbox ownership, authoritative device_state, token
   * registration_id, active binding/session, topic allowlist, global disable
   * switch, privacy policy, and lease expiration — invoked BOTH before pool
   * enqueue AND synchronously inside `pool.send.beforeWrite` right before
   * every physical HTTP/2 `session.request()` write (RFC-0002 §2.1(5))!
   */
  const authorizeAndBuildForWrite = ():
    | { ok: false; reason: string }
    | {
        ok: true;
        tokenRow: ApnsLiveActivityTokenRow;
        origin: string;
        headers: Record<string, string>;
        bodyBytes: Buffer;
        priorityClass: ApnsPriorityClass;
      } => {
    const writeNowMs = currentNowMs();
    const writeNowSec = Math.floor(writeNowMs / 1000);
    const writeEnv = currentEnv();
    const globalHide = resolveGlobalHidePreview(writeEnv);

    if (
      lockedRow.event_kind !== 'end' &&
      !isLiveActivityGloballyEnabled(writeEnv)
    ) {
      return { ok: false, reason: 'live_activity_disabled' };
    }

    const liveOutbox = getOutboxRow(lockedRow.id);
    if (
      !liveOutbox ||
      liveOutbox.delivery_status !== 'sending' ||
      liveOutbox.owner_token !== claim.owner_token
    ) {
      return { ok: false, reason: 'outbox_ownership_lost' };
    }

    // Use LIVE `liveOutbox.session_id` so password-change session migration
    // does not spuriously fail binding verification!
    const bindingCheck = verifyDeviceBindingForDelivery({
      deviceId: liveOutbox.device_id,
      bindingId: liveOutbox.binding_id,
      userId: liveOutbox.user_id,
      sessionId: liveOutbox.session_id,
      nowMs: writeNowMs,
    });
    if (!bindingCheck.valid || !bindingCheck.policy) {
      return { ok: false, reason: 'binding_invalid_before_send' };
    }
    const policy = bindingCheck.policy;

    const state = getDeviceState(liveOutbox.user_id, liveOutbox.device_id);
    if (
      !state ||
      state.binding_id !== liveOutbox.binding_id ||
      state.fleet_instance_id !== liveOutbox.fleet_instance_id
    ) {
      return { ok: false, reason: 'state_superseded_before_send' };
    }

    if (liveOutbox.event_kind === 'start') {
      if (
        state.state !== 'start_pending' ||
        state.claim_source !== 'remote' ||
        state.pending_end !== 0 ||
        state.start_attempt_id !== liveOutbox.start_attempt_id ||
        policy.live_activity_enabled !== 1 ||
        state.created_privacy_epoch !== policy.privacy_epoch
      ) {
        return { ok: false, reason: 'start_no_longer_valid_before_send' };
      }
      // Recheck foreground presence and live active work right before write!
      if (
        isDeviceInForeground(
          liveOutbox.device_id,
          liveOutbox.binding_id,
          writeNowMs,
        )
      ) {
        return { ok: false, reason: 'device_in_foreground_before_write' };
      }
      const liveStartFleet = currentAggregate(liveOutbox.user_id, writeNowMs);
      if (!liveStartFleet.hasActiveWork) {
        return { ok: false, reason: 'no_active_work_before_write' };
      }
    } else if (liveOutbox.event_kind === 'update') {
      if (
        state.state !== 'active' ||
        state.last_rev !== liveOutbox.target_rev ||
        policy.live_activity_enabled !== 1
      ) {
        return { ok: false, reason: 'update_superseded_before_send' };
      }
    } else if (
      state.state !== 'ending' ||
      state.last_rev !== liveOutbox.target_rev
    ) {
      return { ok: false, reason: 'end_already_finalized_before_send' };
    }

    const tokenRow =
      liveOutbox.event_kind === 'start'
        ? getStartTokenForDevice(liveOutbox.device_id)
        : state.primary_activity_id
          ? getUpdateTokenForActivity(
              liveOutbox.device_id,
              state.primary_activity_id,
            )
          : undefined;
    if (!tokenRow || tokenRow.binding_id !== liveOutbox.binding_id) {
      return { ok: false, reason: 'missing_live_activity_token' };
    }
    if (isPermanentApnsQuarantineReason(tokenRow.last_error_reason)) {
      return { ok: false, reason: 'token_permanently_quarantined' };
    }
    if (
      lastVerifiedTokenRow &&
      (tokenRow.registration_id !== lastVerifiedTokenRow.registration_id ||
        tokenRow.token !== lastVerifiedTokenRow.token)
    ) {
      return { ok: false, reason: 'token_rotated_before_write' };
    }

    // Enforce server bundle allowlist before building `<bundle_id>.push-type.liveactivity`!
    const effectiveBundle = tokenRow.bundle_id || cfg.defaultBundleId;
    if (!isBundleIdAllowedByServer(effectiveBundle, writeEnv)) {
      return { ok: false, reason: 'bundle_id_not_allowed' };
    }
    const topic = `${effectiveBundle}.push-type.liveactivity`;
    const origin =
      tokenRow.environment === 'sandbox'
        ? APNS_SANDBOX_ORIGIN
        : APNS_PRODUCTION_ORIGIN;

    let effectiveBodyJson = lockedRow.payload_json;
    let expirationSec = writeNowSec + 300;
    let apnsPriority: '10' | '5' = '5';
    let priorityClass: ApnsPriorityClass = 'P3';

    const isPayloadStrictlyRedacted = (rawJson: string): boolean => {
      try {
        const parsed = JSON.parse(rawJson) as {
          aps?: { 'content-state'?: { redacted?: unknown; items?: unknown } };
        };
        return parsed?.aps?.['content-state']?.redacted === true;
      } catch {
        return false;
      }
    };

    const buildFailClosedRedactedStart = ():
      | { ok: true; json: string }
      | { ok: false; reason: string } => {
      let counts = { needsYou: 0, working: 0, failed: 0, done: 0 };
      try {
        const fleet = currentAggregate(lockedRow.user_id, writeNowMs);
        counts = {
          needsYou: fleet.needsYou,
          working: fleet.working,
          failed: fleet.failed,
          done: fleet.done,
        };
      } catch {
        // Fall back to safe minimal zero counts rather than leaking plaintext.
      }
      const redactedState = buildRedactedFleetState({
        rev: lockedRow.target_rev,
        eventTs: lockedRow.target_event_ts,
        ...counts,
      });
      const rebuilt = buildLiveActivityStartPayload({
        attributes: {
          accountHash: policy.account_hash,
          bindingTag: policy.binding_tag,
          fleetInstanceId: lockedRow.fleet_instance_id,
          privacyEpoch: state.created_privacy_epoch,
          startAttemptId: lockedRow.start_attempt_id ?? randomNonZeroHex12(),
        },
        state: redactedState,
        timestampSec: lockedRow.target_event_ts,
      });
      return rebuilt.ok
        ? { ok: true, json: rebuilt.json }
        : { ok: false, reason: rebuilt.reason };
    };

    const buildFailClosedRedactedUpdate = ():
      | { ok: true; json: string }
      | { ok: false; reason: string } => {
      let counts = { needsYou: 0, working: 0, failed: 0, done: 0 };
      try {
        const fleet = currentAggregate(lockedRow.user_id, writeNowMs);
        counts = {
          needsYou: fleet.needsYou,
          working: fleet.working,
          failed: fleet.failed,
          done: fleet.done,
        };
      } catch {
        // Safe minimal zero counts rather than leaking plaintext.
      }
      const redactedState = buildRedactedFleetState({
        rev: lockedRow.target_rev,
        eventTs: lockedRow.target_event_ts,
        ...counts,
      });
      const rebuilt = buildLiveActivityUpdatePayload({
        state: redactedState,
        timestampSec: lockedRow.target_event_ts,
      });
      return rebuilt.ok
        ? { ok: true, json: rebuilt.json }
        : { ok: false, reason: rebuilt.reason };
    };

    if (lockedRow.event_kind === 'start') {
      apnsPriority = '10';
      priorityClass = 'P1';
      const startExpiresAtMs =
        state.start_expires_at_ms ?? writeNowMs + 600_000;
      const isPlaintext = isPolicyPlaintextAllowed(
        policy,
        globalHide,
        writeNowMs,
      );
      let exp = computeLiveActivityStartExpirationSec({
        nowSec: writeNowSec,
        startExpiresAtMs,
        isPlaintext,
        fullPreviewLeaseUntilMs: policy.full_preview_lease_until_ms,
      });
      if (exp <= writeNowSec) {
        if (Math.floor(startExpiresAtMs / 1000) <= writeNowSec) {
          return { ok: false, reason: 'start_window_expired' };
        }
        const rebuilt = buildFailClosedRedactedStart();
        if (!rebuilt.ok) return { ok: false, reason: rebuilt.reason };
        effectiveBodyJson = rebuilt.json;
        exp = computeLiveActivityStartExpirationSec({
          nowSec: writeNowSec,
          startExpiresAtMs,
          isPlaintext: false,
        });
      } else if (
        !isPlaintext &&
        !isPayloadStrictlyRedacted(effectiveBodyJson)
      ) {
        // Fail-closed: whenever plaintext is disallowed and stored payload is
        // not strictly verified `redacted === true`, ALWAYS rebuild or abort!
        const rebuilt = buildFailClosedRedactedStart();
        if (!rebuilt.ok) return { ok: false, reason: rebuilt.reason };
        effectiveBodyJson = rebuilt.json;
      } else if (isPlaintext) {
        // Recompute authorized plaintext projection right before physical write
        // so revoked Host workspace items can NEVER leak from a queued Outbox row!
        try {
          const freshFleet = currentAggregate(lockedRow.user_id, writeNowMs);
          const freshState = buildContentStateForDevice({
            fleet: freshFleet,
            policy,
            globalHidePreview: globalHide,
            rev: lockedRow.target_rev,
            eventTs: lockedRow.target_event_ts,
            nowMs: writeNowMs,
          });
          const rebuiltPlain = buildLiveActivityStartPayload({
            attributes: {
              accountHash: policy.account_hash,
              bindingTag: policy.binding_tag,
              fleetInstanceId: lockedRow.fleet_instance_id,
              privacyEpoch: state.created_privacy_epoch,
              startAttemptId:
                lockedRow.start_attempt_id ?? randomNonZeroHex12(),
            },
            state: freshState,
            timestampSec: lockedRow.target_event_ts,
          });
          if (!rebuiltPlain.ok) {
            return { ok: false, reason: rebuiltPlain.reason };
          }
          effectiveBodyJson = rebuiltPlain.json;
        } catch {
          return { ok: false, reason: 'plaintext_reauthorization_failed' };
        }
      }
      expirationSec = exp;
    } else if (lockedRow.event_kind === 'end') {
      apnsPriority = '10';
      priorityClass = 'P0';
      // Re-apply current privacy policy & lease expiration clamping on every
      // physical `end` attempt (RFC-0002 §§2.1 & 2.5) while preserving terminal
      // `rev` and `eventTs`!
      const isPlaintext = isPolicyPlaintextAllowed(
        policy,
        globalHide,
        writeNowMs,
      );
      const leaseExpSec =
        isPlaintext && policy.full_preview_lease_until_ms !== null
          ? Math.floor(policy.full_preview_lease_until_ms / 1000)
          : Number.POSITIVE_INFINITY;
      const clampedExp = Math.min(writeNowSec + 600, leaseExpSec);
      const mustRedactEnd = !isPlaintext || clampedExp <= writeNowSec;

      let preservedDone = 0;
      let preservedFailed = 0;
      try {
        const parsed = JSON.parse(effectiveBodyJson) as {
          aps?: { 'content-state'?: { done?: unknown; failed?: unknown } };
        };
        const cs = parsed?.aps?.['content-state'];
        if (typeof cs?.done === 'number' && Number.isFinite(cs.done)) {
          preservedDone = Math.max(0, Math.floor(cs.done));
        }
        if (typeof cs?.failed === 'number' && Number.isFinite(cs.failed)) {
          preservedFailed = Math.max(0, Math.floor(cs.failed));
        }
      } catch {
        /* fallback to 0/0 */
      }

      const endState: HCFleetState = {
        v: 2,
        rev: lockedRow.target_rev,
        eventTs: lockedRow.target_event_ts,
        redacted: mustRedactEnd,
        needsYou: 0,
        working: 0,
        failed: preservedFailed,
        done: preservedDone,
        items: [],
      };
      const hasVisibleTerminalOutcome =
        preservedDone > 0 || preservedFailed > 0;
      const rebuiltEnd = buildLiveActivityEndPayload({
        state: endState,
        timestampSec: lockedRow.target_event_ts,
        ...(hasVisibleTerminalOutcome ? {} : { dismissalDateSec: writeNowSec }),
      });
      if (!rebuiltEnd.ok) {
        return { ok: false, reason: rebuiltEnd.reason };
      }
      effectiveBodyJson = rebuiltEnd.json;
      expirationSec = mustRedactEnd ? writeNowSec + 600 : clampedExp;
    } else {
      // `update`: recheck plaintext lease and clamp expiration to lease!
      const isPlaintext = isPolicyPlaintextAllowed(
        policy,
        globalHide,
        writeNowMs,
      );
      const leaseExpSec =
        isPlaintext && policy.full_preview_lease_until_ms !== null
          ? Math.floor(policy.full_preview_lease_until_ms / 1000)
          : Number.POSITIVE_INFINITY;
      const clampedExp = Math.min(writeNowSec + 300, leaseExpSec);
      const mustRedact = !isPlaintext || clampedExp <= writeNowSec;

      if (mustRedact) {
        if (!isPayloadStrictlyRedacted(effectiveBodyJson)) {
          // Fail-closed: NEVER ship unverified or plaintext body when redacted is required!
          const rebuilt = buildFailClosedRedactedUpdate();
          if (!rebuilt.ok) return { ok: false, reason: rebuilt.reason };
          effectiveBodyJson = rebuilt.json;
        }
        expirationSec = writeNowSec + 300;
      } else {
        // Recompute authorized plaintext projection right before physical write
        // so revoked Host workspace items can NEVER leak from a queued Outbox row!
        try {
          const freshFleet = currentAggregate(lockedRow.user_id, writeNowMs);
          const freshState = buildContentStateForDevice({
            fleet: freshFleet,
            policy,
            globalHidePreview: globalHide,
            rev: lockedRow.target_rev,
            eventTs: lockedRow.target_event_ts,
            nowMs: writeNowMs,
          });
          const rebuiltPlain = buildLiveActivityUpdatePayload({
            state: freshState,
            timestampSec: lockedRow.target_event_ts,
          });
          if (!rebuiltPlain.ok) {
            return { ok: false, reason: rebuiltPlain.reason };
          }
          effectiveBodyJson = rebuiltPlain.json;
        } catch {
          return { ok: false, reason: 'plaintext_reauthorization_failed' };
        }
        expirationSec = clampedExp;
      }

      // Reserve P1 / priority 10 strictly for genuine `needsYou` transitions
      // (routine updates & 210s stale-date renewals stay P3 / priority 5!).
      if (urgentUpdateOutboxIds.has(lockedRow.id)) {
        apnsPriority = '10';
        priorityClass = 'P1';
      }
    }

    lastVerifiedTokenRow = tokenRow;
    return {
      ok: true,
      tokenRow,
      origin,
      headers: {
        'apns-id': apnsId,
        'apns-topic': topic,
        'apns-push-type': 'liveactivity',
        'apns-priority': apnsPriority,
        'apns-expiration': String(expirationSec),
      },
      bodyBytes: Buffer.from(effectiveBodyJson, 'utf8'),
      priorityClass,
    };
  };

  const initial = authorizeAndBuildForWrite();
  if (!initial.ok) {
    urgentUpdateOutboxIds.delete(lockedRow.id);
    // Route ALL unsendable rejections through owner-fenced business settlement!
    handleOutboxDeliveryFailure(lockedRow, claim.owner_token, undefined, {
      ok: false,
      deliveryState: 'not_sent',
      statusCode:
        initial.reason === 'missing_live_activity_token' ? undefined : 400,
      reason: initial.reason,
      attemptStartedAtMs: currentNowMs(),
    });
    return;
  }

  const sendResult = pusherDeps.sendLiveActivityPush
    ? await pusherDeps.sendLiveActivityPush({
        outboxRow: lockedRow,
        tokenRow: initial.tokenRow,
        headers: initial.headers,
        bodyBytes: initial.bodyBytes,
        priorityClass: initial.priorityClass,
        config: cfg,
      })
    : await currentPool().send({
        origin: initial.origin,
        deviceToken: initial.tokenRow.token,
        headers: initial.headers,
        bodyBytes: initial.bodyBytes,
        priorityClass: initial.priorityClass,
        coalesceKey:
          initial.priorityClass === 'P3'
            ? `${lockedRow.device_id}:${initial.tokenRow.activity_id ?? 'start'}`
            : undefined,
        config: cfg,
        env,
        beforeWrite: () => {
          const fresh = authorizeAndBuildForWrite();
          if (!fresh.ok) return { ok: false, reason: fresh.reason };
          return {
            ok: true,
            headers: fresh.headers,
            bodyBytes: fresh.bodyBytes,
          };
        },
      });

  urgentUpdateOutboxIds.delete(lockedRow.id);
  pusherDeps.faultHooks?.afterSendBeforeSettle?.(lockedRow, sendResult);

  if (sendResult.ok) {
    handleOutboxDeliverySuccess(lockedRow, claim.owner_token, initial.tokenRow);
  } else {
    handleOutboxDeliveryFailure(
      lockedRow,
      claim.owner_token,
      initial.tokenRow,
      sendResult,
    );
  }
}

function handleOutboxDeliverySuccess(
  row: ApnsLiveActivityOutboxRow,
  claimToken: string,
  tokenRow: ApnsLiveActivityTokenRow,
): void {
  const nowMs = currentNowMs();
  let triggerRestart = false;

  settleOutboxSendingRow(
    {
      id: row.id,
      claimToken,
      nextStatus: 'accepted',
      deleteAfterTransition: true,
      nowMs,
    },
    (currentRow) => {
      markLiveActivityTokenSuccess(
        tokenRow.token,
        tokenRow.registration_id,
        nowMs,
      );

      if (currentRow.event_kind === 'end') {
        const state = getDeviceState(currentRow.user_id, currentRow.device_id);
        if (
          !state ||
          state.state !== 'ending' ||
          state.fleet_instance_id !== currentRow.fleet_instance_id
        ) {
          return;
        }
        // Fence obsolete `end` callbacks: if primary rotation already advanced
        // `state.last_rev > currentRow.target_rev` and enqueued a replacement `end`,
        // leave the newer `end` untouched and finish only this obsolete row!
        if (state.last_rev > currentRow.target_rev) {
          return;
        }
        const latestToken = state.primary_activity_id
          ? getUpdateTokenForActivity(
              currentRow.device_id,
              state.primary_activity_id,
            )
          : undefined;
        if (
          latestToken &&
          latestToken.registration_id !== tokenRow.registration_id
        ) {
          // Token rotated without yet advancing rev: advance via Template A
          // and enqueue replacement `end` using LIVE `currentRow.session_id`!
          const nextRev = state.last_rev + 1;
          const nextTs = Math.max(
            Math.floor(nowMs / 1000),
            state.last_event_ts + 1,
          );
          const cas = casTemplateA({
            userId: currentRow.user_id,
            deviceId: currentRow.device_id,
            sessionId: currentRow.session_id,
            bindingId: currentRow.binding_id,
            expectedInstance: state.fleet_instance_id,
            expectedState: 'ending',
            expectedActivityId: state.primary_activity_id,
            expectedRowVersion: state.row_version,
            nextState: 'ending',
            primaryActivityId: state.primary_activity_id,
            nextRestartAfterEnd: state.restart_after_end ? 1 : 0,
            nextRev,
            nextTs,
            nowMs,
          });
          if (cas) {
            deleteOutboxRowsByStatus(
              currentRow.user_id,
              currentRow.device_id,
              currentRow.fleet_instance_id,
              ['pending', 'claimed'],
              'end',
            );
            const built = buildLiveActivityEndPayload({
              state: {
                v: 2,
                rev: cas.last_rev,
                eventTs: cas.last_event_ts,
                needsYou: 0,
                working: 0,
                failed: 0,
                done: 0,
                redacted: true,
                items: [],
              },
              timestampSec: cas.last_event_ts,
            });
            enqueueOutboxEvent({
              userId: currentRow.user_id,
              deviceId: currentRow.device_id,
              sessionId: currentRow.session_id,
              bindingId: currentRow.binding_id,
              fleetInstanceId: currentRow.fleet_instance_id,
              eventKind: 'end',
              targetRev: cas.last_rev,
              targetEventTs: cas.last_event_ts,
              payloadJson: built.ok ? built.json : currentRow.payload_json,
              nowMs,
            });
          }
          return;
        }

        insertTombstone(
          currentRow.user_id,
          currentRow.device_id,
          currentRow.session_id,
          currentRow.fleet_instance_id,
          nowMs,
        );
        deleteOutboxRowsByStatus(
          currentRow.user_id,
          currentRow.device_id,
          currentRow.fleet_instance_id,
          ['pending', 'claimed', 'unknown'],
        );
        const cas = casTemplateC({
          userId: currentRow.user_id,
          deviceId: currentRow.device_id,
          sessionId: currentRow.session_id,
          bindingId: currentRow.binding_id,
          expectedState: 'ending',
          expectedRowVersion: state.row_version,
          expectedInstance: state.fleet_instance_id,
          nextState: 'idle',
          nextClaimSource: null,
          nextPrimaryActivityId: null,
          nextStartAttemptId: null,
          nextStartExpiresAtMs: null,
          nextPendingEnd: 0,
          // Persist restart intent on `idle` when a draining slot settles an
          // in-flight `end` so the active slot's patrol consumes it!
          nextRestartAfterEnd:
            state.restart_after_end === 1 &&
            (!dispatcherActive || getRolloutRole() !== 'active')
              ? 1
              : 0,
          nextEndRetryCount: 0,
          nextEndUnconfirmedUntilMs: null,
          nextStartAllowedAtMs: state.next_start_allowed_at_ms,
          nextRetryCountInCycle: state.start_retry_count_in_cycle,
          nextTimedOutInstanceId: null,
          nextTimedOutAttemptId: null,
          nextLateAcceptUntilMs: null,
          nextDismissedId: state.user_dismissed_instance_id,
          nowMs,
        });
        if (
          cas &&
          state.restart_after_end === 1 &&
          dispatcherActive &&
          getRolloutRole() === 'active'
        ) {
          triggerRestart = true;
        }
      }
    },
  );

  if (triggerRestart) {
    const fleet = currentAggregate(row.user_id, currentNowMs());
    if (fleet.hasActiveWork) {
      evaluateRemoteStartForDevice({
        userId: row.user_id,
        deviceId: row.device_id,
        fleet,
        nowMs: currentNowMs(),
      });
    }
  }
}

function handleOutboxDeliveryFailure(
  row: ApnsLiveActivityOutboxRow,
  claimToken: string,
  tokenRow: ApnsLiveActivityTokenRow | undefined,
  result: ApnsPoolSendResult,
): void {
  const nowMs = currentNowMs();
  const env = currentEnv();
  const is410Unregistered =
    result.statusCode === 410 && result.reason === 'Unregistered';
  const is400BadToken =
    result.statusCode === 400 && result.reason === 'BadDeviceToken';
  const isDefinitiveReject =
    result.statusCode === 400 ||
    result.statusCode === 410 ||
    result.statusCode === 413;

  // Apply token feedback STRICTLY inside the owner-fenced settlement transaction
  // so an abandoned sender can NEVER mutate tokens after lease recovery!
  // Returns `{ removed }` true on BOTH confirmed 410 removal AND 3-strike BadDeviceToken removal!
  const applyTokenFeedbackInTx = (): { removed: boolean } => {
    if (!tokenRow) return { removed: false };
    if (is410Unregistered) {
      const removed =
        deleteLiveActivityTokenOnUnregistered(
          tokenRow.token,
          tokenRow.registration_id,
          result.apnsTimestampMs,
          nowMs,
        ) > 0;
      return { removed };
    }
    if (is400BadToken) {
      const configMatches = matchesIndependentApnsConfig(tokenRow, env);
      const breakerOpen = currentPool().badTokenBreaker.isOpen(nowMs);
      if (configMatches && !breakerOpen) {
        const res = recordLiveActivityBadDeviceToken(
          tokenRow.token,
          tokenRow.registration_id,
          result.attemptStartedAtMs,
        );
        return { removed: res.removed };
      }
      recordLiveActivityDiagnosticError(
        tokenRow.token,
        tokenRow.registration_id,
        breakerOpen
          ? 'BadDeviceToken_circuit_open'
          : 'BadDeviceToken_config_mismatch',
      );
      return { removed: false };
    }
    if (
      result.reason === 'DeviceTokenNotForTopic' ||
      (result.statusCode === 400 && result.reason === 'Unregistered')
    ) {
      recordLiveActivityDiagnosticError(
        tokenRow.token,
        tokenRow.registration_id,
        `${result.statusCode ?? 0}:${result.reason}`,
      );
    }
    return { removed: false };
  };

  // Case 1: `start` event
  if (row.event_kind === 'start') {
    if (result.deliveryState === 'unknown') {
      // NEVER blindly resend `start`! Persist `unknown` for reconciliation / late-accept.
      settleOutboxSendingRow({
        id: row.id,
        claimToken,
        nextStatus: 'unknown',
        lastErrorReason: result.reason ?? 'transport_closed_after_write',
        deleteAfterTransition: false,
        nowMs,
      });
      return;
    }

    let reevaluateNewPrivacyEpoch = false;
    settleOutboxSendingRow(
      {
        id: row.id,
        claimToken,
        nextStatus: 'rejected',
        lastErrorReason: result.reason ?? 'start_rejected',
        deleteAfterTransition: true,
        nowMs,
      },
      (currentRow) => {
        applyTokenFeedbackInTx();
        if (!isDefinitiveReject && result.deliveryState !== 'not_sent') return;
        const state = getDeviceState(currentRow.user_id, currentRow.device_id);
        const policy = getDevicePolicy(currentRow.device_id);
        if (
          state &&
          state.state === 'start_pending' &&
          state.fleet_instance_id === currentRow.fleet_instance_id
        ) {
          deleteOutboxRowsByStatus(
            currentRow.user_id,
            currentRow.device_id,
            currentRow.fleet_instance_id,
            ['pending', 'claimed', 'unknown'],
          );
          // Refund any reserved cooldown retry whenever a start was aborted
          // `not_sent` before write due to privacy_epoch change, token rotation,
          // foreground presence, or zero active work!
          const canceledByPrivacyBeforeWrite =
            result.deliveryState === 'not_sent' &&
            policy !== undefined &&
            policy.binding_id === currentRow.binding_id &&
            policy.live_activity_enabled === 1 &&
            state.created_privacy_epoch !== policy.privacy_epoch;
          const canceledByTokenRotation =
            result.deliveryState === 'not_sent' &&
            result.reason === 'token_rotated_before_write';
          const refundUnsentRetry =
            canceledByPrivacyBeforeWrite ||
            canceledByTokenRotation ||
            (result.deliveryState === 'not_sent' &&
              (result.reason === 'device_in_foreground_before_write' ||
                result.reason === 'no_active_work_before_write'));
          const shouldReevaluate =
            (canceledByPrivacyBeforeWrite || canceledByTokenRotation) &&
            dispatcherActive &&
            getRolloutRole() === 'active';

          const cas = casTemplateC({
            userId: currentRow.user_id,
            deviceId: currentRow.device_id,
            sessionId: currentRow.session_id,
            bindingId: currentRow.binding_id,
            expectedState: 'start_pending',
            expectedRowVersion: state.row_version,
            expectedInstance: state.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd:
              (canceledByPrivacyBeforeWrite || canceledByTokenRotation) &&
              !shouldReevaluate
                ? 1
                : 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: state.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: refundUnsentRetry
              ? null
              : state.next_start_allowed_at_ms,
            nextRetryCountInCycle: refundUnsentRetry
              ? Math.max(0, state.start_retry_count_in_cycle - 1)
              : state.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: state.user_dismissed_instance_id,
            nowMs,
          });
          if (cas && shouldReevaluate) {
            reevaluateNewPrivacyEpoch = true;
          }
        }
      },
    );
    if (reevaluateNewPrivacyEpoch) {
      const fleet = currentAggregate(row.user_id, currentNowMs());
      if (fleet.hasActiveWork) {
        evaluateRemoteStartForDevice({
          userId: row.user_id,
          deviceId: row.device_id,
          fleet,
          nowMs: currentNowMs(),
        });
      }
    }
    return;
  }

  // Case 2: `update` event
  if (row.event_kind === 'update') {
    settleOutboxSendingRow(
      {
        id: row.id,
        claimToken,
        nextStatus: 'rejected',
        lastErrorReason: result.reason ?? 'update_failed',
        deleteAfterTransition: true,
        nowMs,
      },
      (currentRow) => {
        const { removed } = applyTokenFeedbackInTx();
        if (removed) {
          const state = getDeviceState(
            currentRow.user_id,
            currentRow.device_id,
          );
          if (
            state &&
            state.state === 'active' &&
            state.fleet_instance_id === currentRow.fleet_instance_id
          ) {
            // Set 15m cooldown (RFC-0002 §2.5) atomically with confirmed 410 or
            // 3-strike BadDeviceToken removal!
            casTemplateC({
              userId: currentRow.user_id,
              deviceId: currentRow.device_id,
              sessionId: currentRow.session_id,
              bindingId: currentRow.binding_id,
              expectedState: 'active',
              expectedRowVersion: state.row_version,
              expectedInstance: state.fleet_instance_id,
              nextState: 'idle',
              nextClaimSource: null,
              nextPrimaryActivityId: null,
              nextStartAttemptId: null,
              nextStartExpiresAtMs: null,
              nextPendingEnd: 0,
              nextRestartAfterEnd: 0,
              nextEndRetryCount: 0,
              nextEndUnconfirmedUntilMs: null,
              nextStartAllowedAtMs: nowMs + START_COOLDOWN_MS,
              nextRetryCountInCycle: state.start_retry_count_in_cycle,
              nextTimedOutInstanceId: null,
              nextTimedOutAttemptId: null,
              nextLateAcceptUntilMs: null,
              nextDismissedId: state.user_dismissed_instance_id,
              nowMs,
            });
          }
        }
      },
    );
    return;
  }

  // Case 3: `end` event (5-way termination semantics + obsolete-callback fencing
  // + preserved recovery when a stale 410 timestamp guard leaves the token intact!)
  const isPermanentEndError =
    result.statusCode === 400 ||
    result.statusCode === 403 ||
    result.statusCode === 413;

  if (is410Unregistered && tokenRow) {
    const db = getApnsLiveActivityDatabase();
    let triggerRestart = false;
    let handledInSingleTx = false;
    if (db) {
      handledInSingleTx = db
        .transaction(() => {
          const currentRow = getOutboxRow(row.id);
          if (
            !currentRow ||
            currentRow.delivery_status !== 'sending' ||
            currentRow.owner_token !== claimToken
          ) {
            return true;
          }
          const { removed } = applyTokenFeedbackInTx();
          if (!removed) {
            // Stale 410 timestamp failed `registered_at_ms <= ts` guard: token
            // is still intact! Do NOT mark accepted; let retry/quarantine run!
            return false;
          }
          const state = getDeviceState(
            currentRow.user_id,
            currentRow.device_id,
          );
          if (
            state &&
            state.state === 'ending' &&
            state.fleet_instance_id === currentRow.fleet_instance_id &&
            state.last_rev === currentRow.target_rev
          ) {
            const latestToken = state.primary_activity_id
              ? getUpdateTokenForActivity(
                  currentRow.device_id,
                  state.primary_activity_id,
                )
              : undefined;
            if (
              !latestToken ||
              latestToken.registration_id === tokenRow.registration_id
            ) {
              insertTombstone(
                currentRow.user_id,
                currentRow.device_id,
                currentRow.session_id,
                currentRow.fleet_instance_id,
                nowMs,
              );
              const cas = casTemplateC({
                userId: currentRow.user_id,
                deviceId: currentRow.device_id,
                sessionId: currentRow.session_id,
                bindingId: currentRow.binding_id,
                expectedState: 'ending',
                expectedRowVersion: state.row_version,
                expectedInstance: state.fleet_instance_id,
                nextState: 'idle',
                nextClaimSource: null,
                nextPrimaryActivityId: null,
                nextStartAttemptId: null,
                nextStartExpiresAtMs: null,
                nextPendingEnd: 0,
                // Mirror the 200 path: preserve restart intent on `idle` when a
                // draining slot settles an in-flight `end` 410 so active patrol restarts it!
                nextRestartAfterEnd:
                  state.restart_after_end === 1 &&
                  (!dispatcherActive || getRolloutRole() !== 'active')
                    ? 1
                    : 0,
                nextEndRetryCount: 0,
                nextEndUnconfirmedUntilMs: null,
                nextStartAllowedAtMs: state.next_start_allowed_at_ms,
                nextRetryCountInCycle: state.start_retry_count_in_cycle,
                nextTimedOutInstanceId: null,
                nextTimedOutAttemptId: null,
                nextLateAcceptUntilMs: null,
                nextDismissedId: state.user_dismissed_instance_id,
                nowMs,
              });
              if (
                cas &&
                state.restart_after_end === 1 &&
                dispatcherActive &&
                getRolloutRole() === 'active'
              ) {
                triggerRestart = true;
              }
            }
          }
          db.prepare('DELETE FROM apns_live_activity_outbox WHERE id = ?').run(
            currentRow.id,
          );
          return true;
        })
        .immediate();
    }
    if (handledInSingleTx) {
      if (triggerRestart) {
        const fleet = currentAggregate(row.user_id, currentNowMs());
        if (fleet.hasActiveWork) {
          evaluateRemoteStartForDevice({
            userId: row.user_id,
            deviceId: row.device_id,
            fleet,
            nowMs: currentNowMs(),
          });
        }
      }
      return;
    }
    // Fall through to normal retry/quarantine when 410 timestamp guard rejected deletion!
  }

  // Idempotent `end` retry up to 3 retries after initial send (total 4 attempts):
  // backoff = max(5s / 15s / 45s, retryAfterMs).
  if (!isPermanentEndError && row.attempt_count < MAX_END_OUTBOX_ATTEMPTS) {
    const delayMs = computeEndRetryBackoffMs(
      row.attempt_count,
      result.retryAfterMs ?? 0,
    );
    settleOutboxSendingRow(
      {
        id: row.id,
        claimToken,
        nextStatus: 'pending',
        nextAttemptAtMs: nowMs + delayMs,
        lastErrorReason: result.reason ?? 'end_retryable_failure',
        deleteAfterTransition: false,
        nowMs,
      },
      () => {
        if (!is410Unregistered) applyTokenFeedbackInTx();
      },
    );
    return;
  }

  // Permanent failure or retry exhaustion → bounded 15m quarantine (`min(instance_started + 8h, now + 15m)`).
  // Fence obsolete callbacks and use live `currentRow.session_id`!
  settleOutboxSendingRow(
    {
      id: row.id,
      claimToken,
      nextStatus: 'rejected',
      lastErrorReason: result.reason ?? 'end_unconfirmed',
      deleteAfterTransition: true,
      nowMs,
    },
    (currentRow) => {
      if (!is410Unregistered) applyTokenFeedbackInTx();
      const state = getDeviceState(currentRow.user_id, currentRow.device_id);
      if (
        !state ||
        state.state !== 'ending' ||
        state.fleet_instance_id !== currentRow.fleet_instance_id ||
        state.last_rev > currentRow.target_rev
      ) {
        return;
      }
      const latestToken = state.primary_activity_id
        ? getUpdateTokenForActivity(
            currentRow.device_id,
            state.primary_activity_id,
          )
        : undefined;
      if (
        tokenRow &&
        latestToken &&
        latestToken.registration_id !== tokenRow.registration_id
      ) {
        return;
      }
      const quarantineUntil = Math.min(
        state.instance_started_at_ms + ACTIVITY_MAX_LIFETIME_MS,
        nowMs + END_UNCONFIRMED_QUARANTINE_MS,
      );
      casTemplateC({
        userId: currentRow.user_id,
        deviceId: currentRow.device_id,
        sessionId: currentRow.session_id,
        bindingId: currentRow.binding_id,
        expectedState: 'ending',
        expectedRowVersion: state.row_version,
        expectedInstance: state.fleet_instance_id,
        nextState: 'idle',
        nextClaimSource: null,
        nextPrimaryActivityId: null,
        nextStartAttemptId: null,
        nextStartExpiresAtMs: null,
        nextPendingEnd: 0,
        nextRestartAfterEnd: state.restart_after_end ? 1 : 0,
        nextEndRetryCount: currentRow.attempt_count,
        nextEndUnconfirmedUntilMs: quarantineUntil,
        nextStartAllowedAtMs: state.next_start_allowed_at_ms,
        nextRetryCountInCycle: state.start_retry_count_in_cycle,
        nextTimedOutInstanceId: null,
        nextTimedOutAttemptId: null,
        nextLateAcceptUntilMs: null,
        nextDismissedId: state.user_dismissed_instance_id,
        nowMs,
      });
    },
  );
}

/**
 * Single 5s patrol tick:
 * 1) Prune expired tombstones;
 * 2) Timeout `start_pending` rows (`now > start_expires_at_ms`, preserving
 *    `start_retry_count_in_cycle` on first timeout + 5m late-accept + 15m cooldown);
 * 3) Trigger 15m cooldown-expired extra retry (`isTimeoutRetry = true`);
 * 4) Renew `stale-date` (210s) and rollover 7.5h `active` islands;
 * 5) Clean expired `unknown` Outbox rows and drain due Outbox deliveries.
 */
export async function runLiveActivityPatrolTick(
  nowMs = currentNowMs(),
): Promise<{
  timedOut: number;
  retriedAfterCooldown: number;
  drained: number;
}> {
  const db = getApnsLiveActivityDatabase();
  if (!db) return { timedOut: 0, retriedAfterCooldown: 0, drained: 0 };

  pruneExpiredTombstones(nowMs);
  recoverOutboxStates(nowMs, { startup: false });

  const states = listAllDeviceStates();
  let timedOut = 0;
  let retriedAfterCooldown = 0;
  const fleetCache = new Map<string, AggregatedUserFleet>();
  const getFleet = (userId: string) => {
    let f = fleetCache.get(userId);
    if (!f) {
      f = currentAggregate(userId, nowMs);
      fleetCache.set(userId, f);
    }
    return f;
  };

  for (const state of states) {
    if (
      state.state === 'start_pending' &&
      state.start_expires_at_ms !== null &&
      nowMs > state.start_expires_at_ms
    ) {
      const resetOk = db
        .transaction(() => {
          const fresh = getDeviceState(state.user_id, state.device_id);
          if (
            !fresh ||
            fresh.state !== 'start_pending' ||
            (fresh.start_expires_at_ms ?? Infinity) >= nowMs
          ) {
            return false;
          }
          deleteOutboxRowsByStatus(
            fresh.user_id,
            fresh.device_id,
            fresh.fleet_instance_id,
            ['pending', 'claimed'],
          );
          const cas = casTemplateC({
            userId: fresh.user_id,
            deviceId: fresh.device_id,
            sessionId: fresh.session_id,
            bindingId: fresh.binding_id,
            expectedState: 'start_pending',
            expectedRowVersion: fresh.row_version,
            expectedInstance: fresh.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: fresh.end_unconfirmed_until_ms,
            nextStartAllowedAtMs: nowMs + START_COOLDOWN_MS,
            // First timeout NEVER increments start_retry_count_in_cycle so
            // exactly 1 extra retry is permitted after the 15m cooldown!
            nextRetryCountInCycle: fresh.start_retry_count_in_cycle,
            nextTimedOutInstanceId: fresh.fleet_instance_id,
            nextTimedOutAttemptId: fresh.start_attempt_id,
            nextLateAcceptUntilMs: nowMs + LATE_ACCEPT_WINDOW_MS,
            nextDismissedId: fresh.user_dismissed_instance_id,
            nowMs,
          });
          return Boolean(cas);
        })
        .immediate();
      if (resetOk) timedOut += 1;
      continue;
    }

    if (state.state === 'idle') {
      // Deferred restart handed over from a draining slot (persisted `restart_after_end = 1` on `idle`)!
      if (
        state.restart_after_end === 1 &&
        (state.end_unconfirmed_until_ms === null ||
          state.end_unconfirmed_until_ms <= nowMs)
      ) {
        const clearedRestart = db
          .transaction(() => {
            const fresh = getDeviceState(state.user_id, state.device_id);
            if (
              !fresh ||
              fresh.state !== 'idle' ||
              fresh.restart_after_end !== 1
            ) {
              return false;
            }
            return Boolean(
              casTemplateC({
                userId: fresh.user_id,
                deviceId: fresh.device_id,
                sessionId: fresh.session_id,
                bindingId: fresh.binding_id,
                expectedState: 'idle',
                expectedRowVersion: fresh.row_version,
                expectedInstance: fresh.fleet_instance_id,
                nextState: 'idle',
                nextClaimSource: null,
                nextPrimaryActivityId: null,
                nextStartAttemptId: null,
                nextStartExpiresAtMs: null,
                nextPendingEnd: 0,
                nextRestartAfterEnd: 0,
                nextEndRetryCount: 0,
                nextEndUnconfirmedUntilMs: null,
                nextStartAllowedAtMs: fresh.next_start_allowed_at_ms,
                nextRetryCountInCycle: fresh.start_retry_count_in_cycle,
                nextTimedOutInstanceId: fresh.last_timed_out_instance_id,
                nextTimedOutAttemptId: fresh.last_timed_out_attempt_id,
                nextLateAcceptUntilMs: fresh.late_accept_until_ms,
                nextDismissedId: fresh.user_dismissed_instance_id,
                nowMs,
              }),
            );
          })
          .immediate();
        if (clearedRestart) {
          const fleet = getFleet(state.user_id);
          if (fleet.hasActiveWork) {
            evaluateRemoteStartForDevice({
              userId: state.user_id,
              deviceId: state.device_id,
              fleet,
              nowMs,
            });
          }
        }
        continue;
      }

      // Quarantine expiry: clear expired end_unconfirmed_until_ms and reevaluate active work!
      if (
        state.end_unconfirmed_until_ms !== null &&
        state.end_unconfirmed_until_ms <= nowMs
      ) {
        const cleared = db
          .transaction(() => {
            const fresh = getDeviceState(state.user_id, state.device_id);
            if (
              !fresh ||
              fresh.state !== 'idle' ||
              fresh.end_unconfirmed_until_ms === null ||
              fresh.end_unconfirmed_until_ms > nowMs
            ) {
              return false;
            }
            return Boolean(
              casTemplateC({
                userId: fresh.user_id,
                deviceId: fresh.device_id,
                sessionId: fresh.session_id,
                bindingId: fresh.binding_id,
                expectedState: 'idle',
                expectedRowVersion: fresh.row_version,
                expectedInstance: fresh.fleet_instance_id,
                nextState: 'idle',
                nextClaimSource: null,
                nextPrimaryActivityId: null,
                nextStartAttemptId: null,
                nextStartExpiresAtMs: null,
                nextPendingEnd: 0,
                nextRestartAfterEnd: 0,
                nextEndRetryCount: 0,
                nextEndUnconfirmedUntilMs: null,
                nextStartAllowedAtMs: fresh.next_start_allowed_at_ms,
                nextRetryCountInCycle: fresh.start_retry_count_in_cycle,
                nextTimedOutInstanceId: fresh.last_timed_out_instance_id,
                nextTimedOutAttemptId: fresh.last_timed_out_attempt_id,
                nextLateAcceptUntilMs: fresh.late_accept_until_ms,
                nextDismissedId: fresh.user_dismissed_instance_id,
                nowMs,
              }),
            );
          })
          .immediate();
        if (cleared) {
          const fleet = getFleet(state.user_id);
          if (fleet.hasActiveWork) {
            evaluateRemoteStartForDevice({
              userId: state.user_id,
              deviceId: state.device_id,
              fleet,
              nowMs,
            });
          }
        }
        continue;
      }

      if (
        state.next_start_allowed_at_ms !== null &&
        state.next_start_allowed_at_ms <= nowMs &&
        state.start_retry_count_in_cycle < 1
      ) {
        const fleet = getFleet(state.user_id);
        if (fleet.hasActiveWork) {
          const started = evaluateRemoteStartForDevice({
            userId: state.user_id,
            deviceId: state.device_id,
            fleet,
            isTimeoutRetry: true,
            nowMs,
          });
          if (started) retriedAfterCooldown += 1;
        }
      }
      continue;
    }

    if (state.state === 'active') {
      if (nowMs - state.instance_started_at_ms >= ACTIVITY_ROLLOVER_MS) {
        const fleet = getFleet(state.user_id);
        transitionActiveDeviceToEnding({
          userId: state.user_id,
          deviceId: state.device_id,
          fleet,
          restartAfterEnd: fleet.hasActiveWork,
          nowMs,
        });
      } else if (nowMs - state.updated_at_ms >= STALE_DATE_RENEWAL_MS) {
        const fleet = getFleet(state.user_id);
        if (!fleet.hasActiveWork) {
          transitionActiveDeviceToEnding({
            userId: state.user_id,
            deviceId: state.device_id,
            fleet,
            restartAfterEnd: false,
            nowMs,
          });
        } else {
          publishUpdateForActiveDevice({
            userId: state.user_id,
            deviceId: state.device_id,
            fleet,
            isStaleRenewal: true,
            nowMs,
          });
        }
      }
      continue;
    }

    // 8-hour ActivityKit system lifetime fallback for stuck `ending` rows!
    if (
      state.state === 'ending' &&
      nowMs >= state.instance_started_at_ms + ACTIVITY_MAX_LIFETIME_MS
    ) {
      const shouldRestart = db
        .transaction(() => {
          const fresh = getDeviceState(state.user_id, state.device_id);
          if (
            !fresh ||
            fresh.state !== 'ending' ||
            nowMs < fresh.instance_started_at_ms + ACTIVITY_MAX_LIFETIME_MS
          ) {
            return false;
          }
          insertTombstone(
            fresh.user_id,
            fresh.device_id,
            fresh.session_id,
            fresh.fleet_instance_id,
            nowMs,
          );
          deleteOutboxRowsByStatus(
            fresh.user_id,
            fresh.device_id,
            fresh.fleet_instance_id,
            ['pending', 'claimed', 'unknown', 'accepted', 'rejected'],
          );
          const cas = casTemplateC({
            userId: fresh.user_id,
            deviceId: fresh.device_id,
            sessionId: fresh.session_id,
            bindingId: fresh.binding_id,
            expectedState: 'ending',
            expectedRowVersion: fresh.row_version,
            expectedInstance: fresh.fleet_instance_id,
            nextState: 'idle',
            nextClaimSource: null,
            nextPrimaryActivityId: null,
            nextStartAttemptId: null,
            nextStartExpiresAtMs: null,
            nextPendingEnd: 0,
            nextRestartAfterEnd: 0,
            nextEndRetryCount: 0,
            nextEndUnconfirmedUntilMs: null,
            nextStartAllowedAtMs: fresh.next_start_allowed_at_ms,
            nextRetryCountInCycle: fresh.start_retry_count_in_cycle,
            nextTimedOutInstanceId: null,
            nextTimedOutAttemptId: null,
            nextLateAcceptUntilMs: null,
            nextDismissedId: fresh.user_dismissed_instance_id,
            nowMs,
          });
          return Boolean(cas && fresh.restart_after_end === 1);
        })
        .immediate();
      if (shouldRestart) {
        const fleet = getFleet(state.user_id);
        if (fleet.hasActiveWork) {
          evaluateRemoteStartForDevice({
            userId: state.user_id,
            deviceId: state.device_id,
            fleet,
            nowMs,
          });
        }
      }
    }
  }

  // Reevaluate devices whose foreground presence TTL lapsed (app suspended or
  // terminated without sending `foreground: false`) so ongoing work starts an island!
  for (const expired of consumeExpiredForegroundPresences(nowMs)) {
    const fleet = getFleet(expired.userId);
    if (fleet.hasActiveWork) {
      evaluateRemoteStartForDevice({
        userId: expired.userId,
        deviceId: expired.deviceId,
        fleet,
        expectedBindingId: expired.bindingId,
        nowMs,
      });
    }
  }

  // Reconcile users with per-user persisted nonzero badge markers directly from
  // SQLite so cross-slot rollout writes are always observed!
  for (const userId of listPersistedNonzeroBadgeUsers()) {
    const fleet = getFleet(userId);
    if (fleet.actionableCount === 0) {
      attemptDurableBadgeZeroClear(userId);
    }
  }

  const drained = await drainDueLiveActivityOutbox(nowMs);
  return { timedOut, retriedAfterCooldown, drained };
}

export async function drainDueLiveActivityOutbox(
  nowMs = currentNowMs(),
): Promise<number> {
  if (!getApnsLiveActivityDatabase()) return 0;
  const due = listDueOutboxCandidates(nowMs, 64);
  if (due.length === 0) return 0;
  await Promise.all(due.map((row) => dispatchSingleOutboxRow(row)));
  return due.length;
}

// ─── Rollout-Controlled Outbox Dispatcher Lifecycle ─────────────────────

let dispatcherActive = false;
let patrolTimer: ReturnType<typeof setInterval> | null = null;
let patrolInFlight = false;

export function isLiveActivityOutboxDispatcherRunning(): boolean {
  return dispatcherActive;
}

/**
 * Start Outbox Dispatcher explicitly when the process becomes `active`
 * (RFC-0002 §2.5: called directly from `activateRuntime` without depending
 * on `getRolloutRole() === 'active'`, since `rollout.ts:499-500` flips
 * `currentRole` AFTER `activateFromStandby` resolves!).
 */
export function startLiveActivityOutboxDispatcher(options?: {
  skipStartupRecovery?: boolean;
}): void {
  if (dispatcherActive) return;
  if (getApnsLiveActivityDatabase()) {
    const nowMs = currentNowMs();
    if (!options?.skipStartupRecovery) {
      recoverOutboxStates(nowMs, { startup: true });
    }
    // Reconcile EVERY user's authoritative Fleet state BEFORE activating
    // Outbox draining so reconciling user A can NEVER dispatch user B's
    // obsolete queued start before B's empty Fleet cancels it!
    for (const userId of listUsersWithDevicePolicies()) {
      flushFleetForUser(userId, nowMs, {
        skipDrain: true,
        isStartupBaseline: true,
      });
    }
    dispatcherActive = true;
    void drainDueLiveActivityOutbox(nowMs).catch((err) => {
      logger.warn({ err }, 'Startup Live Activity outbox drain failed');
    });
  } else {
    dispatcherActive = true;
  }
  patrolTimer = setInterval(() => {
    if (!dispatcherActive || patrolInFlight) return;
    patrolInFlight = true;
    void runLiveActivityPatrolTick()
      .catch((err) => {
        logger.warn({ err }, 'APNs Live Activity patrol tick failed');
      })
      .finally(() => {
        patrolInFlight = false;
      });
  }, PATROL_INTERVAL_MS);
  patrolTimer.unref?.();
}

/**
 * Stop Outbox Dispatcher immediately on `rollout` `draining` or shutdown,
 * cancelling pending dirty and background debounce timers.
 */
export function stopLiveActivityOutboxDispatcher(): void {
  dispatcherActive = false;
  if (patrolTimer) {
    clearInterval(patrolTimer);
    patrolTimer = null;
  }
  for (const entry of dirtyTimers.values()) clearTimeout(entry.timer);
  dirtyTimers.clear();
  for (const t of backgroundDebounceTimers.values()) clearTimeout(t);
  backgroundDebounceTimers.clear();
}

// ─── Dirty Notification Debouncing & Silent Background Sync ─────────────

const dirtyTimers = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; urgent: boolean }
>();
const lastUserFleetSummary = new Map<
  string,
  {
    needsYou: number;
    working: number;
    failed: number;
    done: number;
    actionableCount: number;
    lastPushAtMs: number;
  }
>();

export function notifyFleetDirty(
  userId: string,
  options?: { highPriority?: boolean },
): void {
  if (!userId || !getApnsLiveActivityDatabase()) return;
  // Fence dirty scheduling by active dispatcher ownership so draining/standby
  // slots can NEVER mutate authoritative Fleet state!
  if (!dispatcherActive || getRolloutRole() !== 'active') return;
  // Cheap indexed check first — never scan workspaces/questions for users without APNs devices!
  if (!hasDevicePoliciesForUser(userId)) return;

  const highPriority = Boolean(options?.highPriority);
  const existing = dirtyTimers.get(userId);
  if (existing) {
    // Preserve the earliest urgent deadline (never push out an existing 1.5s
    // urgent timer on busy streams); only shorten a 45s normal timer to 1.5s!
    if (existing.urgent || !highPriority) {
      return;
    }
    clearTimeout(existing.timer);
    dirtyTimers.delete(userId);
  }
  const delayMs = highPriority ? HIGH_PRIORITY_BATCH_MS : NORMAL_COALESCE_MS;
  const timer = setTimeout(() => {
    dirtyTimers.delete(userId);
    if (!dispatcherActive || getRolloutRole() !== 'active') return;
    try {
      flushFleetForUser(userId);
    } catch (err) {
      logger.warn(
        { err, userId },
        'Fleet refresh failed inside debounce timer; will retry on patrol',
      );
    }
  }, delayMs);
  timer.unref?.();
  dirtyTimers.set(userId, { timer, urgent: highPriority });
}

export function flushFleetForUser(
  userId: string,
  nowMs = currentNowMs(),
  options?: { skipDrain?: boolean; isStartupBaseline?: boolean },
): void {
  if (!getApnsLiveActivityDatabase()) return;
  const fleet = currentAggregate(userId, nowMs);
  const prev = lastUserFleetSummary.get(userId);
  const needsYouIncreased =
    prev !== undefined ? fleet.needsYou > prev.needsYou : fleet.needsYou > 0;
  // Seed baseline on startup/promotion without spending the persisted silent
  // background sync budget on unchanged idle state! For devices bound AFTER
  // startup (`!isStartupBaseline && prev === undefined`), treat absent baseline
  // as idle so the user's first real high-value transition schedules a refresh!
  const highValueChanged =
    !options?.isStartupBaseline &&
    (prev !== undefined
      ? fleet.needsYou !== prev.needsYou ||
        fleet.failed !== prev.failed ||
        fleet.working !== prev.working
      : fleet.needsYou > 0 || fleet.failed > 0 || fleet.working > 0);
  if (options?.isStartupBaseline && fleet.actionableCount > 0) {
    noteNonzeroBadgeDelivered(userId);
  }
  const actionableDroppedToZero =
    fleet.actionableCount === 0 &&
    (hasPersistedNonzeroBadgeUser(userId) ||
      (!options?.isStartupBaseline &&
        prev !== undefined &&
        prev.actionableCount > 0));

  lastUserFleetSummary.set(userId, {
    needsYou: fleet.needsYou,
    working: fleet.working,
    failed: fleet.failed,
    done: fleet.done,
    actionableCount: fleet.actionableCount,
    lastPushAtMs: nowMs,
  });

  const policies = listDevicePoliciesForUser(userId).slice(
    0,
    MAX_LA_DEVICES_PER_USER,
  );
  for (const policy of policies) {
    syncDeviceWithFleet({
      userId,
      deviceId: policy.device_id,
      fleet,
      urgentNeedsYouTransition:
        !options?.isStartupBaseline && needsYouIncreased,
      nowMs,
    });
    if (highValueChanged) {
      scheduleSilentBackgroundSync(userId, policy.device_id);
    }
  }
  // Clear actionable badge explicitly to 0 (non-background alert push) whenever
  // the last actionable item (work item OR AskUserQuestion) resolves, retaining
  // the pending-clear marker until delivery succeeds!
  if (actionableDroppedToZero) {
    attemptDurableBadgeZeroClear(userId);
  }
  if (dispatcherActive && !options?.skipDrain) {
    void drainDueLiveActivityOutbox(nowMs).catch((err) => {
      logger.warn({ err, userId }, 'Live Activity outbox drain failed');
    });
  }
}

// ─── Silent Background Widget Refresh Rate Limiter (20m / 2 per hour, Persisted) ───

const backgroundDebounceTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();

function bgKey(userId: string, deviceId: string): string {
  return `${userId}\0${deviceId}`;
}

export function canSendSilentBackgroundSync(
  userId: string,
  deviceId: string,
  explicitNowMs?: number,
): boolean {
  if (!getApnsLiveActivityDatabase()) return false;
  const nowOverride =
    explicitNowMs ?? (pusherDeps.nowMs ? pusherDeps.nowMs() : undefined);
  return reservePersistentBackgroundSyncSlot({
    userId,
    deviceId,
    nowMs: nowOverride,
    minIntervalMs: BACKGROUND_MIN_INTERVAL_MS,
    rollingWindowMs: BACKGROUND_ROLLING_WINDOW_MS,
    maxPerWindow: BACKGROUND_MAX_PER_HOUR,
    peekOnly: true,
  }).allowed;
}

export async function triggerSilentBackgroundSyncNow(
  userId: string,
  deviceId: string,
  explicitNowMs?: number,
): Promise<{ sent: boolean; reason?: string }> {
  if (getRolloutRole() === 'draining') {
    return { sent: false, reason: 'rollout_draining' };
  }
  const nowMs = explicitNowMs ?? currentNowMs();
  const nowOverride =
    explicitNowMs ?? (pusherDeps.nowMs ? pusherDeps.nowMs() : undefined);
  const env = currentEnv();
  const cfg = resolveApnsConfig(env);
  if (!cfg || cfg.mode !== 'direct') {
    return { sent: false, reason: 'apns_direct_unconfigured' };
  }
  const policy = getDevicePolicy(deviceId);
  if (!policy || policy.user_id !== userId) {
    return { sent: false, reason: 'no_device_policy' };
  }
  if (isDeviceInForeground(deviceId, policy.binding_id, nowMs)) {
    return { sent: false, reason: 'device_in_foreground' };
  }

  const sub = listApnsPushSubscriptions(userId).find(
    (s) => s.device_id === deviceId && s.binding_id === policy.binding_id,
  );
  if (!sub) {
    return { sent: false, reason: 'no_apns_subscription' };
  }

  // Atomically reserve rolling 20m / 2-per-hour slot & monotonic syncRev in SQLite
  // (sampling authoritative time inside BEGIN IMMEDIATE when no test clock is set)!
  const reserved = reservePersistentBackgroundSyncSlot({
    userId,
    deviceId,
    nowMs: nowOverride,
    minIntervalMs: BACKGROUND_MIN_INTERVAL_MS,
    rollingWindowMs: BACKGROUND_ROLLING_WINDOW_MS,
    maxPerWindow: BACKGROUND_MAX_PER_HOUR,
  });
  if (!reserved.allowed || !reserved.syncRev) {
    return { sent: false, reason: 'rate_limited' };
  }

  const sendFn = pusherDeps.sendBackgroundPush ?? sendApnsBackgroundSyncDirect;
  const res = await sendFn(
    sub,
    { accountHash: policy.account_hash, syncRev: reserved.syncRev },
    cfg,
    env,
  );

  // Process APNs token feedback identically to ordinary Direct delivery!
  const expectedConfig = {
    bundleId: sub.bundle_id,
    environment: sub.environment,
  };
  if (res.ok) {
    markApnsPushSuccess(sub.device_token, sub.registration_id, currentNowMs());
  } else if (res.gone) {
    deleteApnsPushSubscriptionOnUnregistered(
      sub.device_token,
      sub.registration_id,
      res.apnsTimestampMs,
    );
  } else if (res.statusCode === 400 && res.reason === 'BadDeviceToken') {
    const feedbackNow = currentNowMs();
    const configMatches = matchesIndependentApnsConfig(sub, env);
    const breakerOpen = currentPool().badTokenBreaker.isOpen(feedbackNow);
    if (configMatches && !breakerOpen) {
      recordApnsBadDeviceToken(
        sub.device_token,
        sub.registration_id,
        res.attemptStartedAtMs ?? nowMs,
        expectedConfig,
      );
    } else {
      recordApnsSubscriptionDiagnosticError(
        sub.device_token,
        sub.registration_id,
        breakerOpen
          ? 'BadDeviceToken_circuit_open'
          : 'BadDeviceToken_config_mismatch',
        expectedConfig,
      );
    }
  } else if (
    res.reason === 'DeviceTokenNotForTopic' ||
    (res.statusCode === 400 && res.reason === 'Unregistered')
  ) {
    recordApnsSubscriptionDiagnosticError(
      sub.device_token,
      sub.registration_id,
      `${res.statusCode ?? 0}:${res.reason}`,
      expectedConfig,
    );
  }

  return { sent: res.ok, reason: res.reason };
}

export function scheduleSilentBackgroundSync(
  userId: string,
  deviceId: string,
): void {
  if (getRolloutRole() === 'draining') return;
  const key = bgKey(userId, deviceId);
  const existing = backgroundDebounceTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    backgroundDebounceTimers.delete(key);
    if (getRolloutRole() === 'draining') return;
    void triggerSilentBackgroundSyncNow(userId, deviceId).catch((err) => {
      logger.debug({ err, userId, deviceId }, 'Silent background sync failed');
    });
  }, BACKGROUND_DEBOUNCE_MS);
  timer.unref?.();
  backgroundDebounceTimers.set(key, timer);
}
