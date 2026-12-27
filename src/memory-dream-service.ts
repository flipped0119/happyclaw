/**
 * High-level Workspace Memory Auto Dream orchestration service:
 * authorization, owner-message filtering, transactional apply, batch undo,
 * and test seams.
 */
import crypto from 'node:crypto';

import {
  getAgentProfile,
  getGroupsByOwner,
  getRegisteredGroup,
  getUserHomeGroup,
  getWorkspaceAgentProfileBinding,
  getWorkspaceRecord,
} from './db.js';
import { canModifyGroup } from './group-acl.js';
import { logger } from './logger.js';
import {
  createWorkspaceMemoryItem,
  forgetWorkspaceMemoryItem,
  getWorkspaceMemoryStore,
  listWorkspaceMemoryItems,
  restoreWorkspaceMemoryItem,
  runWorkspaceMemoryTransaction,
  updateWorkspaceMemoryItem,
  WorkspaceMemoryStoreError,
  type WorkspaceMemoryItem,
  type WorkspaceMemoryStatus,
} from './memory-store.js';
import {
  WorkspaceMemoryServiceError,
  type WorkspaceMemoryActor,
} from './memory-service.js';
import {
  completeMemoryDreamRun,
  createMemoryDreamRun,
  getMemoryDreamRun,
  getMemoryDreamState,
  getWorkspaceSessionNames,
  listMemoryDreamRuns,
  listWorkspaceHumanMessagesSince,
  MEMORY_DREAM_LOCK_TTL_MS,
  MEMORY_DREAM_UNDO_WINDOW_MS,
  recordMemoryDreamOutcome,
  releaseMemoryDreamLock,
  tryAcquireMemoryDreamLock,
  updateMemoryDreamConfig,
  updateMemoryDreamRunUndoState,
  type MemoryDreamConfig,
  type MemoryDreamItemSnapshot,
  type MemoryDreamPlannedOperation,
  type MemoryDreamRunRecord,
  type MemoryDreamRunStats,
  type MemoryDreamState,
  type MemoryDreamTrigger,
  type MemoryDreamUndoRecord,
  type RecentWorkspaceMessageRow,
  type RecentWorkspaceSessionSummary,
} from './memory-dream-store.js';
import {
  checkDreamCircuitBreaker,
  computeDirectoryStats,
  DREAM_DIRECTORY_MAX_CHARS,
  DREAM_DIRECTORY_MAX_ENTRIES,
  evaluateMemoryDreamGates,
  runMemoryDreamModelPass,
  validateAndFilterDreamOperations,
  type DreamModelRunner,
  type DreamModelUsage,
  type MemoryDreamGateDecision,
} from './memory-dream-engine.js';
import { recordUsageEventConnection } from './runtime-state-store.js';
import {
  isWorkspaceOwnerInput,
  type WorkspaceOwnerIdentityLookup,
} from './workspace-owner-identity.js';
import { getWebDeps } from './web-context.js';
import type { RegisteredGroup } from './types.js';

const MAX_RECENT_MESSAGES_FETCH = 400;
const MAX_RAW_MESSAGES_SCAN = 2_500;
const RAW_MESSAGES_PAGE_SIZE = 500;

/** Source tag written to `usage_events` and `usage_records` for Auto Dream runs. */
export const MEMORY_DREAM_USAGE_SOURCE = 'memory_dream';

async function recordMemoryDreamUsage(input: {
  runId: string;
  userId: string;
  groupFolder: string;
  providerId?: string | null;
  usage: DreamModelUsage;
  createdAt: string;
}): Promise<void> {
  const eventId = `dream:${input.runId}`;
  try {
    const { recordUsageEvent } = await import('./usage-service.js');
    const recorded = recordUsageEvent({
      userId: input.userId,
      groupFolder: input.groupFolder,
      agentId: null,
      messageId: null,
      source: MEMORY_DREAM_USAGE_SOURCE,
      eventId,
      createdAt: input.createdAt,
      usage: {
        ...input.usage,
        eventId,
      },
    });
    if (recorded.inserted && input.providerId) {
      recordUsageEventConnection(eventId, input.providerId);
    }
  } catch (err) {
    logger.warn(
      {
        runId: input.runId,
        err: (err as Error).message?.slice(0, 200),
      },
      'Failed to record memory dream usage event',
    );
  }
}

let modelRunnerOverride: DreamModelRunner | null = null;
let workspaceBusyCheckerOverride:
  | ((workspaceJid: string, groupFolder: string) => boolean)
  | null = null;

/** Test seam: replace the SDK model pass with a deterministic stub. */
export function setMemoryDreamModelRunnerForTests(
  runner: DreamModelRunner | null,
): void {
  modelRunnerOverride = runner;
}

