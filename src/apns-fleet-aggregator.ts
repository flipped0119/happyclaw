import { getGroupsByOwner, getUserById } from './db.js';
import { createHash } from 'node:crypto';
import { listPendingQuestionsForUser } from './routes/inbox.js';
import { canReadWorkItems } from './work-item-access.js';
import {
  listAllOpenWorkItems,
  listRecentTerminalWorkItems,
} from './work-item-store.js';
import {
  deriveWorkStage,
  type WorkItem,
  type WorkStage,
} from './work-items.js';

function hashPair(a: string, b: string) {
  return createHash('sha256')
    .update(a + '\n' + b)
    .digest('hex')
    .slice(0, 16);
}
export const computeSessionTag = hashPair;
export function computeAccountHash(url: string, user: string) {
  return hashPair(url, user.trim());
}

export const FLEET_SCHEMA_VERSION = 2;
export const FLEET_CONTENT_STATE_MAX_BYTES = 3072;
export const FLEET_ENVELOPE_MAX_BYTES = 3900;
export const FLEET_ENVELOPE_FALLBACK_STATE_BYTES = 2400;
export const FLEET_ATTRIBUTES_MAX_BYTES = 160;
export const FLEET_MAX_ITEMS = 4;
export const FLEET_RECENT_ENDED_WINDOW_MS = 3 * 60 * 1000; // 3 minutes
export const FLEET_STALE_INTERVAL_SEC = 900;
export const FLEET_DISMISSAL_DELAY_SEC = 180;
export const FLEET_ACTIVITY_ATTRIBUTES_TYPE = 'HCFleetActivityAttributes';

export type HCFleetItemKind =
  | 'question'
  | 'approval'
  | 'blocked'
  | 'working'
  | 'failed'
  | 'done'
  | 'unknown';

export interface HCFleetProgress {
  done: number;
  total: number;
}

export interface HCFleetAvatarLook {
  style: string;
  accent: string;
  scheme: string;
}

export interface HCFleetItem {
  id: string;
  kind: HCFleetItemKind;
  title: string;
  place?: string;
  detail?: string;
  workflowPhase?: string;
  since?: number;
  deepLink: string;
  isBackground?: boolean;
  progress?: HCFleetProgress;
}

export interface HCFleetState {
  v: number;
  rev: number;
  eventTs: number;
  needsYou: number;
  working: number;
  failed: number;
  done: number;
  redacted: boolean;
  items: HCFleetItem[];
  avatarLook?: HCFleetAvatarLook;
}

export interface HCFleetActivityAttributes {
  accountHash: string;
  bindingTag: string;
  fleetInstanceId: string;
  privacyEpoch: number;
  startAttemptId: string;
}

export interface RuntimeFleetActivitySource {
  listRunningSessionsForUser: (userId: string) => Array<{
    id: string;
    workspaceJid: string;
    workspaceName: string;
    sessionId: string;
    title: string;
    detail?: string;
    workflowPhase?: string;
    sinceSec?: number;
    isBackground?: boolean;
    progress?: HCFleetProgress;
  }>;
}

let runtimeActivitySource: RuntimeFleetActivitySource | null = null;

export function setRuntimeFleetActivitySource(
  source: RuntimeFleetActivitySource | null,
): void {
  runtimeActivitySource = source;
}

// Apple encodes dictionaries recursively with sorted keys and unescaped slashes.
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
}
export const utf8ByteLength = (value: string) => Buffer.byteLength(value);

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
export function truncateGraphemeAndBytes(
  input: string,
  count: number,
  bytes: number,
) {
  const clean = input.replace(/[\r\n\t]+/g, ' ').trim();
  let prefix = '',
    used = 0;
  for (const { segment, index } of segmenter.segment(clean)) {
    used++;
    if (
      used > count ||
      utf8ByteLength(clean.slice(0, index + segment.length)) > bytes
    )
      return prefix ? prefix + '…' : '';
    if (
      used < count &&
      utf8ByteLength(clean.slice(0, index + segment.length)) + 3 <= bytes
    )
      prefix += segment;
  }
  return clean;
}

