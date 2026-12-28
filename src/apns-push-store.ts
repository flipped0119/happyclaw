import type { Database } from 'better-sqlite3';

export type ApnsEnvironment = 'production' | 'sandbox';
interface Metadata {
  bundle_id: string;
  environment: ApnsEnvironment;
  platform: string;
}
export interface ApnsPushSubscription extends Metadata {
  device_token: string;
  user_id: string;
  session_id: string;
  device_id: string | null;
  user_agent: string | null;
  created_at: string;
  last_success_at: string | null;
  last_error_reason: string | null;
  consecutive_bad_token_count: number;
  last_bad_token_at_ms: number | null;
}

export interface ApnsDevice extends Metadata {
  device_id: string;
  user_id: string;
  session_id: string | null;
  account_hash: string;
  owner_epoch: number;
  hide_preview: number;
  full_preview_lease_until_ms: number | null;
  privacy_epoch: number;
  badge_enabled: number;
  time_sensitive_enabled: number;
  live_activity_enabled: number;
  approval_actions_v3: number;
  push_to_start_token: string | null;
  activity_id: string | null;
  activity_push_token: string | null;
  activity_started_at_ms: number | null;
  start_token_seq: number;
  activity_gen: number;
  activity_token_seq: number;
  prefs_rev: number;
  last_pushed_at_ms: number | null;
  last_pushed_hash: string | null;
  updated_at_ms: number;
}

const LEASE_MS = 7 * 86400_000;
const clearActivity =
  'activity_id=NULL,activity_push_token=NULL,activity_started_at_ms=NULL';
let database: Database | null;
export function initApnsPushStore(db: Database | null) {
  database = db;
}
function db() {
  if (!database) throw new Error('APNs store unavailable');
  return database;
}

export class ApnsError extends Error {
  constructor(
    public code: string,
    public status: 400 | 401 | 409 = 409,
  ) {
    super(code);
  }
}
export function sessionAlive(user: string, session: string) {
  return !!db()
    .prepare(
      `SELECT 1 FROM user_sessions WHERE user_id=? AND id=?
    AND julianday(expires_at)>julianday(?)`,
    )
    .get(user, session, new Date().toISOString());
}
function write<T>(user: string, session: string, fn: () => T) {
  return db()
    .transaction(() => {
      if (!sessionAlive(user, session))
        throw new ApnsError('session_invalid', 401);
      return fn();
    })
    .immediate();
}
export function getDevice(id: string) {
  return db()
    .prepare('SELECT * FROM apns_devices WHERE device_id=?')
    .get(id) as ApnsDevice | undefined;
}
export function ownedDevice(user: string, session: string, id: string) {
  const d = getDevice(id);
  if (
    d?.user_id === user &&
    d.session_id === session &&
    sessionAlive(user, session)
  )
    return d;
}
export function listDevices(user: string) {
  return db()
    .prepare(
      'SELECT * FROM apns_devices WHERE user_id=? AND session_id IS NOT NULL',
    )
    .all(user) as ApnsDevice[];
}
export function fleetUsers() {
  return (
    db()
      .prepare(
        `SELECT DISTINCT user_id FROM apns_devices WHERE session_id IS NOT NULL
    AND (activity_push_token IS NOT NULL OR push_to_start_token IS NOT NULL)`,
      )
      .all() as { user_id: string }[]
  ).map((r) => r.user_id);
}
export function listApnsPushSubscriptions(user: string) {
  return db()
    .prepare('SELECT * FROM apns_push_subscriptions WHERE user_id=?')
    .all(user) as ApnsPushSubscription[];
}
export function getApnsPushSubscription(token: string) {
  return db()
    .prepare('SELECT * FROM apns_push_subscriptions WHERE device_token=?')
    .get(token) as ApnsPushSubscription | undefined;
}

export function effectiveHidePreview(
  d: ApnsDevice | undefined,
  global: boolean,
  now = Date.now(),
) {
  return (
    global ||
    d?.hide_preview !== 0 ||
    (d.full_preview_lease_until_ms ?? 0) <= now
  );
}
export function renewPreviewLease(user: string, session: string, id: string) {
  return write(user, session, () => {
    db()
      .prepare(
        `UPDATE apns_devices SET full_preview_lease_until_ms=?
      WHERE device_id=? AND user_id=? AND session_id=? AND hide_preview=0
        AND full_preview_lease_until_ms>?`,
      )
      .run(Date.now() + LEASE_MS, id, user, session, Date.now());
    return ownedDevice(user, session, id);
  });
}

