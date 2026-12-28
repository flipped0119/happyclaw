import { createHash, randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { activeWsDevices } from './web-context.js';
import { getRolloutRole } from './rollout.js';
import { logger } from './logger.js';
import {
  aggregateFleetForUser,
  buildLiveActivityEndPayload,
  buildLiveActivityStartPayload,
  buildLiveActivityUpdatePayload,
  buildRedactedFleetState,
  computeSessionTag,
  fitFleetStateToBudget,
  type AggregatedUserFleet,
  type HCFleetState,
} from './apns-fleet-aggregator.js';
import {
  allowedTarget,
  apnsOrigin,
  isLiveActivityGloballyEnabled,
  resolveApnsConfig,
  resolveGlobalHidePreview,
  sendWidgetSync,
} from './apns-push.js';
import { getSharedApnsHttp2Pool } from './apns-http2-pool.js';
import {
  clearDeviceActivity,
  clearStartToken,
  effectiveHidePreview,
  fleetUsers,
  getDevice,
  liftPendingStart,
  listApnsPushSubscriptions,
  listDevices,
  markPushed,
  ownedDevice,
  type ApnsDevice,
} from './apns-push-store.js';

const START_HOLD = 8 * 60 * 60_000;
const GAP = 30_000,
  REFRESH = 600_000,
  EMPTY = 60_000,
  RETIRE = 460 * 60_000;
const wakes = new Map<string, { at: number; timer: NodeJS.Timeout }>();
const emptySince = new Map<string, number>();
const sending = new Set<string>();
const userUrgentRev = new Map<string, number>();
const deviceUrgentSeen = new Map<string, number>();
const badges = new Set<string>();
const syncTimes = new Map<string, number[]>();
let patrol: NodeJS.Timeout | undefined;
let revision = 0;

export interface FleetSnapshotWsFrame {
  type: 'fleet_snapshot';
  fleetInstanceId: string | null;
  createdPrivacyEpoch: number;
  bindingTag: string;
  globalHidePreview: boolean;
  rev: number;
  eventTs: number;
  state: string;
  contentState: HCFleetState;
}

function key(d: ApnsDevice) {
  return [d.user_id, d.session_id, d.device_id].join(':');
}
function current(d: ApnsDevice) {
  if (!d.session_id) return;
  const fresh = ownedDevice(d.user_id, d.session_id, d.device_id);
  if (fresh?.owner_epoch === d.owner_epoch) return fresh;
}

export function registerFleetSocket(
  ws: WebSocket,
  user: string,
  session: string,
  id: string,
) {
  const d = ownedDevice(user, session, id);
  if (!d) return;
  liftPendingStart(d);
  const k = key(d);
  const sockets = activeWsDevices.get(k) ?? new Set<WebSocket>();
  sockets.add(ws);
  activeWsDevices.set(k, sockets);
  const remove = () => {
    sockets.delete(ws);
    if (!sockets.size && activeWsDevices.get(k) === sockets) {
      activeWsDevices.delete(k);
      notifyFleetDirty(user, true);
    }
  };
  ws.once('close', remove);
  ws.once('error', remove);
  notifyFleetDirty(user);
}

export function fleetSnapshot(
  fleet: AggregatedUserFleet,
  d?: ApnsDevice,
): HCFleetState {
  const now = Date.now();
  revision = Math.max(revision + 1, now);
  const state = {
    ...fleet,
    eventTs: Math.floor(now / 1000),
    rev: revision,
    v: 2,
    redacted: false,
  };
  return effectiveHidePreview(d, resolveGlobalHidePreview(), now)
    ? buildRedactedFleetState(state)
    : fitFleetStateToBudget(state);
}

// Never serialize a device projection into the account replay buffer.
function sendSockets(d: ApnsDevice, fleet: AggregatedUserFleet) {
  const sockets = activeWsDevices.get(key(d));
  if (!sockets) return false;
  for (const ws of sockets) {
    const fresh = current(d);
    if (!fresh || ws.readyState !== 1) {
      sockets.delete(ws);
      continue;
    }
    const contentState = fleetSnapshot(fleet, fresh);
    const frame: FleetSnapshotWsFrame = {
      type: 'fleet_snapshot',
      fleetInstanceId: null,
      createdPrivacyEpoch: fresh.privacy_epoch,
      bindingTag: computeSessionTag(d.device_id, d.session_id!),
      globalHidePreview: resolveGlobalHidePreview(),
      rev: contentState.rev,
      eventTs: contentState.eventTs,
      state: fresh.activity_id ? 'active' : 'idle',
      contentState,
    };
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      sockets.delete(ws);
    }
  }
  if (!sockets.size) activeWsDevices.delete(key(d));
  return !!sockets.size;
}

