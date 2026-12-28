/**
 * /api/push — Web Push & Native APNs / Live Activity subscriptions of the
 * signed-in account (RFC-0002 §2.4).
 *
 * Every route works on the caller's own subscriptions only. Guests have no
 * push (the guest guard denies the whole prefix, and each handler checks the
 * role as well).
 */
import { Hono } from 'hono';
import { z } from 'zod';

import { authMiddleware } from '../middleware/auth.js';
import type { Variables } from '../web-context.js';
import type { AuthUser } from '../types.js';
import {
  deleteWebPushSubscription,
  listStaleWebPushSubscriptions,
  listWebPushSubscriptions,
  upsertWebPushSubscription,
} from '../web-push-store.js';
import {
  PUSH_ENDPOINT_MAX_LENGTH,
  deliverToUser,
  endpointId,
  getVapidPublicKey,
  isAllowedPushEndpoint,
  normalizePushEndpoint,
  type WebPushPayload,
} from '../web-push.js';
import {
  deleteBoundApnsPushSubscription,
  deleteLegacyApnsPushSubscription,
  getApnsPushSubscription,
  listApnsPushSubscriptions,
  upsertApnsPushSubscriptionDetailed,
} from '../apns-push-store.js';
import {
  deliverApnsToUser,
  getApnsStatus,
  isBundleIdAllowedByServer,
  isLiveActivityGloballyEnabled,
  maskDeviceToken,
  resolveGlobalHidePreview,
} from '../apns-push.js';
import {
  bindApnsDevice,
  claimLiveActivity,
  clearTokenRedactedAfterDowngrade,
  deleteApnsLiveActivityToken,
  getDeviceInstallation,
  getDevicePolicyByBindingId,
  getDeviceState,
  listDevicePoliciesForUser,
  listLiveActivityTokensForUser,
  MAX_PRIVACY_EPOCH,
  reconcileApnsLiveActivities,
  registerLiveActivityStartToken,
  registerLiveActivityUpdateToken,
  updateApnsDevicePolicy,
  updateApnsDevicePresence,
  verifyActiveDeviceBinding,
  verifyDeviceBindingForDelivery,
  verifyDeviceSecret,
} from '../apns-live-activity-store.js';
import {
  aggregateFleetForUser,
  buildLiveActivityEndPayload,
  buildLiveActivityUpdatePayload,
  buildRedactedFleetState,
} from '../apns-fleet-aggregator.js';
import {
  buildContentStateForDevice,
  evaluateRemoteStartForDevice,
} from '../apns-live-activity-pusher.js';

/**
 * Subscriptions kept per account; registering more drops the ones refreshed
 * longest ago (a browser re-registers its own every few minutes it is open).
 */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 20;

/** Test pushes an account may send per window. */
export const PUSH_TEST_LIMIT = 3;
export const PUSH_TEST_WINDOW_MS = 60_000;
const recentTests = new Map<string, number[]>();

/** Whether the account may send a test push now; records it when it may. */
function takePushTestSlot(userId: string, now = Date.now()): boolean {
  for (const [id, times] of recentTests) {
    if (times.every((at) => now - at >= PUSH_TEST_WINDOW_MS)) {
      recentTests.delete(id);
    }
  }
  const times = (recentTests.get(userId) ?? []).filter(
    (at) => now - at < PUSH_TEST_WINDOW_MS,
  );
  if (times.length >= PUSH_TEST_LIMIT) {
    recentTests.set(userId, times);
    return false;
  }
  times.push(now);
  recentTests.set(userId, times);
  return true;
}

/** Forget the test-push budget (tests only). */
export function resetPushTestLimitForTests(): void {
  recentTests.clear();
}

const uuidSchema = z.string().uuid();
const hex64Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Must be 64 lowercase hex characters');
const hex16Schema = z
  .string()
  .regex(/^[0-9a-f]{16}$/, 'Must be 16 lowercase hex characters');
const hex12Schema = z
  .string()
  .regex(/^[0-9a-f]{12}$/, 'Must be 12 lowercase hex characters');
const apnsTokenHexSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{32,256}$/, 'Invalid APNs hex device token');

const base64Url = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_\-+/=]+$/);

export const PushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .max(PUSH_ENDPOINT_MAX_LENGTH)
    .refine(isAllowedPushEndpoint, 'Unsupported push service endpoint'),
  keys: z.object({ p256dh: base64Url, auth: base64Url }),
});

export const PushUnsubscribeSchema = z.object({
  endpoint: z.string().min(1).max(PUSH_ENDPOINT_MAX_LENGTH),
});

