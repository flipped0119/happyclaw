/**
 * Workspace Memory Auto Dream orchestration service:
 * owner-only authorization, per-workspace model config validation, owner-signal
 * filtering, usage accounting, transactional apply, and conflict-safe undo.
 */
import crypto from 'node:crypto';

import {
  getAgentProfile,
  getGroupsByOwner,
  getRegisteredGroup,
  getUserById,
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
  type MemoryDreamGateDecision,
} from './memory-dream-engine.js';
import { recordUsageEventConnection } from './runtime-state-store.js';
import { WorkspaceMemoryDreamConfigPatchSchema } from './schemas.js';
import type { UsagePayload } from './usage-service.js';
import {
  isWorkspaceOwnerInput,
  type WorkspaceOwnerIdentityLookup,
} from './workspace-owner-identity.js';
import { getWebDeps } from './web-context.js';
import type { RegisteredGroup } from './types.js';

const MAX_RECENT_MESSAGES_FETCH = 400;
const MAX_RAW_MESSAGES_SCAN = 2_500;
const RAW_MESSAGES_PAGE_SIZE = 500;

export const MEMORY_DREAM_USAGE_SOURCE = 'memory_dream';

let modelRunnerOverride: DreamModelRunner | null = null;
let workspaceBusyCheckerOverride:
  | ((workspaceJid: string, groupFolder: string) => boolean)
  | null = null;

export const setMemoryDreamModelRunnerForTests = (
  runner: DreamModelRunner | null,
): void => {
  modelRunnerOverride = runner;
};

export const setMemoryDreamBusyCheckerForTests = (
  checker: ((workspaceJid: string, groupFolder: string) => boolean) | null,
): void => {
  workspaceBusyCheckerOverride = checker;
};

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

async function recordMemoryDreamUsage(input: {
  runId: string;
  userId: string;
  groupFolder: string;
  providerId?: string | null;
  usage: UsagePayload;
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
      usage: { ...input.usage, eventId },
    });
    if (recorded.inserted && input.providerId) {
      recordUsageEventConnection(eventId, input.providerId);
    }
  } catch (err) {
    logger.warn(
      { runId: input.runId, err: (err as Error).message?.slice(0, 200) },
      'Failed to record memory dream usage event',
    );
  }
}

function authorizeDreamWorkspace(
  actor: WorkspaceMemoryActor,
  workspaceJid: string,
): { group: RegisteredGroup & { jid: string }; ownerUserId: string } {
  const workspace = getWorkspaceRecord(workspaceJid);
  const group = getRegisteredGroup(workspaceJid);
  const groupWithJid = group ? { ...group, jid: workspaceJid } : null;
  if (
    !workspace ||
    workspace.status !== 'active' ||
    !groupWithJid ||
    !canModifyGroup(actor, groupWithJid)
  ) {
    throw new MemoryDreamServiceError(
      'not_found',
      'Workspace memory not found',
    );
  }
  return {
    group: groupWithJid,
    ownerUserId: groupWithJid.created_by || actor.id,
  };
}