function active() {
  return !!patrol && getRolloutRole() === 'active';
}
function schedule(user: string, at: number, urgent = false) {
  if (!patrol) return;
  const old = wakes.get(user);
  if (old && old.at <= at && !urgent) return;
  clearTimeout(old?.timer);
  const timer = setTimeout(
    () => {
      wakes.delete(user);
      if (active())
        void flush(user).catch(() => logger.warn('Fleet delivery failed'));
    },
    Math.max(0, at - Date.now()),
  );
  timer.unref();
  wakes.set(user, { at, timer });
}
export function notifyFleetDirty(
  user: string,
  priority: boolean | { highPriority?: boolean } = false,
) {
  const urgent =
    typeof priority === 'boolean' ? priority : !!priority.highPriority;
  if (urgent && patrol)
    userUrgentRev.set(user, (userUrgentRev.get(user) ?? 0) + 1);
  schedule(user, Date.now() + (urgent ? 0 : 2500), urgent);
}
export function noteNonzeroBadgeDelivered(user: string) {
  badges.add(user);
}

export function startLiveActivityPusher() {
  if (patrol) return;
  const sweep = () => {
    if (!active()) return;
    for (const user of new Set([...fleetUsers(), ...badges]))
      schedule(user, Date.now());
    for (const [k, times] of syncTimes)
      if (times.every((t) => Date.now() - t >= 3600_000)) syncTimes.delete(k);
  };
  patrol = setInterval(sweep, REFRESH);
  patrol.unref();
  // Promotion flips the rollout role immediately after startup returns.
  setTimeout(sweep, 0).unref();
}
export function stopLiveActivityPusher() {
  clearInterval(patrol);
  patrol = undefined;
  for (const wake of wakes.values()) clearTimeout(wake.timer);
  wakes.clear();
  emptySince.clear();
  badges.clear();
  syncTimes.clear();
  sending.clear();
  userUrgentRev.clear();
  deviceUrgentSeen.clear();
}

function activityTopic(d: ApnsDevice) {
  return d.bundle_id + '.push-type.liveactivity';
}

// The previous owner may already have been revoked. End carries no account content.
export async function endActivityToken(d?: ApnsDevice) {
  const token = d?.activity_push_token;
  if (!d || !token || getRolloutRole() !== 'active' || !allowedTarget(d))
    return false;
  const config = resolveApnsConfig();
  if (config?.mode !== 'direct') return false;
  const result = await getSharedApnsHttp2Pool().send(
    apnsOrigin(d.environment),
    config,
    () => {
      if (getRolloutRole() !== 'active') return;
      const live = getDevice(d.device_id);
      if (
        live?.activity_push_token === token &&
        (live.activity_gen !== d.activity_gen ||
          live.session_id !== d.session_id ||
          live.owner_epoch !== d.owner_epoch)
      )
        return;
      const now = Math.floor(Date.now() / 1000);
      const state = buildRedactedFleetState({
        rev: Date.now(),
        eventTs: now,
        done: 0,
        working: 0,
        failed: 0,
        needsYou: 0,
      });
      const built = buildLiveActivityEndPayload({ state });
      if (built.ok)
        return {
          token,
          topic: activityTopic(d),
          type: 'liveactivity',
          priority: 10,
          expiration: now + 600,
          json: built.json,
        };
    },
  );
  return result.status === 200 || result.status === 410;
}