export const ApnsRegisterSchema = z
  .object({
    device_token: apnsTokenHexSchema,
    bundle_id: z.string().trim().min(1).max(160).default('io.happyclaw.ios'),
    platform: z.enum(['ios', 'ipados', 'macos']).default('ios'),
    environment: z.enum(['production', 'sandbox']).default('production'),
    device_id: uuidSchema.optional(),
    device_secret: hex64Schema.optional(),
    binding_id: uuidSchema.optional(),
  })
  .refine(
    (d) =>
      (d.binding_id === undefined &&
        d.device_id === undefined &&
        d.device_secret === undefined) ||
      (d.binding_id !== undefined &&
        d.device_id !== undefined &&
        d.device_secret !== undefined),
    'device_id, device_secret, and binding_id must be provided together',
  );

export const ApnsUnregisterSchema = z
  .object({
    device_token: z.string().trim().min(1).max(256),
    device_id: uuidSchema.optional(),
    device_secret: hex64Schema.optional(),
    binding_id: uuidSchema.optional(),
    registration_id: uuidSchema.optional(),
  })
  .refine(
    (d) =>
      (d.binding_id === undefined &&
        d.registration_id === undefined &&
        d.device_secret === undefined) ||
      (d.binding_id !== undefined &&
        d.registration_id !== undefined &&
        d.device_secret !== undefined),
    'Bound unregister requires device_secret, binding_id, and registration_id',
  );

export const ApnsDeviceBindSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  account_hash: hex16Schema,
  binding_epoch: z.number().int().min(1),
  expected_server_generation: z.number().int().min(1).optional(),
  supports_versioned_work_item_actions: z.boolean().optional(),
});

export const ApnsDevicePolicySchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
  policy_revision: z.number().int().min(1),
  minimum_privacy_epoch: z
    .number()
    .int()
    .min(1)
    .max(MAX_PRIVACY_EPOCH)
    .optional(),
  privacy_mode: z.enum(['full', 'redacted']),
  badge_enabled: z.boolean(),
  time_sensitive_enabled: z.boolean(),
  live_activity_enabled: z.boolean(),
  supports_versioned_work_item_actions: z.boolean().optional(),
});

export const ApnsDevicePresenceSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
  foreground: z.boolean(),
  visible_chat_jid: z.string().max(256).optional(),
  visible_agent_id: z.string().max(128).optional(),
  renew_full_preview: z.boolean().optional(),
  expected_policy_revision: z.number().int().min(1).optional(),
});

export const ApnsLiveActivityStartTokenSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
  start_token_op_seq: z.number().int().min(1),
  push_to_start_token: apnsTokenHexSchema,
  bundle_id: z.string().trim().min(1).max(160).default('io.happyclaw.ios'),
  environment: z.enum(['production', 'sandbox']).default('production'),
});

export const ApnsLiveActivityClaimSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
});

export const ApnsLiveActivityUpdateTokenSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
  activity_id: z.string().trim().min(1).max(128),
  fleet_instance_id: hex16Schema,
  start_attempt_id: hex12Schema,
  push_token: apnsTokenHexSchema,
  token_op_seq: z.number().int().min(1),
  bundle_id: z.string().trim().min(1).max(160).default('io.happyclaw.ios'),
  environment: z.enum(['production', 'sandbox']).default('production'),
});

export const ApnsLiveActivityReconcileSchema = z.object({
  device_id: uuidSchema,
  device_secret: hex64Schema,
  binding_id: uuidSchema,
  reconciliation_gen: z.number().int().min(1),
  observed_row_version: z.number().int().min(0),
  observed_binding_token_revision: z.number().int().min(0),
  active_activities: z
    .array(
      z.object({
        activity_id: z.string().trim().min(1).max(128),
        fleet_instance_id: hex16Schema,
      }),
    )
    .max(32),
});

const DeleteActivityClaimAbortedSchema = z
  .object({
    scope: z.literal('activity'),
    device_id: uuidSchema,
    device_secret: hex64Schema,
    binding_id: uuidSchema,
    fleet_instance_id: hex16Schema,
    reason: z.literal('claim_aborted'),
    start_attempt_id: hex12Schema,
    expected_row_version: z.number().int().min(1),
  })
  .strict();

const DeleteActivityEndedSchema = z
  .object({
    scope: z.literal('activity'),
    device_id: uuidSchema,
    device_secret: hex64Schema,
    binding_id: uuidSchema,
    fleet_instance_id: hex16Schema,
    reason: z.enum(['ended', 'user_dismissed']),
    activity_id: z.string().trim().min(1).max(128),
    token_op_seq: z.number().int().min(1),
  })
  .strict();

const DeleteTokenStartSchema = z
  .object({
    scope: z.literal('token'),
    device_id: uuidSchema,
    device_secret: hex64Schema,
    binding_id: uuidSchema,
    token_kind: z.literal('push_to_start'),
    registration_id: uuidSchema,
    start_token_op_seq: z.number().int().min(1),
  })
  .strict();

