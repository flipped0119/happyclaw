/**
 * Fleet Live Activity aggregator, canonical sorted-key serializer, 5-stage
 * UTF-8 budget trimmer, and APNs Live Activity payload builder (RFC-0002 §2.5).
 */
import { getGroupsByOwner, getUserById } from './db.js';
import {
  computeAccountHash,
  computeBindingTag,
  MAX_PRIVACY_EPOCH,
} from './apns-live-activity-store.js';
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
import type { AuthUser } from './types.js';

export { computeAccountHash, computeBindingTag };

export const FLEET_SCHEMA_VERSION = 2;
export const FLEET_CONTENT_STATE_MAX_BYTES = 3072;
export const FLEET_ENVELOPE_MAX_BYTES = 3900;
export const FLEET_ENVELOPE_FALLBACK_STATE_BYTES = 2400;
export const FLEET_ATTRIBUTES_MAX_BYTES = 160;
export const FLEET_MAX_ITEMS = 4;
export const FLEET_RECENT_ENDED_WINDOW_MS = 3 * 60 * 1000; // 3 minutes
export const FLEET_STALE_INTERVAL_SEC = 300;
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

// ─── Canonical Recursive Sorted-Key JSON ────────────────────────────────

/**
 * Deterministic recursive sorted-key JSON serializer matching Apple's
 * `[.withoutEscapingSlashes, .sortedKeys]` encoding. Omits `undefined` fields.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(record[k])}`)
    .join(',')}}`;
}

export function utf8ByteLength(str: string): number {
  return Buffer.byteLength(str, 'utf8');
}

// ─── Grapheme-Safe Truncation & Whitelist Sanitization ──────────────────

const graphemeSegmenter =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter('en', { granularity: 'grapheme' })
    : null;

function splitGraphemes(input: string): string[] {
  if (!graphemeSegmenter) return Array.from(input);
  const out: string[] = [];
  for (const part of graphemeSegmenter.segment(input)) {
    out.push(part.segment);
  }
  return out;
}

export function truncateGraphemeAndBytes(
  input: string,
  maxGraphemes: number,
  maxBytes: number,
): string {
  const clean = input.replace(/[\r\n\t]+/g, ' ').trim();
  if (!clean) return '';
  const graphemes = splitGraphemes(clean);
  if (graphemes.length <= maxGraphemes && utf8ByteLength(clean) <= maxBytes) {
    return clean;
  }
  const ellipsis = '…';
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if (maxBytes <= ellipsisBytes || maxGraphemes <= 1) {
    return '';
  }
  let out = '';
  let count = 0;
  let bytes = 0;
  for (const g of graphemes) {
    const gb = utf8ByteLength(g);
    if (count + 1 >= maxGraphemes || bytes + gb + ellipsisBytes > maxBytes) {
      break;
    }
    out += g;
    count += 1;
    bytes += gb;
  }
  return out ? `${out}${ellipsis}` : '';
}

const ALLOWED_SYSTEM_TABS = new Set([
  'chat',
  'agents',
  'automations',
  'platform',
  'inbox',
  'settings',
]);

/**
 * Validate `deepLink` against Apple's exact `HCSystemRoute.parse` grammar
 * (unique query parameter names, valid host, required parameters, <= 256 UTF-8 B).
 */