const ALLOWED_SYSTEM_TABS = new Set([
  'chat',
  'agents',
  'automations',
  'platform',
  'inbox',
  'settings',
]);

export function sanitizeDeepLink(raw = '') {
  const fallback = 'happyclaw://pending',
    link = raw.trim();
  if (!link || utf8ByteLength(link) > 256) return fallback;
  try {
    const url = new URL(link);
    if (url.protocol !== 'happyclaw:' || url.username || url.password)
      return fallback;
    const query = new Map<string, string>();
    for (const pair of url.search.slice(1).split('&')) {
      const [name, ...value] = pair.split('=');
      const key = decodeURIComponent(name);
      if (query.has(key)) return fallback;
      query.set(key, decodeURIComponent(value.join('=')));
    }
    const get = (key: string) => query.get(key) ?? '';
    const ws = get('workspace'),
      sid = get('id') || get('session');
    switch (url.hostname.toLowerCase()) {
      case 'pending':
        return !url.pathname || url.pathname === '/' ? link : fallback;
      case 'work-item':
      case 'workitem':
        return get('id').trim() ? link : fallback;
      case 'chat':
        return (!ws && !sid) || (ws && sid) ? link : fallback;
      case 'session':
        return ws && sid ? link : fallback;
      case 'files':
        return get('path').includes('..') ? fallback : link;
      case 'tab':
        return ALLOWED_SYSTEM_TABS.has(
          (url.pathname.replace(/^\/+|\/+$/g, '') || get('name')).toLowerCase(),
        )
          ? link
          : fallback;
      case 'new':
        return ws ? link : fallback;
      case 'ask':
        return link;
      default:
        return fallback;
    }
  } catch {
    return fallback;
  }
}

const order: HCFleetItemKind[] = [
  'approval',
  'question',
  'blocked',
  'failed',
  'working',
  'done',
  'unknown',
];
const clamp = (n: number, max: number) =>
  Number.isFinite(n) ? Math.max(0, Math.min(max, Math.trunc(n))) : 0;
const clampCount = (n: number) => clamp(n, 9999);
const clampRev = (n: number) => clamp(n, Number.MAX_SAFE_INTEGER);
const clampEventTs = (n: number) => clamp(n, 4102444800);

function normalizeProgress(
  progress: HCFleetProgress | undefined,
): HCFleetProgress | undefined {
  if (!progress) return undefined;
  const total = Math.trunc(progress.total);
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const done = Math.max(0, Math.min(total, Math.trunc(progress.done)));
  return { done, total };
}

function sanitizeItem(item: HCFleetItem): HCFleetItem {
  const short = (s: string | undefined, n: number, b: number) =>
    s ? truncateGraphemeAndBytes(s, n, b) || undefined : undefined;
  return {
    id: short(item.id, 64, 96) ?? 'item',
    kind: item.kind,
    title: short(item.title, 48, 96) ?? 'Task',
    deepLink: sanitizeDeepLink(item.deepLink),
    place: short(item.place, 36, 64),
    detail: short(item.detail, 64, 128),
    workflowPhase: short(item.workflowPhase, 24, 48),
    isBackground: item.isBackground,
    progress: normalizeProgress(item.progress),
    since:
      item.since !== undefined && item.since >= 0
        ? clampEventTs(item.since)
        : undefined,
  };
}

export function selectTopFleetItems(
  rawItems: HCFleetItem[],
  maxItems = FLEET_MAX_ITEMS,
): HCFleetItem[] {
  const byId = new Map<string, HCFleetItem>();
  const compare = (a: HCFleetItem, b: HCFleetItem) =>
    order.indexOf(a.kind) - order.indexOf(b.kind) ||
    (a.since ?? Infinity) - (b.since ?? Infinity) ||
    a.id.localeCompare(b.id);
  for (const raw of rawItems) {
    const clean = sanitizeItem(raw);
    const prev = byId.get(clean.id);
    if (!prev || compare(clean, prev) < 0) {
      byId.set(clean.id, clean);
    }
  }
  return [...byId.values()].sort(compare).slice(0, maxItems);
}