const DeleteTokenUpdateSchema = z
  .object({
    scope: z.literal('token'),
    device_id: uuidSchema,
    device_secret: hex64Schema,
    binding_id: uuidSchema,
    token_kind: z.literal('push_to_update'),
    registration_id: uuidSchema,
    activity_id: z.string().trim().min(1).max(128).optional(),
    token_op_seq: z.number().int().min(1),
  })
  .strict();

const DeleteDeviceSchema = z
  .object({
    scope: z.literal('device'),
    device_id: uuidSchema,
    device_secret: hex64Schema,
    binding_id: uuidSchema,
    delete_op_id: uuidSchema,
    expected_binding_token_revision: z.number().int().min(0),
    reason: z.enum(['sign_out', 'disabled']),
  })
  .strict();

export const ApnsLiveActivityDeleteTokenSchema = z.discriminatedUnion('scope', [
  z.discriminatedUnion('reason', [
    DeleteActivityClaimAbortedSchema,
    DeleteActivityEndedSchema,
  ]),
  z.discriminatedUnion('token_kind', [
    DeleteTokenStartSchema,
    DeleteTokenUpdateSchema,
  ]),
  DeleteDeviceSchema,
]);

const pushRoutes = new Hono<{ Variables: Variables }>();

pushRoutes.use('*', authMiddleware);
pushRoutes.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  if ((c.get('user') as AuthUser).role === 'guest') {
    return c.json(
      { error: 'Web Push is not available to guest accounts' },
      403,
    );
  }
  await next();
});

/** The VAPID public key a browser subscribes with. */
pushRoutes.get('/vapid-public-key', (c) => {
  const publicKey = getVapidPublicKey();
  if (!publicKey) return c.json({ error: 'Web Push is unavailable' }, 503);
  return c.json({ publicKey });
});

/** Whether push is available, and which devices of the account receive it. */
pushRoutes.get('/status', (c) => {
  const user = c.get('user') as AuthUser;
  const subscriptions = listWebPushSubscriptions(user.id).map((row) => ({
    id: endpointId(row.endpoint),
    user_agent: row.user_agent,
    created_at: row.created_at,
    last_success_at: row.last_success_at,
  }));
  return c.json({
    available: getVapidPublicKey() !== null,
    subscription_count: subscriptions.length,
    subscriptions,
  });
});

/**
 * Register (or refresh) this browser's subscription.
 */
pushRoutes.post('/subscribe', async (c) => {
  const user = c.get('user') as AuthUser;
  if (!getVapidPublicKey()) {
    return c.json({ error: 'Web Push is unavailable' }, 503);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = PushSubscribeSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid push subscription', details: parsed.error.issues },
      400,
    );
  }
  const endpoint = normalizePushEndpoint(parsed.data.endpoint)!;
  const userAgent = c.req.header('user-agent')?.slice(0, 256) ?? null;
  const result = upsertWebPushSubscription({
    endpoint,
    userId: user.id,
    sessionId: c.get('sessionId'),
    p256dh: parsed.data.keys.p256dh,
    auth: parsed.data.keys.auth,
    userAgent,
  });
  if (result === 'conflict') {
    return c.json(
      {
        error:
          'This browser subscription belongs to another account; subscribe again',
        code: 'push_subscription_conflict',
      },
      409,
    );
  }
  for (const row of listStaleWebPushSubscriptions(
    user.id,
    MAX_PUSH_SUBSCRIPTIONS_PER_USER,
  )) {
    deleteWebPushSubscription(row.endpoint, user.id);
  }
  return c.json({ success: true });
});

/** Remove this browser's subscription. Idempotent. */
pushRoutes.post('/unsubscribe', async (c) => {
  const user = c.get('user') as AuthUser;
  const body = await c.req.json().catch(() => null);
  const parsed = PushUnsubscribeSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  deleteWebPushSubscription(
    normalizePushEndpoint(parsed.data.endpoint) ?? parsed.data.endpoint,
    user.id,
  );
  return c.json({ success: true });
});

/**
 * Send a test notification to every device of the account (only its own
 * subscriptions), a few times a minute at most.
 */
pushRoutes.post('/test', async (c) => {
  const user = c.get('user') as AuthUser;
  if (!takePushTestSlot(user.id)) {
    c.header('Retry-After', String(Math.ceil(PUSH_TEST_WINDOW_MS / 1000)));
    return c.json(
      { error: 'Too many test notifications; try again in a minute' },
      429,
    );
  }
  const payload: WebPushPayload = {
    title: 'HappyClaw',
    body: '推送通知已开启',
    tag: 'test',
    path: '/settings',
    kind: 'test',
  };
  const summary = await deliverToUser(user.id, payload);
  return c.json({ success: summary.delivered > 0, ...summary });
});

// ─── Native Apple APNs & Live Activity endpoints (RFC-0002 §2.4) ───────