interface Identity extends Partial<Metadata> {
  device_id: string;
  owner_epoch?: number;
  account_hash?: string;
}
function insertDevice(
  user: string,
  session: string,
  input: Identity,
  privacy = 1,
) {
  if (!input.owner_epoch || !input.account_hash)
    throw new ApnsError('invalid_request', 400);
  db()
    .prepare(
      `INSERT INTO apns_devices(device_id,user_id,session_id,owner_epoch,account_hash,
    bundle_id,environment,platform,privacy_epoch,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      input.device_id,
      user,
      session,
      input.owner_epoch,
      input.account_hash,
      input.bundle_id ?? 'io.happyclaw.ios',
      input.environment ?? 'production',
      input.platform ?? 'ios',
      privacy,
      Date.now(),
    );
}

type Registration = Metadata & Partial<Identity> & { device_token: string };
export function registerDevice(
  user: string,
  session: string,
  input: Registration,
  agent: string | null,
  limit = 20,
) {
  return write(user, session, () => {
    const {
      device_id: id,
      device_token: token,
      owner_epoch: epoch,
      bundle_id,
      environment,
      platform,
    } = input;
    const old = id ? getDevice(id) : undefined;
    if (id && (!epoch || !input.account_hash))
      throw new ApnsError('invalid_request', 400);
    if (old && (epoch ?? 0) < old.owner_epoch)
      throw new ApnsError('stale_owner_epoch');
    const takeover = old && (epoch ?? 0) > old.owner_epoch;
    if (
      old &&
      !takeover &&
      (old.user_id !== user || old.session_id !== session)
    )
      throw new ApnsError('device_session_mismatch');
    const sub = getApnsPushSubscription(token);
    if (sub && sub.user_id !== user && !(takeover && sub.device_id === id)) {
      // Align with Web Push: drop the old account's subscription (and revoke its device)
      // before returning 409 so the previous account can never keep pushing previews here.
      db()
        .prepare('DELETE FROM apns_push_subscriptions WHERE device_token=?')
        .run(token);
      const oldSubDevice = sub.device_id ? getDevice(sub.device_id) : undefined;
      let revokedPrevious: ApnsDevice | undefined;
      if (oldSubDevice && oldSubDevice.user_id === sub.user_id) {
        db()
          .prepare(
            `UPDATE apns_devices SET session_id=NULL,hide_preview=1,
      full_preview_lease_until_ms=NULL,push_to_start_token=NULL,${clearActivity} WHERE device_id=?`,
          )
          .run(oldSubDevice.device_id);
        revokedPrevious = oldSubDevice;
      }
      return { conflict: true as const, previous: revokedPrevious };
    }

    if (id) {
      // Re-insert inside the same write transaction so every owner-scoped field resets to its DDL default.
      if (takeover)
        db().prepare('DELETE FROM apns_devices WHERE device_id=?').run(id);
      if (!old || takeover)
        insertDevice(
          user,
          session,
          { ...input, device_id: id },
          (old?.privacy_epoch ?? 0) + 1,
        );
      else {
        db()
          .prepare(
            `UPDATE apns_devices SET bundle_id=?,environment=?,platform=?,updated_at_ms=?
          WHERE device_id=?`,
          )
          .run(bundle_id, environment, platform, Date.now(), id);
        renewPreviewLease(user, session, id);
      }
      db()
        .prepare(
          'DELETE FROM apns_push_subscriptions WHERE device_id=? AND device_token<>?',
        )
        .run(id, token);
    }
    // Legacy clients cannot revoke the device's plaintext lease on App Lock.
    const device = id ?? null;
    db()
      .prepare(
        `INSERT INTO apns_push_subscriptions
      (device_token,user_id,session_id,device_id,bundle_id,environment,platform,user_agent,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(device_token) DO UPDATE SET user_id=excluded.user_id,session_id=excluded.session_id,
        device_id=excluded.device_id,bundle_id=excluded.bundle_id,environment=excluded.environment,
        platform=excluded.platform,user_agent=excluded.user_agent,created_at=excluded.created_at`,
      )
      .run(
        token,
        user,
        session,
        device,
        bundle_id,
        environment,
        platform,
        agent,
        new Date().toISOString(),
      );
    db()
      .prepare(
        `DELETE FROM apns_push_subscriptions WHERE device_token IN
      (SELECT device_token FROM apns_push_subscriptions WHERE user_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)`,
      )
      .run(user, limit);
    return {
      conflict: false as const,
      device: id ? getDevice(id) : undefined,
      previous: takeover ? old : undefined,
    };
  });
}

export function unregisterDevice(
  user: string,
  session: string,
  id?: string,
  token?: string,
) {
  return write(user, session, () => {
    db()
      .prepare(
        `DELETE FROM apns_push_subscriptions WHERE user_id=? AND session_id=?
      AND (device_id=? OR device_token=?)`,
      )
      .run(user, session, id ?? null, token ?? null);
    if (!id) return;
    const d = ownedDevice(user, session, id);
    if (d)
      db()
        .prepare(
          `UPDATE apns_devices SET session_id=NULL,hide_preview=1,
      full_preview_lease_until_ms=NULL,push_to_start_token=NULL,${clearActivity} WHERE device_id=?`,
        )
        .run(id);
    return d;
  });
}

interface Prefs extends Identity {
  prefs_rev: number;
  hide_preview?: boolean;
  badge_enabled?: boolean;
  time_sensitive_enabled?: boolean;
  live_activity_enabled?: boolean;
  approval_actions_v3?: boolean;
}
export function updatePrefs(user: string, session: string, input: Prefs) {
  return write(user, session, () => {
    const id = input.device_id;
    const old = getDevice(id);
    if (!old) insertDevice(user, session, input);
    if (old && input.owner_epoch && input.owner_epoch < old.owner_epoch)
      throw new ApnsError('stale_owner_epoch');
    const d = ownedDevice(user, session, id);
    if (!d || (input.owner_epoch && input.owner_epoch !== d.owner_epoch))
      throw new ApnsError('device_session_mismatch');
    const hide = Number(input.hide_preview ?? d.hide_preview);
    const lease = hide
      ? null
      : input.hide_preview === false
        ? Date.now() + LEASE_MS
        : d.full_preview_lease_until_ms;
    const enabled = Number(
      input.live_activity_enabled ?? d.live_activity_enabled,
    );
    const { changes } = db()
      .prepare(
        `UPDATE apns_devices SET prefs_rev=?,hide_preview=?,full_preview_lease_until_ms=?,
      privacy_epoch=privacy_epoch+?,badge_enabled=?,time_sensitive_enabled=?,approval_actions_v3=?,
      live_activity_enabled=?,updated_at_ms=? ${enabled ? '' : ',' + clearActivity}
      WHERE device_id=? AND user_id=? AND session_id=? AND prefs_rev<?`,
      )
      .run(
        input.prefs_rev,
        hide,
        lease,
        Number(hide > d.hide_preview),
        Number(input.badge_enabled ?? d.badge_enabled),
        Number(input.time_sensitive_enabled ?? d.time_sensitive_enabled),
        Number(input.approval_actions_v3 ?? d.approval_actions_v3),
        enabled,
        Date.now(),
        id,
        user,
        session,
        input.prefs_rev,
      );
    return {
      device: getDevice(id)!,
      ignored: !changes,
      previous: changes && !enabled ? d : undefined,
    };
  });
}

type Operation = { device_id: string; op_seq: number } & (
  | { kind: 'start_token'; push_to_start_token: string }
  | {
      kind: 'activity';
      activity_id: string;
      activity_gen: number;
      ended?: boolean;
      push_token?: string;
    }
);
export function updateActivity(
  user: string,
  session: string,
  input: Operation,
) {
  return write(user, session, () => {
    const { device_id: id, op_seq: seq } = input;
    const d = ownedDevice(user, session, id);
    if (!d) throw new ApnsError('device_session_mismatch');
    const ignored = { device: d, ignored: true, previous: undefined };
    let previous: ApnsDevice | undefined;
    if (input.kind === 'start_token') {
      if (seq <= d.start_token_seq) return ignored;
      db()
        .prepare(
          `UPDATE apns_devices SET start_token_seq=?,push_to_start_token=?,updated_at_ms=? WHERE device_id=?`,
        )
        .run(seq, input.push_to_start_token || null, Date.now(), id);
    } else if (input.ended) {
      if (
        input.activity_gen !== d.activity_gen ||
        input.activity_id !== d.activity_id
      )
        return ignored;
      clearDeviceActivity(d);
    } else {
      const gen = input.activity_gen;
      if (
        gen < d.activity_gen ||
        (gen === d.activity_gen &&
          (seq <= d.activity_token_seq ||
            (d.activity_id && d.activity_id !== input.activity_id)))
      )
        return ignored;
      const fresh = gen > d.activity_gen || !d.activity_id;
      if (
        fresh &&
        d.activity_push_token &&
        d.activity_push_token !== input.push_token
      )
        previous = d;
      db()
        .prepare(
          `UPDATE apns_devices SET activity_id=?,activity_gen=?,activity_token_seq=?,
        activity_push_token=?,activity_started_at_ms=?,updated_at_ms=?,
        last_pushed_at_ms=NULL,last_pushed_hash=NULL WHERE device_id=?`,
        )
        .run(
          input.activity_id,
          gen,
          seq,
          input.push_token,
          fresh ? Date.now() : d.activity_started_at_ms,
          Date.now(),
          id,
        );
    }
    return { device: getDevice(id)!, ignored: false, previous };
  });
}

// Keep the send timestamp so a foreground response still respects the rolling cooldown.
export function liftPendingStart(d: ApnsDevice) {
  db()
    .prepare(
      `UPDATE apns_devices SET last_pushed_hash=NULL
    WHERE device_id=? AND session_id=? AND owner_epoch=? AND last_pushed_hash LIKE 'start:%'`,
    )
    .run(d.device_id, d.session_id, d.owner_epoch);
}

export function clearStartToken(d: ApnsDevice) {
  db()
    .prepare(
      `UPDATE apns_devices SET push_to_start_token=NULL WHERE device_id=? AND session_id=?
    AND owner_epoch=? AND start_token_seq=? AND push_to_start_token=?`,
    )
    .run(
      d.device_id,
      d.session_id,
      d.owner_epoch,
      d.start_token_seq,
      d.push_to_start_token,
    );
}
export function clearDeviceActivity(d: ApnsDevice) {
  return db()
    .prepare(
      `UPDATE apns_devices SET ${clearActivity},last_pushed_hash=NULL,last_pushed_at_ms=NULL
    WHERE device_id=? AND session_id=? AND activity_gen=? AND activity_push_token IS ? AND owner_epoch=?`,
    )
    .run(
      d.device_id,
      d.session_id,
      d.activity_gen,
      d.activity_push_token,
      d.owner_epoch,
    ).changes;
}
export function markPushed(d: ApnsDevice, hash: string, at: number) {
  db()
    .prepare(
      `UPDATE apns_devices SET last_pushed_hash=?,last_pushed_at_ms=?
    WHERE device_id=? AND session_id=? AND activity_push_token IS ? AND push_to_start_token IS ? AND owner_epoch=?`,
    )
    .run(
      hash,
      at,
      d.device_id,
      d.session_id,
      d.activity_push_token,
      d.push_to_start_token,
      d.owner_epoch,
    );
}

export function recordDelivery(
  sub: ApnsPushSubscription,
  status: number,
  reason: string,
  started: number,
) {
  return db()
    .transaction(() => {
      const row = getApnsPushSubscription(sub.device_token);
      if (
        !row ||
        row.session_id !== sub.session_id ||
        row.created_at !== sub.created_at ||
        (row.last_success_at && Date.parse(row.last_success_at) > started)
      )
        return false;
      const now = Date.now();
      if (status === 200) {
        db()
          .prepare(
            `UPDATE apns_push_subscriptions SET last_success_at=?,last_error_reason=NULL,
        consecutive_bad_token_count=0,last_bad_token_at_ms=NULL WHERE device_token=?`,
          )
          .run(new Date(now).toISOString(), row.device_token);
        return false;
      }
      const strike =
        status === 400 &&
        reason === 'BadDeviceToken' &&
        (row.last_bad_token_at_ms === null ||
          now - row.last_bad_token_at_ms >= 600_000);
      if (
        (status === 410 && reason === 'Unregistered') ||
        (strike && row.consecutive_bad_token_count >= 2)
      ) {
        db()
          .prepare('DELETE FROM apns_push_subscriptions WHERE device_token=?')
          .run(row.device_token);
        return true;
      }
      db()
        .prepare(
          `UPDATE apns_push_subscriptions SET last_error_reason=?,consecutive_bad_token_count=?,
      last_bad_token_at_ms=? WHERE device_token=?`,
        )
        .run(
          reason,
          row.consecutive_bad_token_count + Number(strike),
          strike ? now : row.last_bad_token_at_ms,
          row.device_token,
        );
      return false;
    })
    .immediate();
}