/** Test seam: override workspace busy detection. */
export function setMemoryDreamBusyCheckerForTests(
  checker: ((workspaceJid: string, groupFolder: string) => boolean) | null,
): void {
  workspaceBusyCheckerOverride = checker;
}

export class MemoryDreamServiceError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'invalid_request'
      | 'already_running'
      | 'undo_unavailable'
      | 'undo_expired'
      | 'undo_conflict'
      | 'model_unavailable',
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MemoryDreamServiceError';
  }
}

function authorizeDreamWorkspace(
  actor: WorkspaceMemoryActor,
  workspaceJid: string,
): { group: RegisteredGroup & { jid: string }; ownerUserId: string } {
  const workspace = getWorkspaceRecord(workspaceJid);
  const group = getRegisteredGroup(workspaceJid);
  if (!workspace || workspace.status !== 'active' || !group) {
    throw new MemoryDreamServiceError(
      'not_found',
      'Workspace memory not found',
    );
  }
  const groupWithJid = { ...group, jid: workspaceJid };
  if (!canModifyGroup(actor, groupWithJid)) {
    throw new MemoryDreamServiceError(
      'not_found',
      'Workspace memory not found',
    );
  }
  return {
    group: groupWithJid,
    ownerUserId: group.created_by || actor.id,
  };
}

function buildOwnerLookup(
  ownerUserId: string,
  workspaceFolder: string,
): WorkspaceOwnerIdentityLookup {
  return {
    ownerUserId,
    workspaceFolder,
    homeFolder: getUserHomeGroup(ownerUserId)?.folder,
    registration: (jid: string) => getRegisteredGroup(jid),
    ownerRegistrations: () => getGroupsByOwner(ownerUserId),
  };
}

function isWorkspaceBusy(workspaceJid: string, groupFolder: string): boolean {
  if (workspaceBusyCheckerOverride) {
    return workspaceBusyCheckerOverride(workspaceJid, groupFolder);
  }
  const deps = getWebDeps();
  if (!deps?.queue) return false;
  const status = deps.queue.getStatus();
  const prefix = `${workspaceJid}#agent:`;
  return status.groups.some(
    (g) =>
      (g.jid === workspaceJid ||
        g.jid.startsWith(prefix) ||
        g.groupFolder === groupFolder) &&
      (g.queryInFlight || g.pendingMessages),
  );
}

function listAllConsolidatableItems(
  workspaceJid: string,
): WorkspaceMemoryItem[] {
  const out: WorkspaceMemoryItem[] = [];
  for (const status of ['active', 'conflicted', 'proposed'] as const) {
    let before: { updatedAt: string; id: string } | null = null;
    for (let page = 0; page < 10; page += 1) {
      const batch = listWorkspaceMemoryItems({
        workspaceJid,
        status,
        limit: 100,
        before,
      });
      out.push(...batch.items);
      if (batch.items.length < 100) break;
      const last = batch.items.at(-1);
      if (!last) break;
      before = { updatedAt: last.updatedAt, id: last.id };
    }
  }
  return out;
}

function collectOwnerSignalsSince(input: {
  workspaceJid: string;
  groupFolder: string;
  ownerUserId: string;
  sinceTimestamp: string | null;
}): {
  ownerMessages: RecentWorkspaceMessageRow[];
  sessionSummaries: RecentWorkspaceSessionSummary[];
  latestMessageTimestamp: string | null;
} {
  const lookup = buildOwnerLookup(input.ownerUserId, input.groupFolder);
  // Incremental runs scan oldest-first so advancing the watermark never leaps
  // over unprocessed messages when >400 messages arrived; initial bootstrap
  // scans newest-first to capture recent context.
  const order: 'asc' | 'desc' = input.sinceTimestamp ? 'asc' : 'desc';
  const ownerMessages: RecentWorkspaceMessageRow[] = [];
  let scannedRaw = 0;

  while (
    ownerMessages.length < MAX_RECENT_MESSAGES_FETCH &&
    scannedRaw < MAX_RAW_MESSAGES_SCAN
  ) {
    const page = listWorkspaceHumanMessagesSince({
      workspaceJid: input.workspaceJid,
      sinceTimestamp: input.sinceTimestamp,
      limit: RAW_MESSAGES_PAGE_SIZE,
      offset: scannedRaw,
      order,
    });
    if (page.length === 0) break;
    scannedRaw += page.length;
    for (const msg of page) {
      if (
        isWorkspaceOwnerInput(
          {
            sender: msg.sender,
            source_jid: msg.sourceJid ?? msg.chatJid,
          },
          lookup,
        )
      ) {
        ownerMessages.push(msg);
        if (ownerMessages.length >= MAX_RECENT_MESSAGES_FETCH) break;
      }
    }
    if (page.length < RAW_MESSAGES_PAGE_SIZE) break;
  }

  // Present newest-first to the search tool while preserving the true latest
  // timestamp of the owner messages covered in this window.
  ownerMessages.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  const sessionNames = getWorkspaceSessionNames(input.workspaceJid);
  const bySession = new Map<
    string,
    {
      chatJid: string;
      count: number;
      firstAt: string;
      lastAt: string;
      latestText: string;
    }
  >();

  let latestMessageTimestamp: string | null = null;
  for (const msg of ownerMessages) {
    if (!latestMessageTimestamp || msg.timestamp > latestMessageTimestamp) {
      latestMessageTimestamp = msg.timestamp;
    }
    const key = msg.sessionId || msg.chatJid;
    const entry = bySession.get(key);
    if (!entry) {
      bySession.set(key, {
        chatJid: msg.chatJid,
        count: 1,
        firstAt: msg.timestamp,
        lastAt: msg.timestamp,
        latestText: msg.content.slice(0, 240),
      });
    } else {
      entry.count += 1;
      if (msg.timestamp < entry.firstAt) entry.firstAt = msg.timestamp;
      if (msg.timestamp > entry.lastAt) {
        entry.lastAt = msg.timestamp;
        entry.latestText = msg.content.slice(0, 240);
      }
    }
  }

  const sessionSummaries: RecentWorkspaceSessionSummary[] = Array.from(
    bySession.entries(),
  )
    .map(([sessionId, info]) => ({
      sessionId,
      chatJid: info.chatJid,
      name: sessionNames.get(sessionId) ?? null,
      messageCount: info.count,
      firstMessageAt: info.firstAt,
      lastMessageAt: info.lastAt,
      latestExcerpt: info.latestText,
    }))
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));

  return { ownerMessages, sessionSummaries, latestMessageTimestamp };
}