function isWorkspaceBusy(workspaceJid: string, groupFolder: string): boolean {
  if (workspaceBusyCheckerOverride)
    return workspaceBusyCheckerOverride(workspaceJid, groupFolder);
  const queue = getWebDeps()?.queue;
  if (!queue) return false;
  const prefix = `${workspaceJid}#agent:`;
  return queue
    .getStatus()
    .groups.some(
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
      const { items } = listWorkspaceMemoryItems({
        workspaceJid,
        status,
        limit: 100,
        before,
      });
      out.push(...items);
      if (items.length < 100) break;
      const last = items.at(-1)!;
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
}) {
  const lookup: WorkspaceOwnerIdentityLookup = {
    ownerUserId: input.ownerUserId,
    workspaceFolder: input.groupFolder,
    homeFolder: getUserHomeGroup(input.ownerUserId)?.folder,
    registration: (jid: string) => getRegisteredGroup(jid),
    ownerRegistrations: () => getGroupsByOwner(input.ownerUserId),
  };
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
          { sender: msg.sender, source_jid: msg.sourceJid ?? msg.chatJid },
          lookup,
        )
      ) {
        ownerMessages.push(msg);
        if (ownerMessages.length >= MAX_RECENT_MESSAGES_FETCH) break;
      }
    }
    if (page.length < RAW_MESSAGES_PAGE_SIZE) break;
  }

  ownerMessages.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const sessionNames = getWorkspaceSessionNames(input.workspaceJid);
  const bySession = new Map<string, RecentWorkspaceSessionSummary>();
  let latestMessageTimestamp: string | null = null;

  for (const msg of ownerMessages) {
    if (!latestMessageTimestamp || msg.timestamp > latestMessageTimestamp) {
      latestMessageTimestamp = msg.timestamp;
    }
    const key = msg.sessionId || msg.chatJid;
    const entry = bySession.get(key);
    if (!entry) {
      bySession.set(key, {
        sessionId: key,
        chatJid: msg.chatJid,
        name: sessionNames.get(key) ?? null,
        messageCount: 1,
        firstMessageAt: msg.timestamp,
        lastMessageAt: msg.timestamp,
        latestExcerpt: msg.content.slice(0, 240),
      });
    } else {
      entry.messageCount += 1;
      if (msg.timestamp < entry.firstMessageAt)
        entry.firstMessageAt = msg.timestamp;
      if (msg.timestamp > entry.lastMessageAt) {
        entry.lastMessageAt = msg.timestamp;
        entry.latestExcerpt = msg.content.slice(0, 240);
      }
    }
  }

  const sessionSummaries = Array.from(bySession.values()).sort((a, b) =>
    b.lastMessageAt.localeCompare(a.lastMessageAt),
  );
  return { ownerMessages, sessionSummaries, latestMessageTimestamp };
}

function loadDreamSnapshot(
  workspaceJid: string,
  groupFolder: string,
  ownerUserId: string,
  now: Date,
) {
  const state = getMemoryDreamState(workspaceJid);
  const store = getWorkspaceMemoryStore(workspaceJid);
  const existingItems = listAllConsolidatableItems(workspaceJid);
  const dirStats = computeDirectoryStats(existingItems);
  const signals = collectOwnerSignalsSince({
    workspaceJid,
    groupFolder,
    ownerUserId,
    sinceTimestamp: state.lastMessageTimestamp,
  });
  const busy = isWorkspaceBusy(workspaceJid, groupFolder);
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
  return { state, store, existingItems, dirStats, signals, busy, gate };
}

const snapshotItem = (item: WorkspaceMemoryItem): MemoryDreamItemSnapshot => ({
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
});

const pickConfig = (s: MemoryDreamState): MemoryDreamConfig => ({
  enabled: s.enabled,
  mode: s.mode,
  minHours: s.minHours,
  minSessions: s.minSessions,
  modelConfigId: s.modelConfigId,
  model: s.model,
});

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
  const snap = loadDreamSnapshot(
    input.workspaceJid,
    group.folder,
    ownerUserId,
    now,
  );
  return {
    workspaceJid: input.workspaceJid,
    config: pickConfig(snap.state),
    state: {
      lastConsolidatedAt: snap.state.lastConsolidatedAt,
      lastMessageTimestamp: snap.state.lastMessageTimestamp,
      lastStoreRevision: snap.state.lastStoreRevision,
      lastStatus: snap.state.lastStatus,
      lastReason: snap.state.lastReason,
      lastRunId: snap.state.lastRunId,
      running: Boolean(
        snap.state.lockedAt &&
        now.getTime() - Date.parse(snap.state.lockedAt) <
          MEMORY_DREAM_LOCK_TTL_MS,
      ),
    },
    metrics: {
      activeMemoryCount: snap.dirStats.count,
      directoryChars: snap.dirStats.chars,
      directoryMaxEntries: DREAM_DIRECTORY_MAX_ENTRIES,
      directoryMaxChars: DREAM_DIRECTORY_MAX_CHARS,
      currentStoreRevision: snap.store?.revision ?? 0,
      pendingSessions: snap.signals.sessionSummaries.length,
      pendingOwnerMessages: snap.signals.ownerMessages.length,
      workspaceBusy: snap.busy,
      gate: snap.gate,
    },
    runs: listMemoryDreamRuns(input.workspaceJid, 15),
  };
}