export function mapWorkStageToFleetKind(
  stage: WorkStage,
  item: Pick<WorkItem, 'outcome' | 'endedAt'>,
  nowMs = Date.now(),
): HCFleetItemKind | null {
  if (stage === 'idle') return null;
  if (stage === 'answer') return 'question';
  if (stage !== 'ended') return stage;
  const age = nowMs - Date.parse(item.endedAt ?? '');
  if (
    !Number.isFinite(age) ||
    age > FLEET_RECENT_ENDED_WINDOW_MS ||
    age < -60_000
  )
    return null;
  return item.outcome === 'completed'
    ? 'done'
    : item.outcome === 'failed'
      ? 'failed'
      : null;
}

export interface AggregatedUserFleet {
  needsYou: number;
  working: number;
  failed: number;
  done: number;
  hasActiveWork: boolean;
  actionableCount: number;
  items: HCFleetItem[];
}

export function aggregateFleetForUser(
  userId: string,
  options?: {
    nowMs?: number;
    pendingQuestions?: ReturnType<typeof listPendingQuestionsForUser>;
    runtimeSessions?: ReturnType<
      RuntimeFleetActivitySource['listRunningSessionsForUser']
    >;
  },
): AggregatedUserFleet {
  const nowMs = options?.nowMs ?? Date.now();
  const rawItems: HCFleetItem[] = [];
  let needsYou = 0;
  let working = 0;
  let failed = 0;
  let done = 0;

  const user = getUserById(userId);
  const groups =
    user?.status === 'active' && user.role !== 'guest'
      ? getGroupsByOwner(userId).filter((g) => canReadWorkItems(user, g))
      : [];
  const groupNames = new Map<string, string>(
    groups.map((g) => [g.jid, g.name || g.folder]),
  );

  const recentEndedSinceIso = new Date(
    nowMs - FLEET_RECENT_ENDED_WINDOW_MS,
  ).toISOString();
  for (const group of groups) {
    const openItems = listAllOpenWorkItems(group.jid);
    const endedItems = listRecentTerminalWorkItems(
      group.jid,
      recentEndedSinceIso,
    );
    for (const item of [...openItems, ...endedItems]) {
      const stage = deriveWorkStage(item);
      const kind = mapWorkStageToFleetKind(stage, item, nowMs);
      if (!kind) continue;

      if (kind === 'working') working++;
      else if (kind === 'failed') failed++;
      else if (kind === 'done') done++;
      else needsYou++;
      const sinceMs = Date.parse(item.updatedAt || item.createdAt);
      rawItems.push({
        id: `wi:${item.id}`,
        kind,
        title: item.title,
        place: groupNames.get(item.workspaceJid) ?? item.workspaceFolder,
        detail: item.attention ?? item.lastSummary ?? undefined,
        since: Number.isFinite(sinceMs)
          ? Math.floor(sinceMs / 1000)
          : undefined,
        deepLink: `happyclaw://work-item?id=${encodeURIComponent(item.id)}`,
        ...(kind === 'working' ? { isBackground: true } : {}),
      });
    }
  }

  const questions =
    options?.pendingQuestions ?? listPendingQuestionsForUser(userId);
  for (const q of questions) {
    if (!groupNames.has(q.workspaceJid)) continue;
    needsYou += 1;
    const askedMs = Date.parse(q.askedAt);
    const firstQ = q.questions[0]?.question || '等待你的回答';
    rawItems.push({
      id: `q:${q.workspaceJid}:${q.sessionId}`,
      kind: 'question',
      title: firstQ,
      place: groupNames.get(q.workspaceJid) ?? q.workspaceJid,
      since: Number.isFinite(askedMs) ? Math.floor(askedMs / 1000) : undefined,
      deepLink: `happyclaw://session?workspace=${encodeURIComponent(q.workspaceJid)}&id=${encodeURIComponent(q.sessionId)}`,
    });
  }

  const runtimeSessions =
    options?.runtimeSessions ??
    runtimeActivitySource?.listRunningSessionsForUser(userId) ??
    [];
  for (const rs of runtimeSessions) {
    if (!groupNames.has(rs.workspaceJid)) continue;
    working += 1;
    rawItems.push({
      id: rs.id,
      kind: 'working',
      title: rs.title,
      place: rs.workspaceName,
      detail: rs.detail,
      workflowPhase: rs.workflowPhase,
      since: rs.sinceSec,
      deepLink: `happyclaw://session?workspace=${encodeURIComponent(rs.workspaceJid)}&id=${encodeURIComponent(rs.sessionId)}`,
      isBackground: rs.isBackground ?? false,
      progress: rs.progress,
    });
  }

  return {
    needsYou: clampCount(needsYou),
    working: clampCount(working),
    failed: clampCount(failed),
    done: clampCount(done),
    hasActiveWork: needsYou > 0 || working > 0,
    actionableCount: clampCount(needsYou + failed),
    items: selectTopFleetItems(rawItems, FLEET_MAX_ITEMS),
  };
}