export function sanitizeDeepLink(raw: string | undefined): string {
  if (!raw) return 'happyclaw://pending';
  const trimmed = raw.trim();
  if (trimmed.length === 0 || utf8ByteLength(trimmed) > 256) {
    return 'happyclaw://pending';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return 'happyclaw://pending';
  }
  if (
    parsed.protocol.toLowerCase() !== 'happyclaw:' ||
    parsed.username ||
    parsed.password
  ) {
    return 'happyclaw://pending';
  }

  // Parse query items using RFC 3986 percent-decoding (matching Foundation
  // URLComponents, which does NOT convert `+` into space like URLSearchParams!).
  const queryMap = new Map<string, string>();
  if (parsed.search.length > 1) {
    const rawQuery = parsed.search.slice(1);
    for (const pair of rawQuery.split('&')) {
      const eqIdx = pair.indexOf('=');
      const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
      const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
      let key: string;
      let value: string;
      try {
        key = decodeURIComponent(rawKey);
        value = decodeURIComponent(rawVal);
      } catch {
        return 'happyclaw://pending';
      }
      if (queryMap.has(key)) return 'happyclaw://pending';
      queryMap.set(key, value);
    }
  }

  const host = parsed.hostname.toLowerCase();
  const rawVal = (name: string) => queryMap.get(name) ?? '';

  switch (host) {
    case 'pending':
      return parsed.pathname === '' || parsed.pathname === '/'
        ? trimmed
        : 'happyclaw://pending';
    case 'work-item':
    case 'workitem': {
      const id = rawVal('id').trim();
      return id.length > 0 && id.length <= 256
        ? trimmed
        : 'happyclaw://pending';
    }
    case 'session':
    case 'chat': {
      const ws = rawVal('workspace');
      const sid = rawVal('id') || rawVal('session');
      if (host === 'chat' && !ws && !sid) return trimmed;
      return ws.length > 0 && sid.length > 0 ? trimmed : 'happyclaw://pending';
    }
    case 'files': {
      const p = rawVal('path').trim();
      return !p.includes('..') && p.length <= 512
        ? trimmed
        : 'happyclaw://pending';
    }
    case 'tab': {
      // Match HCSystemRoute.parse: do NOT trim whitespace around `name`!
      const pathTab = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
      const rawTab = pathTab || rawVal('name').toLowerCase();
      return ALLOWED_SYSTEM_TABS.has(rawTab) ? trimmed : 'happyclaw://pending';
    }
    case 'new':
      return rawVal('workspace').length > 0 && rawVal('prompt').length <= 32_000
        ? trimmed
        : 'happyclaw://pending';
    case 'ask':
      return rawVal('prompt').length <= 32_000
        ? trimmed
        : 'happyclaw://pending';
    default:
      return 'happyclaw://pending';
  }
}

const KIND_SORT_RANK: Record<HCFleetItemKind, number> = {
  approval: 0,
  question: 1,
  blocked: 2,
  failed: 3,
  working: 4,
  done: 5,
  unknown: 6,
};

function clampCount(n: number): number {
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(9999, Math.trunc(n));
}

function clampEventTs(ts: number): number {
  if (!Number.isFinite(ts) || ts < 0) return 0;
  return Math.min(4_102_444_800, Math.trunc(ts));
}

function clampRev(rev: number): number {
  if (!Number.isFinite(rev) || rev < 0) return 0;
  return Math.min(9_007_199_254_740_991, Math.trunc(rev));
}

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
  const title = truncateGraphemeAndBytes(item.title, 48, 96) || 'Task';
  const place = item.place
    ? truncateGraphemeAndBytes(item.place, 36, 64)
    : undefined;
  const detail = item.detail
    ? truncateGraphemeAndBytes(item.detail, 64, 128)
    : undefined;
  const workflowPhase = item.workflowPhase
    ? truncateGraphemeAndBytes(item.workflowPhase, 24, 48)
    : undefined;
  const progress = normalizeProgress(item.progress);

  const out: HCFleetItem = {
    deepLink: sanitizeDeepLink(item.deepLink),
    id: truncateGraphemeAndBytes(item.id, 64, 96) || 'item',
    kind: item.kind,
    title,
  };
  if (detail) out.detail = detail;
  if (item.isBackground !== undefined)
    out.isBackground = Boolean(item.isBackground);
  if (place) out.place = place;
  if (progress) out.progress = progress;
  if (
    typeof item.since === 'number' &&
    Number.isFinite(item.since) &&
    item.since >= 0
  ) {
    out.since = clampEventTs(item.since);
  }
  if (workflowPhase) out.workflowPhase = workflowPhase;
  return out;
}

/**
 * Deterministic deduplication & priority sort:
 * lowest `sortRank` → earliest `since` → lexicographic `id`.
 */
export function selectTopFleetItems(
  rawItems: HCFleetItem[],
  maxItems = FLEET_MAX_ITEMS,
): HCFleetItem[] {
  const byId = new Map<string, HCFleetItem>();
  const compare = (a: HCFleetItem, b: HCFleetItem): number => {
    const ra = KIND_SORT_RANK[a.kind] ?? 6;
    const rb = KIND_SORT_RANK[b.kind] ?? 6;
    if (ra !== rb) return ra - rb;
    const sa = a.since ?? Number.MAX_SAFE_INTEGER;
    const sb = b.since ?? Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return a.id.localeCompare(b.id);
  };

  for (const raw of rawItems) {
    const clean = sanitizeItem(raw);
    const prev = byId.get(clean.id);
    if (!prev || compare(clean, prev) < 0) {
      byId.set(clean.id, clean);
    }
  }
  return [...byId.values()].sort(compare).slice(0, maxItems);
}