pushRoutes.get('/apns/status', (c) => {
  const user = c.get('user') as AuthUser;
  const apns = getApnsStatus();
  const devices = listApnsPushSubscriptions(user.id).map((row) => ({
    device_token_preview: maskDeviceToken(row.device_token),
    bundle_id: row.bundle_id,
    environment: row.environment,
    platform: row.platform,
    created_at: row.created_at,
    last_success_at: row.last_success_at,
    registration_id: row.registration_id,
    device_id: row.device_id,
    binding_id: row.binding_id,
  }));
  const policies = listDevicePoliciesForUser(user.id);
  const laTokens = listLiveActivityTokensForUser(user.id);
  return c.json({
    available: apns.available,
    mode: apns.mode,
    hide_preview: apns.hidePreview,
    global_hide_preview: resolveGlobalHidePreview(),
    device_bind_supported: true,
    live_activity_supported: apns.liveActivitySupported,
    live_activity_enabled_devices: policies.filter(
      (p) => p.live_activity_enabled === 1,
    ).length,
    live_activity_token_count: laTokens.length,
    device_count: devices.length,
    devices,
  });
});

pushRoutes.post('/apns/register', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsRegisterSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid APNs registration', details: parsed.error.issues },
      400,
    );
  }
  const normalizedToken = parsed.data.device_token.toLowerCase();
  const userAgent = c.req.header('user-agent')?.slice(0, 256) ?? null;

  const result = upsertApnsPushSubscriptionDetailed({
    deviceToken: normalizedToken,
    userId: user.id,
    sessionId,
    bundleId: parsed.data.bundle_id,
    environment: parsed.data.environment,
    platform: parsed.data.platform,
    userAgent,
    deviceId: parsed.data.device_id ?? null,
    bindingId: parsed.data.binding_id ?? null,
    maxSubscriptionsPerUser: MAX_PUSH_SUBSCRIPTIONS_PER_USER,
    verifyInTransaction: parsed.data.binding_id
      ? () => {
          const auth = verifyActiveDeviceBinding({
            deviceId: parsed.data.device_id!,
            deviceSecret: parsed.data.device_secret!,
            bindingId: parsed.data.binding_id!,
            userId: user.id,
            sessionId,
          });
          return auth.ok
            ? { ok: true }
            : { ok: false, status: auth.status, code: auth.code };
        }
      : undefined,
  });

  if (result.status === 'auth_failed') {
    return c.json(
      { error: result.authCode ?? 'binding_mismatch', code: result.authCode },
      result.authStatus ?? 409,
    );
  }

  if (result.status === 'conflict_bound') {
    return c.json(
      {
        error: 'Device token is bound under v98 device-bind protocol',
        code: 'device_token_bound',
      },
      409,
    );
  }

  if (parsed.data.binding_id) {
    // Explicit v98 bound registration clears any post-downgrade legacy quarantine.
    clearTokenRedactedAfterDowngrade(normalizedToken);
  }

  const apns = getApnsStatus();
  return c.json({
    success: true,
    configured: apns.available,
    mode: apns.mode,
    hide_preview: apns.hidePreview,
    replaced_previous_account: result.status === 'reassigned',
    registration_id: result.registrationId,
    device_bind_supported: true,
  });
});

pushRoutes.post('/apns/unregister', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsUnregisterSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400);
  const normalizedToken = parsed.data.device_token.toLowerCase();

  if (parsed.data.binding_id && parsed.data.registration_id) {
    // Resolve the target installation STRICTLY from the target binding/subscription
    // so device A's secret can NEVER unregister device B's registration!
    const policy = getDevicePolicyByBindingId(parsed.data.binding_id);
    const subRow = getApnsPushSubscription(normalizedToken);
    const targetDeviceId =
      policy?.device_id ??
      (subRow &&
      subRow.binding_id === parsed.data.binding_id &&
      subRow.registration_id === parsed.data.registration_id &&
      subRow.user_id === user.id &&
      subRow.session_id === sessionId
        ? subRow.device_id
        : null);

    if (!targetDeviceId) {
      return c.json(
        { error: 'binding_mismatch', code: 'binding_mismatch' },
        409,
      );
    }
    if (parsed.data.device_id && parsed.data.device_id !== targetDeviceId) {
      return c.json(
        { error: 'binding_mismatch', code: 'binding_mismatch' },
        409,
      );
    }
    if (
      policy &&
      (policy.user_id !== user.id || policy.session_id !== sessionId)
    ) {
      return c.json(
        { error: 'binding_mismatch', code: 'binding_mismatch' },
        409,
      );
    }
    const inst = getDeviceInstallation(targetDeviceId);
    if (
      !inst ||
      !verifyDeviceSecret(parsed.data.device_secret!, inst.device_secret_hash)
    ) {
      return c.json(
        { error: 'invalid_device_secret', code: 'invalid_device_secret' },
        403,
      );
    }
    deleteBoundApnsPushSubscription(
      normalizedToken,
      user.id,
      sessionId,
      parsed.data.binding_id,
      parsed.data.registration_id,
    );
    return c.json({ success: true });
  }

  deleteLegacyApnsPushSubscription(normalizedToken, user.id, sessionId);
  return c.json({ success: true });
});