export async function updateWorkspaceMemoryDreamConfig(input: {
  actor: WorkspaceMemoryActor;
  workspaceJid: string;
  patch: Partial<MemoryDreamConfig>;
}): Promise<MemoryDreamConfig> {
  const { group } = authorizeDreamWorkspace(input.actor, input.workspaceJid);
  const parsed = WorkspaceMemoryDreamConfigPatchSchema.safeParse(input.patch);
  if (!parsed.success) {
    throw new MemoryDreamServiceError(
      'invalid_request',
      parsed.error.issues[0]?.message ?? 'Invalid Auto Dream config patch',
    );
  }
  const p = parsed.data;
  const nextPatch: Partial<MemoryDreamConfig> = { ...p };

  if (p.modelConfigId !== undefined || p.model !== undefined) {
    const current = getMemoryDreamState(input.workspaceJid);
    const nextConfigId =
      p.modelConfigId !== undefined ? p.modelConfigId : current.modelConfigId;
    const configChanged =
      p.modelConfigId !== undefined &&
      p.modelConfigId !== current.modelConfigId;
    const nextModel =
      p.model !== undefined
        ? p.model
        : !nextConfigId || configChanged
          ? null
          : current.model;

    const { checkSessionModelChoice } =
      await import('./session-model-service.js');
    const user = getUserById(input.actor.id);
    const checked = checkSessionModelChoice(
      group,
      { modelConfigId: nextConfigId, model: nextModel, effort: null },
      user?.status === 'active'
        ? user
        : { role: input.actor.role, permissions: [] },
    );
    if (!checked.ok) {
      throw new MemoryDreamServiceError(
        'invalid_request',
        checked.rejection.error,
        {
          code: checked.rejection.code,
        },
      );
    }
    nextPatch.modelConfigId = checked.choice.modelConfigId;
    nextPatch.model = checked.choice.model;
  }

  return pickConfig(updateMemoryDreamConfig(input.workspaceJid, nextPatch));
}