function snapshotItem(item: WorkspaceMemoryItem): MemoryDreamItemSnapshot {
  return {
    kind: item.kind,
    title: item.title,
    content: item.content,
    canonicalKey: item.canonicalKey,
    status:
      item.status === 'deleted'
        ? 'active'
        : (item.status as Exclude<WorkspaceMemoryStatus, 'deleted'>),
    importance: item.importance,
    confidence: item.confidence,
    validFrom: item.validFrom,
    validUntil: item.validUntil,
    expiresAt: item.expiresAt,
  };
}

export interface WorkspaceMemoryDreamStatusView {
  workspaceJid: string;
  config: MemoryDreamConfig;
  state: {
    lastConsolidatedAt: string | null;
    lastMessageTimestamp: string | null;
    lastStoreRevision: number;
    lastStatus: MemoryDreamState['lastStatus'];
    lastReason: string | null;
    lastRunId: string | null;
    running: boolean;
  };
  metrics: {
    activeMemoryCount: number;
    directoryChars: number;
    directoryMaxEntries: number;
    directoryMaxChars: number;
    currentStoreRevision: number;
    pendingSessions: number;
    pendingOwnerMessages: number;
    workspaceBusy: boolean;
    gate: MemoryDreamGateDecision;
  };
  runs: MemoryDreamRunRecord[];
}

export function getWorkspaceMemoryDreamStatus(input: {
  actor: WorkspaceMemoryActor;
  workspaceJid: string;
  now?: Date;
}): WorkspaceMemoryDreamStatusView {
  const { group, ownerUserId } = authorizeDreamWorkspace(
    input.actor,
    input.workspaceJid,
  );
  const now = input.now ?? new Date();
  const state = getMemoryDreamState(input.workspaceJid);
  const store = getWorkspaceMemoryStore(input.workspaceJid);
  const items = listAllConsolidatableItems(input.workspaceJid);
  const dirStats = computeDirectoryStats(items);
  const signals = collectOwnerSignalsSince({
    workspaceJid: input.workspaceJid,
    groupFolder: group.folder,
    ownerUserId,
    sinceTimestamp: state.lastMessageTimestamp,
  });
  const busy = isWorkspaceBusy(input.workspaceJid, group.folder);
  const gate = evaluateMemoryDreamGates({
    state,
    now,
    force: false,
    workspaceBusy: busy,
    distinctOwnerSessionsSinceLast: signals.sessionSummaries.length,
    newOwnerMessageCount: signals.ownerMessages.length,
    currentStoreRevision: store?.revision ?? 0,
    activeMemoryCount: dirStats.count,
    activeDirectoryChars: dirStats.chars,
  });

  return {
    workspaceJid: input.workspaceJid,
    config: {
      enabled: state.enabled,
      mode: state.mode,
      minHours: state.minHours,
      minSessions: state.minSessions,
    },
    state: {
      lastConsolidatedAt: state.lastConsolidatedAt,
      lastMessageTimestamp: state.lastMessageTimestamp,
      lastStoreRevision: state.lastStoreRevision,
      lastStatus: state.lastStatus,
      lastReason: state.lastReason,
      lastRunId: state.lastRunId,
      running: Boolean(
        state.lockedAt &&
        now.getTime() - Date.parse(state.lockedAt) < MEMORY_DREAM_LOCK_TTL_MS,
      ),
    },
    metrics: {
      activeMemoryCount: dirStats.count,
      directoryChars: dirStats.chars,
      directoryMaxEntries: DREAM_DIRECTORY_MAX_ENTRIES,
      directoryMaxChars: DREAM_DIRECTORY_MAX_CHARS,
      currentStoreRevision: store?.revision ?? 0,
      pendingSessions: signals.sessionSummaries.length,
      pendingOwnerMessages: signals.ownerMessages.length,
      workspaceBusy: busy,
      gate,
    },
    runs: listMemoryDreamRuns(input.workspaceJid, 15),
  };
}