// ─── WorkStage 7-State Mapping (RFC-0002 §2.2) ──────────────────────────

export function mapWorkStageToFleetKind(
  stage: WorkStage,
  item: Pick<WorkItem, 'outcome' | 'endedAt'>,
  nowMs = Date.now(),
): HCFleetItemKind | null {
  switch (stage) {
    case 'approval':
      return 'approval';
    case 'answer':
      return 'question';
    case 'blocked':
      // Strictly 'blocked' (needsYou), NEVER 'approval'!
      return 'blocked';
    case 'failed':
      return 'failed';
    case 'working':
      return 'working';
    case 'idle':
      return null;
    case 'ended': {
      const endedMs = item.endedAt ? Date.parse(item.endedAt) : NaN;
      if (
        !Number.isFinite(endedMs) ||
        nowMs - endedMs > FLEET_RECENT_ENDED_WINDOW_MS ||
        nowMs - endedMs < -60_000
      ) {
        return null;
      }
      if (item.outcome === 'completed') return 'done';
      if (item.outcome === 'failed') return 'failed';
      return null;
    }
  }
}

// ─── User Fleet Aggregation ─────────────────────────────────────────────

export interface AggregatedUserFleet {
  needsYou: number;
  working: number;
  failed: number;
  done: number;
  /** True when any open/active work exists (`needsYou + working > 0`). */
  hasActiveWork: boolean;
  /** Number of actionable items for badge counts (`needsYou + failed`). */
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

  const userRow = getUserById(userId);
  const authUser: AuthUser | null =
    userRow && userRow.status === 'active' && userRow.role !== 'guest'
      ? {
          id: userRow.id,
          username: userRow.username,
          display_name: userRow.display_name,
          role: userRow.role,
          status: userRow.status,
          must_change_password: userRow.must_change_password,
          permissions: userRow.permissions,
        }
      : null;

  // Enforce the exact same live workspace authorization (ownership + Host admin check)
  // as work-item and inbox REST routes!
  const groups = authUser
    ? getGroupsByOwner(userId).filter(
        (g) =>
          g.jid.startsWith('web:') &&
          canReadWorkItems(authUser, { ...g, jid: g.jid }),
      )
    : [];
  const allowedWorkspaceJids = new Set(groups.map((g) => g.jid));
  const groupNames = new Map<string, string>(
    groups.map((g) => [g.jid, g.name || g.folder]),
  );

  // 1) Work items via real deriveWorkStage (7-state mapping).
  // Load ALL open items unpaginated so neither completed history nor >500 idle
  // items can ever displace an older pending approval or active worker!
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

      if (kind === 'approval' || kind === 'question' || kind === 'blocked') {
        needsYou += 1;
      } else if (kind === 'working') {
        working += 1;
      } else if (kind === 'failed') {
        failed += 1;
      } else if (kind === 'done') {
        done += 1;
      }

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