pushRoutes.post('/apns/test', async (c) => {
  const user = c.get('user') as AuthUser;
  if (!takePushTestSlot(user.id)) {
    c.header('Retry-After', String(Math.ceil(PUSH_TEST_WINDOW_MS / 1000)));
    return c.json(
      { error: 'Too many test notifications; try again in a minute' },
      429,
    );
  }
  const apns = getApnsStatus();
  if (!apns.available) {
    return c.json(
      {
        error:
          'APNs is not configured on this server (set APNS_KEY_PATH/APNS_KEY_ID/APNS_TEAM_ID or APNS_RELAY_URL)',
      },
      503,
    );
  }
  const summary = await deliverApnsToUser(user.id, {
    title: 'HappyClaw',
    body: 'APNs 远程推送已连接',
    kind: 'test',
  });
  return c.json({ success: summary.delivered > 0, ...summary });
});

pushRoutes.post('/apns/device-bind', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsDeviceBindSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid device-bind payload', details: parsed.error.issues },
      400,
    );
  }
  const result = bindApnsDevice({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    accountHash: parsed.data.account_hash,
    bindingEpoch: parsed.data.binding_epoch,
    expectedServerGeneration: parsed.data.expected_server_generation,
    supportsVersionedWorkItemActions:
      parsed.data.supports_versioned_work_item_actions,
    userId: user.id,
    sessionId,
    globalHidePreview: resolveGlobalHidePreview(),
  });
  if (!result.ok) {
    return c.json(
      {
        error: result.code,
        code: result.code,
        ...(result.min_next_epoch !== undefined
          ? { min_next_epoch: result.min_next_epoch }
          : {}),
        ...(result.server_generation !== undefined
          ? { server_generation: result.server_generation }
          : {}),
      },
      result.status,
    );
  }
  return c.json({
    success: true,
    reused: result.reused,
    binding_id: result.binding_id,
    binding_tag: result.binding_tag,
    binding_epoch: result.binding_epoch,
    server_generation: result.server_generation,
    binding_token_revision: result.binding_token_revision,
    policy: result.policy,
  });
});

pushRoutes.put('/apns/device-policy', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsDevicePolicySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid device-policy payload', details: parsed.error.issues },
      400,
    );
  }
  const nowMs = Date.now();
  const fleet = aggregateFleetForUser(user.id, { nowMs });
  const result = updateApnsDevicePolicy({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    policyRevision: parsed.data.policy_revision,
    minimumPrivacyEpoch: parsed.data.minimum_privacy_epoch,
    privacyMode: parsed.data.privacy_mode,
    badgeEnabled: parsed.data.badge_enabled,
    timeSensitiveEnabled: parsed.data.time_sensitive_enabled,
    liveActivityEnabled: parsed.data.live_activity_enabled,
    supportsVersionedWorkItemActions:
      parsed.data.supports_versioned_work_item_actions,
    userId: user.id,
    sessionId,
    globalHidePreview: resolveGlobalHidePreview(),
    hasActiveWork: fleet.hasActiveWork,
    // Commit active privacy/disable state transitions & Outbox events atomically in the same transaction!
    buildRedactedUpdatePayloadJson: ({ rev, eventTs }) => {
      const state = buildRedactedFleetState({
        rev,
        eventTs,
        needsYou: fleet.needsYou,
        working: fleet.working,
        failed: fleet.failed,
        done: fleet.done,
      });
      const built = buildLiveActivityUpdatePayload({
        state,
        timestampSec: eventTs,
      });
      return built.ok ? built.json : '{}';
    },
    buildEndPayloadJson: ({ rev, eventTs, redacted }) => {
      const built = buildLiveActivityEndPayload({
        state: {
          v: 2,
          rev,
          eventTs,
          needsYou: 0,
          working: 0,
          failed: fleet.failed,
          done: fleet.done,
          redacted,
          items: [],
        },
        timestampSec: eventTs,
      });
      return built.ok ? built.json : '{}';
    },
    nowMs,
  });
  if (!result.ok) {
    return c.json({ error: result.code, code: result.code }, result.status);
  }

  if (result.shouldReevaluateStart) {
    evaluateRemoteStartForDevice({
      userId: user.id,
      deviceId: parsed.data.device_id,
      fleet,
      nowMs,
    });
  }

  return c.json({
    success: true,
    applied: result.applied,
    binding_id: result.binding_id,
    policy: result.policy,
  });
});