export function buildRedactedFleetState(
  input: Pick<
    HCFleetState,
    'rev' | 'eventTs' | 'needsYou' | 'working' | 'failed' | 'done'
  >,
): HCFleetState {
  return {
    v: 2,
    rev: clampRev(input.rev),
    eventTs: clampEventTs(input.eventTs),
    redacted: true,
    items: [],
    needsYou: clampCount(input.needsYou),
    working: clampCount(input.working),
    failed: clampCount(input.failed),
    done: clampCount(input.done),
  };
}

export function fitFleetStateToBudget(
  state: HCFleetState,
  maxBytes = FLEET_CONTENT_STATE_MAX_BYTES,
): HCFleetState {
  const cloned = {
    ...buildRedactedFleetState(state),
    redacted: state.redacted,
    items: state.items.slice(0, FLEET_MAX_ITEMS).map(sanitizeItem),
    avatarLook: state.avatarLook,
  };
  const over = () => utf8ByteLength(JSON.stringify(cloned)) > maxBytes;
  // Each stage trims the lowest-priority item first, preserving the leading action.
  function trim(fn: (item: HCFleetItem, i: number) => void) {
    for (let i = cloned.items.length - 1; i >= 0 && over(); i--)
      fn(cloned.items[i], i);
  }
  trim((item) => delete item.detail);
  trim((item) => {
    delete item.workflowPhase;
    if (over()) delete item.place;
  });
  for (const cap of [48, 24, 12])
    trim((item) => {
      item.title = truncateGraphemeAndBytes(item.title, cap, cap) || 'Task';
    });
  trim((item) => {
    item.deepLink = 'happyclaw://pending';
  });
  trim((item, i) => {
    item.id = 'i:' + i;
    delete item.progress;
    delete item.since;
    delete item.isBackground;
  });
  while (cloned.items.length && over()) cloned.items.pop();
  if (over()) cloned.avatarLook = undefined;
  return cloned;
}

export function computeRelevanceScore(
  state: Pick<HCFleetState, 'needsYou' | 'failed' | 'working' | 'done'>,
  event: 'start' | 'update' | 'end',
): number {
  if (event === 'end') return 0;
  if (state.needsYou > 0) return 100;
  if (state.failed > 0) return 85;
  if (state.working > 0) return 75;
  if (state.done > 0) return 40;
  return 0;
}

function buildLiveActivityAlert({
  needsYou,
  working,
  failed,
  redacted,
}: HCFleetState) {
  let body = '任务状态更新';
  if (needsYou)
    body = redacted ? '有任务需要查看' : `${needsYou} 项任务需要你处理`;
  else if (!redacted && working) body = `${working} 项任务正在执行`;
  else if (!redacted && failed) body = `${failed} 项任务执行失败`;
  return { title: 'HappyClaw', body };
}