export function updateWorkspaceMemoryDreamConfig(input: {
  actor: WorkspaceMemoryActor;
  workspaceJid: string;
  patch: Partial<MemoryDreamConfig>;
}): MemoryDreamConfig {
  authorizeDreamWorkspace(input.actor, input.workspaceJid);
  if (
    input.patch.minHours !== undefined &&
    (!Number.isInteger(input.patch.minHours) ||
      input.patch.minHours < 1 ||
      input.patch.minHours > 720)
  ) {
    throw new MemoryDreamServiceError(
      'invalid_request',
      'minHours must be an integer between 1 and 720',
    );
  }
  if (
    input.patch.minSessions !== undefined &&
    (!Number.isInteger(input.patch.minSessions) ||
      input.patch.minSessions < 1 ||
      input.patch.minSessions > 100)
  ) {
    throw new MemoryDreamServiceError(
      'invalid_request',
      'minSessions must be an integer between 1 and 100',
    );
  }
  if (
    input.patch.mode !== undefined &&
    input.patch.mode !== 'auto' &&
    input.patch.mode !== 'propose'
  ) {
    throw new MemoryDreamServiceError(
      'invalid_request',
      'mode must be auto or propose',
    );
  }
  const updated = updateMemoryDreamConfig(input.workspaceJid, input.patch);
  return {
    enabled: updated.enabled,
    mode: updated.mode,
    minHours: updated.minHours,
    minSessions: updated.minSessions,
  };
}

export interface RunWorkspaceMemoryDreamResult {
  skipped: boolean;
  skipReason?: string;
  run?: MemoryDreamRunRecord;
  state: MemoryDreamState;
}

/**
 * Execute one Auto Dream pass for a workspace (scheduled, manual, or dry-run).
 */