pushRoutes.post('/apns/device-presence', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsDevicePresenceSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Invalid device-presence payload',
        details: parsed.error.issues,
      },
      400,
    );
  }
  const nowMs = Date.now();
  const result = updateApnsDevicePresence({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    foreground: parsed.data.foreground,
    visibleChatJid: parsed.data.visible_chat_jid ?? null,
    visibleAgentId: parsed.data.visible_agent_id ?? null,
    renewFullPreview: parsed.data.renew_full_preview,
    expectedPolicyRevision: parsed.data.expected_policy_revision,
    userId: user.id,
    sessionId,
    globalHidePreview: resolveGlobalHidePreview(),
    nowMs,
  });
  if (!result.ok) {
    return c.json({ error: result.code, code: result.code }, result.status);
  }

  if (result.transitionedFgToBg) {
    const fleet = aggregateFleetForUser(user.id, { nowMs });
    if (fleet.hasActiveWork) {
      evaluateRemoteStartForDevice({
        userId: user.id,
        deviceId: parsed.data.device_id,
        fleet,
        nowMs,
      });
    }
  }

  return c.json({
    success: true,
    ttl_seconds: result.ttl_seconds,
    full_preview_lease_until_ms: result.full_preview_lease_until_ms,
    global_hide_preview: result.global_hide_preview,
  });
});

pushRoutes.post('/apns/live-activity/start-token', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsLiveActivityStartTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid start-token payload', details: parsed.error.issues },
      400,
    );
  }
  if (!isBundleIdAllowedByServer(parsed.data.bundle_id)) {
    return c.json(
      { error: 'bundle_id_not_allowed', code: 'bundle_id_not_allowed' },
      400,
    );
  }
  const result = registerLiveActivityStartToken({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    startTokenOpSeq: parsed.data.start_token_op_seq,
    pushToStartToken: parsed.data.push_to_start_token,
    bundleId: parsed.data.bundle_id,
    environment: parsed.data.environment,
    userId: user.id,
    sessionId,
  });
  if (!result.ok) {
    return c.json({ error: result.code, code: result.code }, result.status);
  }
  // If active work is already underway for a background device that previously
  // lacked a start token, reevaluate remote Push-to-Start immediately!
  if (!result.replayed) {
    const nowMs = Date.now();
    const fleet = aggregateFleetForUser(user.id, { nowMs });
    if (fleet.hasActiveWork) {
      evaluateRemoteStartForDevice({
        userId: user.id,
        deviceId: parsed.data.device_id,
        fleet,
        nowMs,
      });
    }
  }
  const apns = getApnsStatus();
  return c.json({
    success: true,
    configured: apns.available,
    mode: apns.mode,
    live_activity_supported: apns.liveActivitySupported,
    registration_id: result.registration_id,
    ...(result.token_invalidated ? { token_invalidated: true } : {}),
    start_token_op_seq: result.start_token_op_seq,
    binding_token_revision: result.binding_token_revision,
  });
});

pushRoutes.post('/apns/live-activity/claim', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsLiveActivityClaimSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid claim payload', details: parsed.error.issues },
      400,
    );
  }
  if (!isLiveActivityGloballyEnabled()) {
    return c.json(
      { error: 'live_activity_disabled', code: 'live_activity_disabled' },
      409,
    );
  }
  const nowMs = Date.now();
  const result = claimLiveActivity({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    userId: user.id,
    sessionId,
    nowMs,
  });
  if (!result.ok) {
    return c.json(
      {
        error: result.code,
        code: result.code,
        ...(result.current_state ? { state: result.current_state } : {}),
        ...(result.row_version !== undefined
          ? { row_version: result.row_version }
          : {}),
      },
      result.status,
    );
  }
  const verified = verifyDeviceBindingForDelivery({
    deviceId: parsed.data.device_id,
    bindingId: parsed.data.binding_id,
    userId: user.id,
    sessionId,
    nowMs,
  });
  if (!verified.valid || !verified.policy) {
    return c.json({ error: 'binding_mismatch', code: 'binding_mismatch' }, 409);
  }
  const policy = verified.policy;
  const fleet = aggregateFleetForUser(user.id, { nowMs });
  const contentState = buildContentStateForDevice({
    fleet,
    policy,
    globalHidePreview: resolveGlobalHidePreview(),
    rev: result.rev,
    eventTs: result.event_ts,
    nowMs,
  });
  return c.json({
    fleet_instance_id: result.fleet_instance_id,
    binding_tag: result.binding_tag,
    privacy_epoch: result.privacy_epoch,
    start_attempt_id: result.start_attempt_id,
    rev: result.rev,
    event_ts: result.event_ts,
    row_version: result.row_version,
    state: result.state,
    content_state: contentState,
  });
});