export function validateLiveActivityAttributes(
  attributes: HCFleetActivityAttributes,
): { ok: true; json: string; bytes: number } | { ok: false; reason: string } {
  if (
    !Number.isInteger(attributes.privacyEpoch) ||
    attributes.privacyEpoch < 1 ||
    attributes.privacyEpoch > 999_999_999
  ) {
    return { ok: false, reason: 'privacy_epoch_out_of_range' };
  }
  const {
    accountHash,
    bindingTag,
    fleetInstanceId,
    privacyEpoch,
    startAttemptId,
  } = attributes;
  if (
    ![accountHash, bindingTag, fleetInstanceId].every((v) =>
      /^[0-9a-f]{16}$/.test(v),
    ) ||
    !/^[0-9a-f]{12}$/.test(startAttemptId)
  )
    return { ok: false, reason: 'invalid_attributes' };
  const json = canonicalJsonStringify({
    accountHash,
    bindingTag,
    fleetInstanceId,
    privacyEpoch,
    startAttemptId,
  });
  return { ok: true, json, bytes: utf8ByteLength(json) };
}

interface PayloadInput {
  state: HCFleetState;
  timestampSec?: number;
  staleDateSec?: number;
  dismissalDateSec?: number;
  alert?: { title: string; body: string };
  attributes?: HCFleetActivityAttributes;
}
function payload(event: 'start' | 'update' | 'end', input: PayloadInput) {
  const { state } = input;
  const timestamp = clampEventTs(input.timestampSec ?? state.eventTs);
  const aps: Record<string, unknown> = {
    event,
    timestamp,
    'relevance-score': computeRelevanceScore(state, event),
  };
  if (event === 'start') {
    const check = validateLiveActivityAttributes(input.attributes!);
    if (!check.ok) return check;
    Object.assign(aps, {
      attributes: JSON.parse(check.json),
      'attributes-type': FLEET_ACTIVITY_ATTRIBUTES_TYPE,
      'input-push-token': 1,
      alert: input.alert ?? buildLiveActivityAlert(state),
    });
  }
  if (event === 'end') {
    aps['dismissal-date'] = clampEventTs(
      input.dismissalDateSec ??
        timestamp +
          (state.done || state.failed ? FLEET_DISMISSAL_DELAY_SEC : 0),
    );
  } else
    aps['stale-date'] = clampEventTs(
      input.staleDateSec ?? timestamp + FLEET_STALE_INTERVAL_SEC,
    );
  for (const budget of [
    FLEET_CONTENT_STATE_MAX_BYTES,
    FLEET_ENVELOPE_FALLBACK_STATE_BYTES,
    0,
  ]) {
    const contentState =
      event === 'end'
        ? {
            ...buildRedactedFleetState(state),
            needsYou: 0,
            working: 0,
            eventTs: timestamp,
            redacted: state.redacted,
          }
        : fitFleetStateToBudget(state, budget);
    const json = canonicalJsonStringify({
      aps: { ...aps, 'content-state': contentState },
    });
    const bytes = utf8ByteLength(json);
    if (bytes <= FLEET_ENVELOPE_MAX_BYTES)
      return { ok: true as const, json, bytes, contentState };
    if (input.alert && event === 'start')
      aps.alert = {
        title:
          truncateGraphemeAndBytes(input.alert.title, 32, 64) || 'HappyClaw',
        body:
          truncateGraphemeAndBytes(input.alert.body, 70, 140) || '任务状态更新',
      };
  }
  return { ok: false as const, reason: 'envelope_exceeds_3900B' };
}
export const buildLiveActivityStartPayload = (
  input: PayloadInput & { attributes: HCFleetActivityAttributes },
) => payload('start', input);
export const buildLiveActivityUpdatePayload = (input: PayloadInput) =>
  payload('update', input);
export const buildLiveActivityEndPayload = (input: PayloadInput) =>
  payload('end', input);