  // 2) Pending AskUserQuestion via shared listPendingQuestionsForUser.
  const questions =
    options?.pendingQuestions ?? listPendingQuestionsForUser(userId);
  for (const q of questions) {
    if (authUser && !allowedWorkspaceJids.has(q.workspaceJid)) continue;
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

  // 3) Live runtime sessions / background workflows (filtered by authorized workspaces).
  const runtimeSessions =
    options?.runtimeSessions ??
    runtimeActivitySource?.listRunningSessionsForUser(userId) ??
    [];
  for (const rs of runtimeSessions) {
    if (authUser && !allowedWorkspaceJids.has(rs.workspaceJid)) continue;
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

// ─── Redacted Whitelist Projection ──────────────────────────────────────

function genericTitleForKind(kind: HCFleetItemKind): string {
  switch (kind) {
    case 'approval':
      return '待确认审批';
    case 'question':
      return '等待你的回复';
    case 'blocked':
      return '任务需要协助';
    case 'failed':
      return '任务执行失败';
    case 'working':
      return '任务正在执行';
    case 'done':
      return '任务已完成';
    default:
      return '任务状态更新';
  }
}

export function buildRedactedFleetState(input: {
  rev: number;
  eventTs: number;
  needsYou: number;
  working: number;
  failed: number;
  done: number;
  sourceItems?: HCFleetItem[];
  includeAnonymousItems?: boolean;
}): HCFleetState {
  const items: HCFleetItem[] = [];
  if (
    input.includeAnonymousItems &&
    input.sourceItems &&
    input.sourceItems.length > 0
  ) {
    for (const [idx, src] of input.sourceItems.slice(0, 2).entries()) {
      items.push({
        deepLink: 'happyclaw://pending',
        id: `r:${idx}`,
        kind: src.kind,
        title: genericTitleForKind(src.kind),
      });
    }
  }
  return {
    done: clampCount(input.done),
    eventTs: clampEventTs(input.eventTs),
    failed: clampCount(input.failed),
    items,
    needsYou: clampCount(input.needsYou),
    redacted: true,
    rev: clampRev(input.rev),
    v: FLEET_SCHEMA_VERSION,
    working: clampCount(input.working),
  };
}

// ─── 5-Stage UTF-8 Content-State Budget Trimmer ─────────────────────────

/**
 * 5-stage deterministic trimmer keeping `canonicalJsonStringify(state)` <= `maxBytes`
 * (default 3072 B):
 * 1) drop `detail`
 * 2) drop `place` / `workflowPhase`
 * 3) shrink `title` (48 -> 24 -> 12 B) + fold `deepLink` to `happyclaw://pending`
 * 4) shorten `id`
 * 5) pop trailing items until under budget
 */
export function fitFleetStateToBudget(
  state: HCFleetState,
  maxBytes = FLEET_CONTENT_STATE_MAX_BYTES,
): HCFleetState {
  const cloned: HCFleetState = {
    done: clampCount(state.done),
    eventTs: clampEventTs(state.eventTs),
    failed: clampCount(state.failed),
    items: state.items
      .slice(0, FLEET_MAX_ITEMS)
      .map((item) => sanitizeItem(item)),
    needsYou: clampCount(state.needsYou),
    redacted: Boolean(state.redacted),
    rev: clampRev(state.rev),
    v: FLEET_SCHEMA_VERSION,
    working: clampCount(state.working),
    ...(state.avatarLook ? { avatarLook: { ...state.avatarLook } } : {}),
  };

  const size = () => utf8ByteLength(canonicalJsonStringify(cloned));
  if (size() <= maxBytes) return cloned;

  // Stage 1: drop detail (tail to head).
  for (let i = cloned.items.length - 1; i >= 0 && size() > maxBytes; i--) {
    delete cloned.items[i]!.detail;
  }
  if (size() <= maxBytes) return cloned;

  // Stage 2: drop place & workflowPhase.
  for (let i = cloned.items.length - 1; i >= 0 && size() > maxBytes; i--) {
    delete cloned.items[i]!.workflowPhase;
    if (size() <= maxBytes) break;
    delete cloned.items[i]!.place;
  }
  if (size() <= maxBytes) return cloned;

  // Stage 3: shrink title (48B -> 24B -> 12B) + fold deepLink.
  for (const byteCap of [48, 24, 12]) {
    for (let i = cloned.items.length - 1; i >= 0 && size() > maxBytes; i--) {
      cloned.items[i]!.title =
        truncateGraphemeAndBytes(cloned.items[i]!.title, byteCap, byteCap) ||
        'Task';
    }
    if (size() <= maxBytes) return cloned;
  }
  for (let i = cloned.items.length - 1; i >= 0 && size() > maxBytes; i--) {
    cloned.items[i]!.deepLink = 'happyclaw://pending';
  }
  if (size() <= maxBytes) return cloned;

  // Stage 4: shorten item id & drop optional progress/since/isBackground.
  for (let i = cloned.items.length - 1; i >= 0 && size() > maxBytes; i--) {
    cloned.items[i]!.id = `i:${i}`;
    delete cloned.items[i]!.progress;
    delete cloned.items[i]!.since;
    delete cloned.items[i]!.isBackground;
  }
  if (size() <= maxBytes) return cloned;

  // Stage 5: pop trailing items.
  while (cloned.items.length > 0 && size() > maxBytes) {
    cloned.items.pop();
  }
  if (size() > maxBytes && cloned.avatarLook) {
    delete cloned.avatarLook;
  }
  return cloned;
}

// ─── Relevance Score & APNs Live Activity Payload Builders ──────────────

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

export function buildLiveActivityAlert(
  state: Pick<
    HCFleetState,
    'needsYou' | 'failed' | 'working' | 'done' | 'redacted'
  >,
): { title: string; body: string } {
  if (state.redacted) {
    if (state.needsYou > 0) {
      return { body: '有任务需要查看', title: 'HappyClaw' };
    }
    return { body: '任务状态更新', title: 'HappyClaw' };
  }
  if (state.needsYou > 0) {
    return { body: `${state.needsYou} 项任务需要你处理`, title: 'HappyClaw' };
  }
  if (state.working > 0) {
    return { body: `${state.working} 项任务正在执行`, title: 'HappyClaw' };
  }
  if (state.failed > 0) {
    return { body: `${state.failed} 项任务执行失败`, title: 'HappyClaw' };
  }
  return { body: '任务状态更新', title: 'HappyClaw' };
}

export function validateLiveActivityAttributes(
  attributes: HCFleetActivityAttributes,
): { ok: true; json: string; bytes: number } | { ok: false; reason: string } {
  if (
    !Number.isInteger(attributes.privacyEpoch) ||
    attributes.privacyEpoch < 1 ||
    attributes.privacyEpoch > MAX_PRIVACY_EPOCH
  ) {
    return { ok: false, reason: 'privacy_epoch_out_of_range' };
  }
  const canonicalAttrs: HCFleetActivityAttributes = {
    accountHash: attributes.accountHash,
    bindingTag: attributes.bindingTag,
    fleetInstanceId: attributes.fleetInstanceId,
    privacyEpoch: attributes.privacyEpoch,
    startAttemptId: attributes.startAttemptId,
  };
  const json = canonicalJsonStringify(canonicalAttrs);
  const bytes = utf8ByteLength(json);
  if (bytes > FLEET_ATTRIBUTES_MAX_BYTES) {
    return { ok: false, reason: `attributes_exceed_160B(${bytes})` };
  }
  return { ok: true, json, bytes };
}

export interface BuiltLiveActivityPayload {
  ok: true;
  json: string;
  bytes: number;
  contentState: HCFleetState;
}

export interface RejectedLiveActivityPayload {
  ok: false;
  reason: string;
}

/**
 * Build a canonical sorted-key APNs `liveactivity` `start` payload with 3-tier
 * envelope budget enforcement (<= 3900 B).
 */
export function buildLiveActivityStartPayload(input: {
  attributes: HCFleetActivityAttributes;
  state: HCFleetState;
  timestampSec?: number;
  staleDateSec?: number;
  alert?: { title: string; body: string };
}): BuiltLiveActivityPayload | RejectedLiveActivityPayload {
  const attrCheck = validateLiveActivityAttributes(input.attributes);
  if (!attrCheck.ok) return attrCheck;

  const timestamp = clampEventTs(input.timestampSec ?? input.state.eventTs);
  const staleDate = clampEventTs(
    input.staleDateSec ?? timestamp + FLEET_STALE_INTERVAL_SEC,
  );
  const relevanceScore = computeRelevanceScore(input.state, 'start');
  let alert = input.alert
    ? { body: input.alert.body, title: input.alert.title }
    : buildLiveActivityAlert(input.state);

  const makeEnvelope = (
    contentState: HCFleetState,
    a: { title: string; body: string },
  ) => ({
    aps: {
      alert: a,
      attributes: {
        accountHash: input.attributes.accountHash,
        bindingTag: input.attributes.bindingTag,
        fleetInstanceId: input.attributes.fleetInstanceId,
        privacyEpoch: input.attributes.privacyEpoch,
        startAttemptId: input.attributes.startAttemptId,
      },
      'attributes-type': FLEET_ACTIVITY_ATTRIBUTES_TYPE,
      'content-state': contentState,
      event: 'start' as const,
      'input-push-token': 1 as const,
      'relevance-score': relevanceScore,
      'stale-date': staleDate,
      timestamp,
    },
  });

  // Tier 1: content-state <= 3072 B.
  let contentState = fitFleetStateToBudget(
    input.state,
    FLEET_CONTENT_STATE_MAX_BYTES,
  );
  let json = canonicalJsonStringify(makeEnvelope(contentState, alert));
  let bytes = utf8ByteLength(json);
  if (bytes <= FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: true, json, bytes, contentState };
  }

  // Tier 2: trim alert.body <= 140 B, then re-budget content-state <= 2400 B.
  alert = {
    title: truncateGraphemeAndBytes(alert.title, 32, 64) || 'HappyClaw',
    body: truncateGraphemeAndBytes(alert.body, 70, 140) || '任务状态更新',
  };
  contentState = fitFleetStateToBudget(
    input.state,
    FLEET_ENVELOPE_FALLBACK_STATE_BYTES,
  );
  json = canonicalJsonStringify(makeEnvelope(contentState, alert));
  bytes = utf8ByteLength(json);
  if (bytes <= FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: true, json, bytes, contentState };
  }

  // Tier 3: minimal counts-only fallback.
  contentState = {
    done: clampCount(input.state.done),
    eventTs: clampEventTs(input.state.eventTs),
    failed: clampCount(input.state.failed),
    items: [],
    needsYou: clampCount(input.state.needsYou),
    redacted: Boolean(input.state.redacted),
    rev: clampRev(input.state.rev),
    v: FLEET_SCHEMA_VERSION,
    working: clampCount(input.state.working),
  };
  json = canonicalJsonStringify(makeEnvelope(contentState, alert));
  bytes = utf8ByteLength(json);
  if (bytes > FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: false, reason: `envelope_exceeds_3900B(${bytes})` };
  }
  return { ok: true, json, bytes, contentState };
}