export function deviceChanged(previous?: ApnsDevice, revoked = false) {
  if (previous) deviceUrgentSeen.delete(key(previous));
  if (previous && revoked) activeWsDevices.delete(key(previous));
  if (previous?.activity_push_token)
    void endActivityToken(previous).catch(() =>
      logger.warn('Live Activity end failed'),
    );
}

function fingerprint(state: HCFleetState) {
  return createHash('sha256')
    .update(JSON.stringify({ ...state, rev: 0, eventTs: 0 }))
    .digest('hex');
}
function startAttemptId() {
  let id: string;
  do {
    id = randomBytes(6).toString('hex');
  } while (id === '000000000000');
  return id;
}

async function pushDevice(
  d: ApnsDevice,
  fleet: AggregatedUserFleet,
  urgentRev: number,
  emptyAt?: number,
) {
  const user = d.user_id,
    now = Date.now(),
    k = key(d);
  const seen = deviceUrgentSeen.get(k) ?? 0;
  const deviceUrgent = urgentRev > seen;
  const online = sendSockets(d, fleet);
  const started = d.activity_started_at_ms;
  const retireAt = started === null ? Infinity : started + RETIRE;
  const endAt = Math.min(
    retireAt,
    emptyAt === undefined ? Infinity : emptyAt + EMPTY,
  );
  const disabled = !d.live_activity_enabled || !isLiveActivityGloballyEnabled();
  if (d.activity_push_token && endAt > now && Number.isFinite(endAt))
    schedule(user, endAt);
  if (sending.has(k)) {
    schedule(user, now + 1000, false);
    return;
  }
  // Consume only the revision captured by this flush, before awaiting any writes.
  deviceUrgentSeen.set(k, Math.max(seen, urgentRev));
  if (d.activity_push_token && (disabled || endAt <= now)) {
    sending.add(k);
    try {
      if (await endActivityToken(d)) {
        if (clearDeviceActivity(d) && !disabled && fleet.hasActiveWork)
          schedule(user, Date.now() + GAP);
      } else schedule(user, Date.now() + GAP);
    } finally {
      sending.delete(k);
    }
    return;
  }
  if (online || disabled || !allowedTarget(d)) return;
  const start = !d.activity_push_token;
  const token = d.activity_push_token ?? d.push_to_start_token;
  if (!token || (start && !fleet.hasActiveWork)) return;
  const last = d.last_pushed_at_ms;
  if (last !== null) {
    // Without an update token we cannot end an earlier card that APNs may have started.
    const pending = start && d.last_pushed_hash?.startsWith('start:');
    const unchanged =
      start || fingerprint(fleetSnapshot(fleet, d)) === d.last_pushed_hash;
    const due = last + (pending ? START_HOLD : unchanged ? REFRESH : GAP);
    if (now < due && (unchanged || !deviceUrgent)) {
      schedule(user, due);
      return;
    }
  }
  const config = resolveApnsConfig();
  if (config?.mode !== 'direct') return;
  const attributes = start
    ? {
        accountHash: d.account_hash,
        bindingTag: computeSessionTag(d.device_id, d.session_id!),
        fleetInstanceId: randomBytes(8).toString('hex'),
        privacyEpoch: d.privacy_epoch,
        startAttemptId: startAttemptId(),
      }
    : undefined;
  let sentHash: string | undefined;
  let sentAt = 0;
  sending.add(k);
  try {
    const result = await getSharedApnsHttp2Pool().send(
      apnsOrigin(d.environment),
      config,
      () => {
        const fresh = current(d);
        if (
          !active() ||
          !fresh?.live_activity_enabled ||
          !isLiveActivityGloballyEnabled() ||
          activeWsDevices.has(k) ||
          fresh.activity_gen !== d.activity_gen ||
          fresh.activity_push_token !== d.activity_push_token ||
          (start && fresh.push_to_start_token !== token) ||
          fresh.privacy_epoch !== d.privacy_epoch ||
          fresh.bundle_id !== d.bundle_id ||
          fresh.environment !== d.environment
        )
          return;
        // Permissions can change during connection setup or backoff without revoking the session.
        const freshFleet = aggregateFleetForUser(user);
        if (start && !freshFleet.hasActiveWork) return;
        const liveState = fleetSnapshot(freshFleet, fresh);
        if (
          liveState.redacted !==
          effectiveHidePreview(fresh, resolveGlobalHidePreview())
        )
          return;
        const built = attributes
          ? buildLiveActivityStartPayload({ attributes, state: liveState })
          : buildLiveActivityUpdatePayload({ state: liveState });
        if (!built.ok) return;
        const expires = liveState.eventTs + (start ? 60 : 900);
        sentHash = fingerprint(liveState);
        sentAt = Date.now();
        return {
          token,
          topic: activityTopic(d),
          type: 'liveactivity',
          priority: start || deviceUrgent ? 10 : 5,
          expiration: liveState.redacted
            ? expires
            : Math.min(
                expires,
                Math.floor(fresh.full_preview_lease_until_ms! / 1000),
              ),
          json: built.json,
        };
      },
    );
    if (!active()) return;
    if (
      sentHash !== undefined &&
      (result.status === 200 || (start && result.reason === 'transport_error'))
    ) {
      markPushed(d, start ? 'start:' + sentHash : sentHash, sentAt);
      schedule(user, sentAt + (start ? START_HOLD : REFRESH));
    } else if (result.status === 410 && !start) {
      clearDeviceActivity(d);
      schedule(user, now + GAP);
    } else if (result.status === 410 && start) {
      clearStartToken(d);
    } else if (result.reason !== 'cancelled') schedule(user, now + GAP);
    else if (current(d) && !activeWsDevices.has(k))
      schedule(user, Date.now() + GAP);
  } finally {
    sending.delete(k);
  }
}