export interface RunWorkspaceMemoryDreamResult {
  skipped: boolean;
  skipReason?: string;
  run?: MemoryDreamRunRecord;
  state: MemoryDreamState;
}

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

  const snap = loadDreamSnapshot(
    input.workspaceJid,
    group.folder,
    ownerUserId,
    now,
  );
  if (!force && !snap.gate.allowed) {
    return { skipped: true, skipReason: snap.gate.reason, state: snap.state };
  }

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

  let pendingUsage: { usage: UsagePayload; providerId: string | null } | null =
    null;
  let usageFlushed = false;
  const flushUsage = async () => {
    if (usageFlushed || !pendingUsage) return;
    usageFlushed = true;
    await recordMemoryDreamUsage({
      runId: runRecord.id,
      userId: ownerUserId,
      groupFolder: group.folder,
      providerId: pendingUsage.providerId,
      usage: pendingUsage.usage,
      createdAt: now.toISOString(),
    });
  };

  const settle = (opts: {
    status: Exclude<MemoryDreamRunRecord['status'], 'running'>;
    reason?: string | null;
    model?: string | null;
    summary: string;
    stats?: MemoryDreamRunStats | null;
    operations?: MemoryDreamPlannedOperation[];
    undoRecords?: MemoryDreamUndoRecord[];
    advanceWatermark?: boolean;
    storeRevision?: number;
  }): RunWorkspaceMemoryDreamResult => {
    const run = completeMemoryDreamRun({
      workspaceJid: input.workspaceJid,
      runId: runRecord.id,
      status: opts.status,
      reason: opts.reason ?? null,
      model: opts.model ?? null,
      summary: opts.summary,
      stats: opts.stats ?? null,
      operations: opts.operations ?? [],
      undoRecords: opts.undoRecords ?? [],
      undoState:
        opts.undoRecords && opts.undoRecords.length > 0 ? 'available' : 'none',
    });
    const state =
      opts.status === 'dry_run'
        ? getMemoryDreamState(input.workspaceJid)
        : recordMemoryDreamOutcome({
            workspaceJid: input.workspaceJid,
            runId: runRecord.id,
            status: opts.status,
            reason: opts.reason ?? null,
            advanceWatermark: opts.advanceWatermark === true,
            consolidatedAt: now.toISOString(),
            lastMessageTimestamp:
              snap.signals.latestMessageTimestamp ??
              snap.state.lastMessageTimestamp,
            lastStoreRevision: opts.storeRevision ?? snap.store?.revision ?? 0,
          });
    return { skipped: false, run, state };
  };

  try {
    const bindingRow = getWorkspaceAgentProfileBinding(group.folder);
    const agentProfile = bindingRow
      ? getAgentProfile(bindingRow.agent_profile_id)
      : undefined;
    const ownerUser = getUserById(ownerUserId);

    const output = await (modelRunnerOverride ?? runMemoryDreamModelPass)({
      workspaceJid: input.workspaceJid,
      workspaceName: group.name,
      groupFolder: group.folder,
      group,
      ownerUserId,
      ownerRole: ownerUser?.role ?? input.actor.role,
      ownerPermissions: ownerUser?.permissions ?? [],
      agentModelConfigId: agentProfile?.model_config_id ?? null,
      agentModel: agentProfile?.model ?? null,
      dreamModelConfigId: snap.state.modelConfigId,
      dreamModel: snap.state.model,
      nowIso: now.toISOString(),
      lastConsolidatedAt: snap.state.lastConsolidatedAt,
      existingItems: snap.existingItems,
      ownerMessagesSinceWatermark: snap.signals.ownerMessages,
      sessionSummaries: snap.signals.sessionSummaries,
      onUsage: (report) => {
        pendingUsage = { usage: report.usage, providerId: report.providerId };
      },
    });
    if (output.usage && !pendingUsage) {
      pendingUsage = {
        usage: output.usage,
        providerId: output.providerId ?? null,
      };
    }
    await flushUsage();

    const itemMap = new Map(snap.existingItems.map((i) => [i.id, i]));
    const validated = validateAndFilterDreamOperations({
      rawOperations: output.plan.operations ?? [],
      existingItems: itemMap,
      observedMessages: output.observedMessages,
      aliasMap: output.aliasMap,
      inspectedFullItemIds: output.inspectedFullItemIds,
      overEntryLimit: snap.dirStats.count > DREAM_DIRECTORY_MAX_ENTRIES,
      requireEvidenceForCreates: true,
    });
    const breaker = checkDreamCircuitBreaker({
      activeCount: snap.dirStats.count,
      operations: validated.operations,
      existingItems: itemMap,
      allowHighChurn: input.allowHighChurn,
    });

    const baseStats: MemoryDreamRunStats = {
      activeBefore: snap.dirStats.count,
      activeAfter: snap.dirStats.count,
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
      return settle({
        status: 'dry_run',
        reason: breaker.tripped ? 'circuit_breaker' : null,
        model: output.model,
        summary,
        stats: summarizePlannedStats(baseStats, validated.operations, itemMap),
        operations: validated.operations,
      });
    }
    if (breaker.tripped) {
      const msg =
        breaker.reason === 'high_update_churn'
          ? `Blocked by safety circuit breaker: planned to rewrite ${breaker.updatedCount}/${snap.dirStats.count} active memories in one pass. Review via preview before applying.`
          : `Blocked by safety circuit breaker: planned to remove/supersede ${breaker.removedCount}/${snap.dirStats.count} active memories (${Math.round(breaker.ratio * 100)}%). Review via preview before applying.`;
      return settle({
        status: 'blocked',
        reason: 'circuit_breaker',
        model: output.model,
        summary: msg,
        stats: summarizePlannedStats(baseStats, validated.operations, itemMap),
        operations: validated.operations,
      });
    }
    if (validated.operations.length === 0) {
      return settle({
        status: 'no_change',
        model: output.model,
        summary,
        stats: baseStats,
        operations: [],
        advanceWatermark: true,
        storeRevision: snap.store?.revision ?? 0,
      });
    }
    if (
      trigger === 'scheduled' &&
      isWorkspaceBusy(input.workspaceJid, group.folder)
    ) {
      return settle({
        status: 'failed',
        reason: 'conversation_busy',
        model: output.model,
        summary:
          'Deferred commit because a workspace conversation became active during consolidation.',
        stats: baseStats,
        operations: validated.operations,
      });
    }

    const proposeOnly =
      trigger === 'scheduled' && snap.state.mode === 'propose';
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
    const mutatedCount =
      applied.created +
      applied.updated +
      applied.superseded +
      applied.forgotten +
      applied.proposed;
    return settle({
      status: mutatedCount > 0 ? 'changed' : 'no_change',
      reason:
        proposeOnly && mutatedCount === 0 ? 'propose_mode_deferred' : null,
      model: output.model,
      summary,
      stats: {
        ...baseStats,
        activeAfter: computeDirectoryStats(
          listAllConsolidatableItems(input.workspaceJid),
        ).count,
        created: applied.created,
        updated: applied.updated,
        superseded: applied.superseded,
        forgotten: applied.forgotten,
        proposed: applied.proposed,
      },
      operations: validated.operations,
      undoRecords: applied.undoRecords,
      advanceWatermark: true,
      storeRevision: hasDeferredNonCreates
        ? snap.state.lastStoreRevision
        : (getWorkspaceMemoryStore(input.workspaceJid)?.revision ??
          snap.store?.revision ??
          0),
    });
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
    const failed = settle({
      status: 'failed',
      reason,
      summary: message,
      advanceWatermark: false,
    });
    if (trigger === 'scheduled') {
      logger.warn(
        { workspaceJid: input.workspaceJid, reason, err: message },
        'Scheduled memory dream pass failed',
      );
      return failed;
    }
    if (reason === 'model_unavailable')
      throw new MemoryDreamServiceError('model_unavailable', message);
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
  const c = { create: 0, update: 0, supersede: 0, forget: 0 };
  let activeRemoved = 0;
  for (const op of operations) {
    c[op.op] += 1;
    if (
      (op.op === 'supersede' || op.op === 'forget') &&
      (!existingItems ||
        !op.itemId ||
        existingItems.get(op.itemId)?.status === 'active')
    ) {
      activeRemoved += 1;
    }
  }
  return {
    ...base,
    activeAfter: Math.max(0, base.activeBefore + c.create - activeRemoved),
    created: c.create,
    updated: c.update,
    superseded: c.supersede,
    forgotten: c.forget,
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
}) {
  return runWorkspaceMemoryTransaction(() => {
    const context = {
      actorId: input.actorId,
      sourceType: input.sourceType,
      sourceId: `dream:${input.runId}`,
      observedAt: input.observedAt,
    };
    const undoRecords: MemoryDreamUndoRecord[] = [];
    const counts = {
      created: 0,
      updated: 0,
      superseded: 0,
      forgotten: 0,
      proposed: 0,
    };
    const order = { forget: 0, supersede: 1, update: 2, create: 3 } as const;

    for (const op of [...input.operations].sort(
      (a, b) => order[a.op] - order[b.op],
    )) {
      if (op.op === 'create') {
        const { item } = createWorkspaceMemoryItem({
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
        counts[input.proposeOnly ? 'proposed' : 'created'] += 1;
        undoRecords.push({
          op: 'create',
          itemId: item.id,
          afterRevision: item.revision,
          before: null,
        });
        continue;
      }
      if (input.proposeOnly) continue;
      const existing = op.itemId
        ? input.existingItems.get(op.itemId)
        : undefined;
      if (!existing || op.expectedRevision === undefined) continue;

      const { item } =
        op.op === 'forget'
          ? forgetWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: existing.id,
              expectedRevision: op.expectedRevision,
              reason:
                op.reason ?? `Consolidated by Auto Dream (${input.runId})`,
              context,
            })
          : updateWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: existing.id,
              expectedRevision: op.expectedRevision,
              patch:
                op.op === 'supersede'
                  ? { status: 'superseded' }
                  : {
                      kind: op.kind ?? existing.kind,
                      title: op.title !== undefined ? op.title : existing.title,
                      content: op.content ?? existing.content,
                      importance:
                        op.importance !== undefined
                          ? op.importance
                          : existing.importance,
                      expiresAt:
                        op.expiresAt !== undefined
                          ? op.expiresAt
                          : existing.expiresAt,
                    },
              context,
            });
      counts[
        op.op === 'forget'
          ? 'forgotten'
          : op.op === 'supersede'
            ? 'superseded'
            : 'updated'
      ] += 1;
      undoRecords.push({
        op: op.op,
        itemId: item.id,
        afterRevision: item.revision,
        before: snapshotItem(existing),
      });
    }
    return { ...counts, undoRecords };
  });
}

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
  if (!run)
    throw new MemoryDreamServiceError('not_found', 'Dream run not found');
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
          } else if (
            rec.before &&
            (rec.op === 'update' || rec.op === 'supersede')
          ) {
            updateWorkspaceMemoryItem({
              workspaceJid: input.workspaceJid,
              itemId: rec.itemId,
              expectedRevision: rec.afterRevision,
              patch: { ...rec.before },
              context,
            });
          } else if (rec.before && rec.op === 'forget') {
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