export async function runWorkspaceMemoryDream(input: {
  actor: WorkspaceMemoryActor;
  workspaceJid: string;
  trigger?: MemoryDreamTrigger;
  dryRun?: boolean;
  force?: boolean;
  allowHighChurn?: boolean;
  now?: Date;
}): Promise<RunWorkspaceMemoryDreamResult> {
  const { group, ownerUserId } = authorizeDreamWorkspace(
    input.actor,
    input.workspaceJid,
  );
  const now = input.now ?? new Date();
  const dryRun = input.dryRun === true;
  const trigger: MemoryDreamTrigger =
    input.trigger ?? (dryRun ? 'dry_run' : 'manual');
  const force = input.force === true || dryRun || trigger === 'manual';

  const initialState = getMemoryDreamState(input.workspaceJid);
  const initialStore = getWorkspaceMemoryStore(input.workspaceJid);
  const existingItems = listAllConsolidatableItems(input.workspaceJid);
  const dirStats = computeDirectoryStats(existingItems);
  const signals = collectOwnerSignalsSince({
    workspaceJid: input.workspaceJid,
    groupFolder: group.folder,
    ownerUserId,
    sinceTimestamp: initialState.lastMessageTimestamp,
  });

  if (!force) {
    const gate = evaluateMemoryDreamGates({
      state: initialState,
      now,
      force: false,
      workspaceBusy: isWorkspaceBusy(input.workspaceJid, group.folder),
      distinctOwnerSessionsSinceLast: signals.sessionSummaries.length,
      newOwnerMessageCount: signals.ownerMessages.length,
      currentStoreRevision: initialStore?.revision ?? 0,
      activeMemoryCount: dirStats.count,
      activeDirectoryChars: dirStats.chars,
    });
    if (!gate.allowed) {
      return {
        skipped: true,
        skipReason: gate.reason,
        state: initialState,
      };
    }
  }

  // Gate 3: atomic lease lock.
  const lockOwner = `dream:${process.pid}:${crypto.randomUUID()}`;
  if (!tryAcquireMemoryDreamLock(input.workspaceJid, lockOwner, now)) {
    if (trigger === 'scheduled') {
      return {
        skipped: true,
        skipReason: 'already_running',
        state: getMemoryDreamState(input.workspaceJid),
      };
    }
    throw new MemoryDreamServiceError(
      'already_running',
      'A memory consolidation run is already in progress for this workspace',
    );
  }

  const runRecord = createMemoryDreamRun({
    workspaceJid: input.workspaceJid,
    trigger,
    startedAt: now.toISOString(),
  });

  let pendingUsageReport: {
    usage: DreamModelUsage;
    providerId: string | null;
  } | null = null;
  let usageRecorded = false;
  const flushUsage = async (): Promise<void> => {
    if (usageRecorded || !pendingUsageReport) return;
    usageRecorded = true;
    await recordMemoryDreamUsage({
      runId: runRecord.id,
      userId: ownerUserId,
      groupFolder: group.folder,
      providerId: pendingUsageReport.providerId,
      usage: pendingUsageReport.usage,
      createdAt: now.toISOString(),
    });
  };

  try {
    const bindingRow = getWorkspaceAgentProfileBinding(group.folder);
    const agentProfile = bindingRow
      ? getAgentProfile(bindingRow.agent_profile_id)
      : undefined;

    const runner = modelRunnerOverride ?? runMemoryDreamModelPass;
    const output = await runner({
      workspaceJid: input.workspaceJid,
      workspaceName: group.name,
      groupFolder: group.folder,
      ownerUserId,
      agentModelConfigId: agentProfile?.model_config_id ?? null,
      agentModel: agentProfile?.model ?? null,
      nowIso: now.toISOString(),
      lastConsolidatedAt: initialState.lastConsolidatedAt,
      existingItems,
      ownerMessagesSinceWatermark: signals.ownerMessages,
      sessionSummaries: signals.sessionSummaries,
      onUsage: (report) => {
        pendingUsageReport = {
          usage: report.usage,
          providerId: report.providerId,
        };
      },
    });

    if (output.usage && !pendingUsageReport) {
      pendingUsageReport = {
        usage: output.usage,
        providerId: output.providerId ?? null,
      };
    }
    await flushUsage();

    const itemMap = new Map(existingItems.map((item) => [item.id, item]));
    const validated = validateAndFilterDreamOperations({
      rawOperations: output.plan.operations ?? [],
      existingItems: itemMap,
      observedMessages: output.observedMessages,
      aliasMap: output.aliasMap,
      inspectedFullItemIds: output.inspectedFullItemIds,
      overEntryLimit: dirStats.count > DREAM_DIRECTORY_MAX_ENTRIES,
      requireEvidenceForCreates: true,
    });

    const breaker = checkDreamCircuitBreaker({
      activeCount: dirStats.count,
      operations: validated.operations,
      existingItems: itemMap,
      allowHighChurn: input.allowHighChurn,
    });

    const baseStats: MemoryDreamRunStats = {
      activeBefore: dirStats.count,
      activeAfter: dirStats.count,
      sessionsScanned: output.sessionsScanned,
      messagesInspected: output.messagesInspected,
      created: 0,
      updated: 0,
      superseded: 0,
      forgotten: 0,
      proposed: 0,
      droppedInvalid: validated.droppedInvalid,
      droppedUnverified: validated.droppedUnverified,
      circuitBroken: breaker.tripped,
    };

    const summary =
      output.plan.summary?.trim() ||
      (validated.operations.length === 0
        ? 'No memory consolidation changes needed.'
        : `Prepared ${validated.operations.length} memory consolidation change(s).`);

    if (dryRun) {
      const previewStats = summarizePlannedStats(
        baseStats,
        validated.operations,
        itemMap,
      );
      const finished = completeMemoryDreamRun({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'dry_run',
        reason: breaker.tripped ? 'circuit_breaker' : null,
        model: output.model,
        summary,
        stats: previewStats,
        operations: validated.operations,
        undoRecords: [],
        undoState: 'none',
      });
      return {
        skipped: false,
        run: finished,
        state: getMemoryDreamState(input.workspaceJid),
      };
    }

    if (breaker.tripped) {
      const breakerSummary =
        breaker.reason === 'high_update_churn'
          ? `Blocked by safety circuit breaker: planned to rewrite ${breaker.updatedCount}/${dirStats.count} active memories in one pass. Review via preview before applying.`
          : `Blocked by safety circuit breaker: planned to remove/supersede ${breaker.removedCount}/${dirStats.count} active memories (${Math.round(breaker.ratio * 100)}%). Review via preview before applying.`;
      const finished = completeMemoryDreamRun({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'blocked',
        reason: 'circuit_breaker',
        model: output.model,
        summary: breakerSummary,
        stats: summarizePlannedStats(baseStats, validated.operations, itemMap),
        operations: validated.operations,
        undoRecords: [],
        undoState: 'none',
      });
      const updatedState = recordMemoryDreamOutcome({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'blocked',
        reason: 'circuit_breaker',
        advanceWatermark: false,
      });
      return { skipped: false, run: finished, state: updatedState };
    }

    if (validated.operations.length === 0) {
      const finished = completeMemoryDreamRun({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'no_change',
        model: output.model,
        summary,
        stats: baseStats,
        operations: [],
        undoRecords: [],
        undoState: 'none',
      });
      const updatedState = recordMemoryDreamOutcome({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'no_change',
        advanceWatermark: true,
        consolidatedAt: now.toISOString(),
        lastMessageTimestamp:
          signals.latestMessageTimestamp ?? initialState.lastMessageTimestamp,
        lastStoreRevision: initialStore?.revision ?? 0,
      });
      return { skipped: false, run: finished, state: updatedState };
    }

    // Re-check workspace busy state before committing a scheduled run so we
    // never mutate memory while an interactive turn just started.
    if (
      trigger === 'scheduled' &&
      isWorkspaceBusy(input.workspaceJid, group.folder)
    ) {
      const finished = completeMemoryDreamRun({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'failed',
        reason: 'conversation_busy',
        model: output.model,
        summary:
          'Deferred commit because a workspace conversation became active during consolidation.',
        stats: baseStats,
        operations: validated.operations,
        undoRecords: [],
        undoState: 'none',
      });
      const updatedState = recordMemoryDreamOutcome({
        workspaceJid: input.workspaceJid,
        runId: runRecord.id,
        status: 'failed',
        reason: 'conversation_busy',
        advanceWatermark: false,
      });
      return { skipped: false, run: finished, state: updatedState };
    }

    // Apply atomically in a single SQLite transaction.
    // In `propose` mode during scheduled runs, only create proposals; destructive
    // edits remain in the run's operations list for manual review/apply.
    const proposeOnly =
      trigger === 'scheduled' && initialState.mode === 'propose';
    const hasDeferredNonCreates =
      proposeOnly && validated.operations.some((op) => op.op !== 'create');
    const applied = applyDreamOperationsTransactionally({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      actorId: ownerUserId,
      sourceType: trigger === 'scheduled' ? 'scheduled_task' : 'web_user',
      observedAt: now.toISOString(),
      operations: validated.operations,
      existingItems: itemMap,
      proposeOnly,
    });

    const afterItems = listAllConsolidatableItems(input.workspaceJid);
    const afterStats: MemoryDreamRunStats = {
      ...baseStats,
      activeAfter: computeDirectoryStats(afterItems).count,
      created: applied.created,
      updated: applied.updated,
      superseded: applied.superseded,
      forgotten: applied.forgotten,
      proposed: applied.proposed,
    };

    const mutatedCount =
      applied.created +
      applied.updated +
      applied.superseded +
      applied.forgotten +
      applied.proposed;
    const finalStatus = mutatedCount > 0 ? 'changed' : 'no_change';
    const finished = completeMemoryDreamRun({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      status: finalStatus,
      reason:
        proposeOnly && mutatedCount === 0 ? 'propose_mode_deferred' : null,
      model: output.model,
      summary,
      stats: afterStats,
      operations: validated.operations,
      undoRecords: applied.undoRecords,
      undoState: applied.undoRecords.length > 0 ? 'available' : 'none',
    });

    const latestStoreRev = hasDeferredNonCreates
      ? initialState.lastStoreRevision
      : (getWorkspaceMemoryStore(input.workspaceJid)?.revision ??
        initialStore?.revision ??
        0);
    const updatedState = recordMemoryDreamOutcome({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      status: finalStatus,
      advanceWatermark: true,
      consolidatedAt: now.toISOString(),
      lastMessageTimestamp:
        signals.latestMessageTimestamp ?? initialState.lastMessageTimestamp,
      lastStoreRevision: latestStoreRev,
    });

    return { skipped: false, run: finished, state: updatedState };
  } catch (error) {
    await flushUsage();
    const message =
      error instanceof Error ? error.message.slice(0, 300) : 'Dream run failed';
    const reason =
      error instanceof WorkspaceMemoryStoreError &&
      error.code === 'revision_conflict'
        ? 'revision_conflict'
        : message.includes('No usable model connection')
          ? 'model_unavailable'
          : 'error';
    completeMemoryDreamRun({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      status: 'failed',
      reason,
      summary: message,
      undoRecords: [],
      undoState: 'none',
    });
    recordMemoryDreamOutcome({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      status: 'failed',
      reason,
      advanceWatermark: false,
    });
    if (trigger === 'scheduled') {
      logger.warn(
        { workspaceJid: input.workspaceJid, reason, err: message },
        'Scheduled memory dream pass failed',
      );
      return {
        skipped: false,
        run: getMemoryDreamRun(input.workspaceJid, runRecord.id) ?? undefined,
        state: getMemoryDreamState(input.workspaceJid),
      };
    }
    if (reason === 'model_unavailable') {
      throw new MemoryDreamServiceError('model_unavailable', message);
    }
    if (error instanceof WorkspaceMemoryStoreError) {
      throw new WorkspaceMemoryServiceError(
        error.code === 'revision_conflict'
          ? 'revision_conflict'
          : error.code === 'duplicate'
            ? 'memory_duplicate'
            : error.code === 'reserved_canonical_key'
              ? 'reserved_canonical_key'
              : 'invalid_request',
        error.message,
        error.details,
      );
    }
    throw error;
  } finally {
    releaseMemoryDreamLock(input.workspaceJid, lockOwner);
  }
}