export function buildLiveActivityUpdatePayload(input: {
  state: HCFleetState;
  timestampSec?: number;
  staleDateSec?: number;
}): BuiltLiveActivityPayload | RejectedLiveActivityPayload {
  const timestamp = clampEventTs(input.timestampSec ?? input.state.eventTs);
  const staleDate = clampEventTs(
    input.staleDateSec ?? timestamp + FLEET_STALE_INTERVAL_SEC,
  );
  const relevanceScore = computeRelevanceScore(input.state, 'update');

  const makeEnvelope = (contentState: HCFleetState) => ({
    aps: {
      'content-state': contentState,
      event: 'update' as const,
      'relevance-score': relevanceScore,
      'stale-date': staleDate,
      timestamp,
    },
  });

  let contentState = fitFleetStateToBudget(
    input.state,
    FLEET_CONTENT_STATE_MAX_BYTES,
  );
  let json = canonicalJsonStringify(makeEnvelope(contentState));
  let bytes = utf8ByteLength(json);
  if (bytes <= FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: true, json, bytes, contentState };
  }

  contentState = fitFleetStateToBudget(
    input.state,
    FLEET_ENVELOPE_FALLBACK_STATE_BYTES,
  );
  json = canonicalJsonStringify(makeEnvelope(contentState));
  bytes = utf8ByteLength(json);
  if (bytes <= FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: true, json, bytes, contentState };
  }

  contentState = {
    done: clampCount(input.state.done),
    eventTs: clampEventTs(input.state.eventTs),
    failed: clampCount(input.state.failed),
    items: [],
    needsYou: clampCount(input.state.needsYou),
    redacted: Boolean(input.state.redacted),
    rev: clampRev(input.state.rev),
    v: FLEET_SCHEMA_VERSION,
    working: clampCount(input.state.working),
  };
  json = canonicalJsonStringify(makeEnvelope(contentState));
  bytes = utf8ByteLength(json);
  if (bytes > FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: false, reason: `envelope_exceeds_3900B(${bytes})` };
  }
  return { ok: true, json, bytes, contentState };
}