pushRoutes.post('/apns/live-activity/update-token', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsLiveActivityUpdateTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid update-token payload', details: parsed.error.issues },
      400,
    );
  }
  if (!isBundleIdAllowedByServer(parsed.data.bundle_id)) {
    return c.json(
      { error: 'bundle_id_not_allowed', code: 'bundle_id_not_allowed' },
      400,
    );
  }
  const nowMs = Date.now();
  const fleet = aggregateFleetForUser(user.id, { nowMs });
  const result = registerLiveActivityUpdateToken({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    activityId: parsed.data.activity_id,
    fleetInstanceId: parsed.data.fleet_instance_id,
    startAttemptId: parsed.data.start_attempt_id,
    pushToken: parsed.data.push_token,
    tokenOpSeq: parsed.data.token_op_seq,
    bundleId: parsed.data.bundle_id,
    environment: parsed.data.environment,
    userId: user.id,
    sessionId,
    hasActiveWork: fleet.hasActiveWork,
    buildEndPayloadJson: ({ rev, eventTs, redacted }) => {
      const built = buildLiveActivityEndPayload({
        state: {
          v: 2,
          rev,
          eventTs,
          needsYou: 0,
          working: 0,
          failed: fleet.failed,
          done: fleet.done,
          redacted,
          items: [],
        },
        timestampSec: eventTs,
      });
      return built.ok ? built.json : '{}';
    },
    nowMs,
  });
  if (!result.ok) {
    return c.json({ error: result.code, code: result.code }, result.status);
  }

  const verified = verifyDeviceBindingForDelivery({
    deviceId: parsed.data.device_id,
    bindingId: parsed.data.binding_id,
    userId: user.id,
    sessionId,
    nowMs,
  });
  if (!verified.valid || !verified.policy) {
    return c.json({ error: 'binding_mismatch', code: 'binding_mismatch' }, 409);
  }
  const policy = verified.policy;
  const apns = getApnsStatus();
  const contentState = buildContentStateForDevice({
    fleet,
    policy,
    globalHidePreview: resolveGlobalHidePreview(),
    rev: result.rev,
    eventTs: result.event_ts,
    nowMs,
  });

  return c.json({
    success: true,
    configured: apns.available,
    mode: apns.mode,
    live_activity_supported: apns.liveActivitySupported,
    registration_id: result.registration_id,
    ...(result.token_invalidated ? { token_invalidated: true } : {}),
    fleet_instance_id: result.fleet_instance_id,
    created_privacy_epoch: result.created_privacy_epoch,
    rev: result.rev,
    event_ts: result.event_ts,
    row_version: result.row_version,
    binding_token_revision: result.binding_token_revision,
    state: result.state,
    content_state: contentState,
    should_end: result.should_end,
  });
});

pushRoutes.post('/apns/live-activity/reconcile', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsLiveActivityReconcileSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid reconcile payload', details: parsed.error.issues },
      400,
    );
  }
  const nowMs = Date.now();
  const fleet = aggregateFleetForUser(user.id, { nowMs });
  const result = reconcileApnsLiveActivities({
    deviceId: parsed.data.device_id,
    deviceSecret: parsed.data.device_secret,
    bindingId: parsed.data.binding_id,
    reconciliationGen: parsed.data.reconciliation_gen,
    observedRowVersion: parsed.data.observed_row_version,
    observedBindingTokenRevision: parsed.data.observed_binding_token_revision,
    activeActivities: parsed.data.active_activities,
    userId: user.id,
    sessionId,
    hasActiveWork: fleet.hasActiveWork,
    nowMs,
  });
  if (!result.ok) {
    return c.json(
      {
        error: result.code,
        code: result.code,
        ...(result.row_version !== undefined
          ? { row_version: result.row_version }
          : {}),
        ...(result.binding_token_revision !== undefined
          ? { binding_token_revision: result.binding_token_revision }
          : {}),
      },
      result.status,
    );
  }
  if (result.shouldTriggerRestart) {
    evaluateRemoteStartForDevice({
      userId: user.id,
      deviceId: parsed.data.device_id,
      fleet,
      nowMs,
    });
  }
  return c.json({
    success: true,
    removed: result.removed,
    deferred_pending_start: result.deferred_pending_start,
    row_version: result.row_version,
    binding_token_revision: result.binding_token_revision,
    should_end_activity_ids: result.should_end_activity_ids,
  });
});