function summarizePlannedStats(
  base: MemoryDreamRunStats,
  operations: readonly MemoryDreamPlannedOperation[],
  existingItems?: ReadonlyMap<string, WorkspaceMemoryItem>,
): MemoryDreamRunStats {
  let created = 0;
  let updated = 0;
  let superseded = 0;
  let forgotten = 0;
  let activeRemoved = 0;
  for (const op of operations) {
    const targetsActive =
      !existingItems ||
      !op.itemId ||
      existingItems.get(op.itemId)?.status === 'active';
    if (op.op === 'create') created += 1;
    else if (op.op === 'update') updated += 1;
    else if (op.op === 'supersede') {
      superseded += 1;
      if (targetsActive) activeRemoved += 1;
    } else if (op.op === 'forget') {
      forgotten += 1;
      if (targetsActive) activeRemoved += 1;
    }
  }
  return {
    ...base,
    activeAfter: Math.max(0, base.activeBefore + created - activeRemoved),
    created,
    updated,
    superseded,
    forgotten,
  };
}

function applyDreamOperationsTransactionally(input: {
  workspaceJid: string;
  runId: string;
  actorId: string;
  sourceType: 'scheduled_task' | 'web_user';
  observedAt: string;
  operations: readonly MemoryDreamPlannedOperation[];
  existingItems: ReadonlyMap<string, WorkspaceMemoryItem>;
  proposeOnly: boolean;
}): {
  created: number;
  updated: number;
  superseded: number;
  forgotten: number;
  proposed: number;
  undoRecords: MemoryDreamUndoRecord[];
} {
  return runWorkspaceMemoryTransaction(() => {
    const context = {
      actorId: input.actorId,
      sourceType: input.sourceType,
      sourceId: `dream:${input.runId}`,
      observedAt: input.observedAt,
    };
    const undoRecords: MemoryDreamUndoRecord[] = [];
    let created = 0;
    let updated = 0;
    let superseded = 0;
    let forgotten = 0;
    let proposed = 0;

    const opOrder = { forget: 0, supersede: 1, update: 2, create: 3 } as const;
    const orderedOps = [...input.operations].sort(
      (a, b) => opOrder[a.op] - opOrder[b.op],
    );

    for (const op of orderedOps) {
      if (op.op === 'create') {
        const res = createWorkspaceMemoryItem({
          workspaceJid: input.workspaceJid,
          value: {
            kind: op.kind!,
            title: op.title ?? null,
            content: op.content!,
            canonicalKey: op.canonicalKey ?? null,
            status: input.proposeOnly ? 'proposed' : 'active',
            importance: op.importance ?? 0.5,
            expiresAt: op.expiresAt ?? null,
          },
          context,
        });
        if (input.proposeOnly) proposed += 1;
        else created += 1;
        undoRecords.push({
          op: 'create',
          itemId: res.item.id,
          afterRevision: res.item.revision,
          before: null,
        });
        continue;
      }

      if (input.proposeOnly) {
        continue;
      }

      const existing = op.itemId
        ? input.existingItems.get(op.itemId)
        : undefined;
      if (!existing || op.expectedRevision === undefined) continue;

      if (op.op === 'update') {
        const res = updateWorkspaceMemoryItem({
          workspaceJid: input.workspaceJid,
          itemId: existing.id,
          expectedRevision: op.expectedRevision,
          patch: {
            kind: op.kind ?? existing.kind,
            title: op.title !== undefined ? op.title : existing.title,
            content: op.content ?? existing.content,
            importance:
              op.importance !== undefined ? op.importance : existing.importance,
            expiresAt:
              op.expiresAt !== undefined ? op.expiresAt : existing.expiresAt,
          },
          context,
        });
        updated += 1;
        undoRecords.push({
          op: 'update',
          itemId: res.item.id,
          afterRevision: res.item.revision,
          before: snapshotItem(existing),
        });
        continue;
      }

      if (op.op === 'supersede') {
        const res = updateWorkspaceMemoryItem({
          workspaceJid: input.workspaceJid,
          itemId: existing.id,
          expectedRevision: op.expectedRevision,
          patch: { status: 'superseded' },
          context,
        });
        superseded += 1;
        undoRecords.push({
          op: 'supersede',
          itemId: res.item.id,
          afterRevision: res.item.revision,
          before: snapshotItem(existing),
        });
        continue;
      }

      if (op.op === 'forget') {
        const res = forgetWorkspaceMemoryItem({
          workspaceJid: input.workspaceJid,
          itemId: existing.id,
          expectedRevision: op.expectedRevision,
          reason: op.reason ?? `Consolidated by Auto Dream (${input.runId})`,
          context,
        });
        forgotten += 1;
        undoRecords.push({
          op: 'forget',
          itemId: res.item.id,
          afterRevision: res.item.revision,
          before: snapshotItem(existing),
        });
      }
    }

    return { created, updated, superseded, forgotten, proposed, undoRecords };
  });
}