export function buildLiveActivityEndPayload(input: {
  state: HCFleetState;
  timestampSec?: number;
  dismissalDateSec?: number;
}): BuiltLiveActivityPayload | RejectedLiveActivityPayload {
  const timestamp = clampEventTs(input.timestampSec ?? input.state.eventTs);
  const contentState: HCFleetState = {
    done: clampCount(input.state.done),
    eventTs: timestamp,
    failed: clampCount(input.state.failed),
    items: [],
    needsYou: 0,
    redacted: Boolean(input.state.redacted),
    rev: clampRev(input.state.rev),
    v: FLEET_SCHEMA_VERSION,
    working: 0,
  };

  const hasVisibleOutcome = contentState.done > 0 || contentState.failed > 0;
  // Explicit immediate dismissal timestamp when there are no done/failed outcomes
  // (RFC-0002 §2.5: done/failed -> +180s, otherwise immediate).
  const dismissalDate =
    input.dismissalDateSec !== undefined
      ? clampEventTs(input.dismissalDateSec)
      : hasVisibleOutcome
        ? clampEventTs(timestamp + FLEET_DISMISSAL_DELAY_SEC)
        : timestamp;

  const aps: Record<string, unknown> = {
    'content-state': contentState,
    'dismissal-date': dismissalDate,
    event: 'end',
    'relevance-score': 0,
    timestamp,
  };

  const json = canonicalJsonStringify({ aps });
  const bytes = utf8ByteLength(json);
  if (bytes > FLEET_ENVELOPE_MAX_BYTES) {
    return { ok: false, reason: `envelope_exceeds_3900B(${bytes})` };
  }
  return { ok: true, json, bytes, contentState };
}