pushRoutes.get('/apns/live-activity/snapshot', (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const deviceId = c.req.query('device_id')?.trim() ?? '';
  const bindingId = c.req.query('binding_id')?.trim() ?? '';
  const deviceSecret = c.req.header('x-hc-device-secret')?.trim() ?? '';

  if (
    !uuidSchema.safeParse(deviceId).success ||
    !uuidSchema.safeParse(bindingId).success ||
    !hex64Schema.safeParse(deviceSecret).success
  ) {
    return c.json({ error: 'Invalid snapshot query or headers' }, 400);
  }

  const nowMs = Date.now();
  const auth = verifyActiveDeviceBinding({
    deviceId,
    deviceSecret,
    bindingId,
    userId: user.id,
    sessionId,
    nowMs,
  });
  if (!auth.ok) {
    return c.json({ error: auth.code, code: auth.code }, auth.status);
  }
  const { policy } = auth;
  const stateRow = getDeviceState(user.id, deviceId);
  const fleet = aggregateFleetForUser(user.id, { nowMs });
  const nowSec = Math.floor(nowMs / 1000);
  const rev = stateRow?.last_rev ?? 0;
  const eventTs = stateRow?.last_event_ts ?? nowSec;
  const contentState = buildContentStateForDevice({
    fleet,
    policy,
    globalHidePreview: resolveGlobalHidePreview(),
    rev,
    eventTs,
    nowMs,
  });

  return c.json({
    fleet_instance_id: stateRow?.fleet_instance_id ?? null,
    created_privacy_epoch: stateRow?.created_privacy_epoch ?? null,
    binding_tag: policy.binding_tag,
    policy_privacy_epoch: policy.privacy_epoch,
    rev,
    event_ts: eventTs,
    row_version: stateRow?.row_version ?? 0,
    binding_token_revision: policy.binding_token_revision,
    state: stateRow?.state ?? 'idle',
    content_state: contentState,
  });
});

pushRoutes.delete('/apns/live-activity/token', async (c) => {
  const user = c.get('user') as AuthUser;
  const sessionId = c.get('sessionId');
  const body = await c.req.json().catch(() => null);
  const parsed = ApnsLiveActivityDeleteTokenSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { error: 'Invalid delete token payload', details: parsed.error.issues },
      400,
    );
  }

  const data = parsed.data;
  const nowMs = Date.now();
  let result;
  if (data.scope === 'activity') {
    if (data.reason === 'claim_aborted') {
      result = deleteApnsLiveActivityToken({
        scope: 'activity',
        reason: 'claim_aborted',
        deviceId: data.device_id,
        deviceSecret: data.device_secret,
        bindingId: data.binding_id,
        fleetInstanceId: data.fleet_instance_id,
        startAttemptId: data.start_attempt_id,
        expectedRowVersion: data.expected_row_version,
        userId: user.id,
        sessionId,
        nowMs,
      });
    } else {
      result = deleteApnsLiveActivityToken({
        scope: 'activity',
        reason: data.reason,
        deviceId: data.device_id,
        deviceSecret: data.device_secret,
        bindingId: data.binding_id,
        fleetInstanceId: data.fleet_instance_id,
        activityId: data.activity_id,
        tokenOpSeq: data.token_op_seq,
        userId: user.id,
        sessionId,
        nowMs,
      });
    }
  } else if (data.scope === 'token') {
    result = deleteApnsLiveActivityToken({
      scope: 'token',
      deviceId: data.device_id,
      deviceSecret: data.device_secret,
      bindingId: data.binding_id,
      tokenKind: data.token_kind,
      registrationId: data.registration_id,
      activityId:
        data.token_kind === 'push_to_update' ? data.activity_id : undefined,
      tokenOpSeq:
        data.token_kind === 'push_to_update' ? data.token_op_seq : undefined,
      startTokenOpSeq:
        data.token_kind === 'push_to_start'
          ? data.start_token_op_seq
          : undefined,
      userId: user.id,
      sessionId,
      nowMs,
    });
  } else {
    result = deleteApnsLiveActivityToken({
      scope: 'device',
      deviceId: data.device_id,
      deviceSecret: data.device_secret,
      bindingId: data.binding_id,
      deleteOpId: data.delete_op_id,
      expectedBindingTokenRevision: data.expected_binding_token_revision,
      reason: data.reason,
      userId: user.id,
      sessionId,
      nowMs,
    });
  }

  if (!result.ok) {
    return c.json(
      {
        error: result.code,
        code: result.code,
        ...(result.binding_token_revision !== undefined
          ? { binding_token_revision: result.binding_token_revision }
          : {}),
        ...(result.row_version !== undefined
          ? { row_version: result.row_version }
          : {}),
      },
      result.status,
    );
  }

  if (result.shouldTriggerRestart) {
    const fleet = aggregateFleetForUser(user.id, { nowMs });
    if (fleet.hasActiveWork) {
      evaluateRemoteStartForDevice({
        userId: user.id,
        deviceId: data.device_id,
        fleet,
        nowMs,
      });
    }
  }

  return c.json({
    success: true,
    removed: result.removed,
    binding_token_revision: result.binding_token_revision,
  });
});

export default pushRoutes;