async function flush(user: string) {
  const urgentRev = userUrgentRev.get(user) ?? 0;
  const devices = listDevices(user).filter(current);
  if (!devices.length) {
    emptySince.delete(user);
    badges.delete(user);
    return;
  }
  const fleet = aggregateFleetForUser(user);
  const now = Date.now();
  // Terminal items age out of the projection even in the absence of another dirty event.
  if (
    !fleet.hasActiveWork &&
    (fleet.done || fleet.failed) &&
    devices.some((d) => d.activity_id)
  )
    schedule(user, now + EMPTY);
  if (
    fleet.hasActiveWork ||
    fleet.done ||
    fleet.failed ||
    !devices.some((d) => d.activity_id)
  )
    emptySince.delete(user);
  else if (devices.some((d) => d.activity_id) && !emptySince.has(user))
    emptySince.set(user, now);
  const clearBadge = badges.has(user) && fleet.actionableCount === 0;
  const tasks = devices.map((d) =>
    pushDevice(d, fleet, urgentRev, emptySince.get(user)),
  );
  const syncs = listApnsPushSubscriptions(user).map(async (sub) => {
    const d = devices.find(
      (row) =>
        row.device_id === sub.device_id && row.session_id === sub.session_id,
    );
    if (!d || activeWsDevices.has(key(d))) return true;
    const times = (syncTimes.get(key(d)) ?? []).filter(
      (t) => now - t < 3600_000,
    );
    if (
      !clearBadge &&
      (times.length >= 2 || now - (times.at(-1) ?? 0) < 1200_000)
    )
      return true;
    const ok = await sendWidgetSync(
      sub,
      clearBadge,
      () =>
        active() &&
        !activeWsDevices.has(key(d)) &&
        (!clearBadge || aggregateFleetForUser(user).actionableCount === 0),
    );
    if (ok && !clearBadge) syncTimes.set(key(d), [...times, now]);
    return ok;
  });
  const [results] = await Promise.all([Promise.all(syncs), Promise.all(tasks)]);
  if (clearBadge && results.every(Boolean)) badges.delete(user);
}