/**
 * One-click batch undo for a previously applied Auto Dream run.
 * Fails cleanly with `undo_conflict` (409) without overwriting if the user has
 * manually edited any item touched by the batch since the run completed.
 */
export function undoWorkspaceMemoryDreamRun(input: {
  actor: WorkspaceMemoryActor;
  workspaceJid: string;
  runId: string;
  now?: Date;
}): { run: MemoryDreamRunRecord; restoredCount: number } {
  const { ownerUserId } = authorizeDreamWorkspace(
    input.actor,
    input.workspaceJid,
  );
  const now = input.now ?? new Date();
  const run = getMemoryDreamRun(input.workspaceJid, input.runId);
  if (!run) {
    throw new MemoryDreamServiceError('not_found', 'Dream run not found');
  }
  if (
    run.undoState === 'expired' ||
    (run.finishedAt &&
      now.getTime() - Date.parse(run.finishedAt) > MEMORY_DREAM_UNDO_WINDOW_MS)
  ) {
    throw new MemoryDreamServiceError(
      'undo_expired',
      'Undo window for this consolidation run has expired',
    );
  }
  if (run.undoState !== 'available' || run.undoRecords.length === 0) {
    throw new MemoryDreamServiceError(
      'undo_unavailable',
      'This consolidation run cannot be undone',
    );
  }

  const lockOwner = `dream-undo:${process.pid}:${crypto.randomUUID()}`;
  if (!tryAcquireMemoryDreamLock(input.workspaceJid, lockOwner, now)) {
    throw new MemoryDreamServiceError(
      'already_running',
      'A memory consolidation run is already in progress for this workspace',
    );
  }

  try {
    const context = {
      actorId: ownerUserId,
      sourceType: 'web_user' as const,
      sourceId: `dream-undo:${run.id}`,
      observedAt: now.toISOString(),
    };

    try {
      runWorkspaceMemoryTransaction(() => {
        for (let i = run.undoRecords.length - 1; i >= 0; i -= 1) {
          const rec = run.undoRecords[i]!;
          if (rec.op === 'create') {
            forgetWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: rec.itemId,
              expectedRevision: rec.afterRevision,
              reason: `Undo Auto Dream run ${run.id}`,
              context,
            });
          } else if (rec.op === 'update' || rec.op === 'supersede') {
            if (!rec.before) continue;
            updateWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: rec.itemId,
              expectedRevision: rec.afterRevision,
              patch: {
                kind: rec.before.kind,
                title: rec.before.title,
                content: rec.before.content,
                canonicalKey: rec.before.canonicalKey,
                status: rec.before.status,
                importance: rec.before.importance,
                confidence: rec.before.confidence,
                validFrom: rec.before.validFrom,
                validUntil: rec.before.validUntil,
                expiresAt: rec.before.expiresAt,
              },
              context,
            });
          } else if (rec.op === 'forget') {
            if (!rec.before) continue;
            restoreWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: rec.itemId,
              expectedRevision: rec.afterRevision,
              value: rec.before,
              context,
            });
          }
        }
      });
    } catch (error) {
      if (
        error instanceof WorkspaceMemoryStoreError &&
        (error.code === 'revision_conflict' ||
          error.code === 'item_not_found' ||
          error.code === 'duplicate')
      ) {
        updateMemoryDreamRunUndoState({
          workspaceJid: input.workspaceJid,
          runId: run.id,
          undoState: 'conflict',
        });
        throw new MemoryDreamServiceError(
          'undo_conflict',
          'Cannot undo this consolidation run because one or more memories were edited afterwards',
          error.details,
        );
      }
      throw error;
    }

    const updatedRun = updateMemoryDreamRunUndoState({
      workspaceJid: input.workspaceJid,
      runId: run.id,
      undoState: 'undone',
      undoneAt: now.toISOString(),
    })!;
    return { run: updatedRun, restoredCount: run.undoRecords.length };
  } finally {
    releaseMemoryDreamLock(input.workspaceJid, lockOwner);
  }
}
