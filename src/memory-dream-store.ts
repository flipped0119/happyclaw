/**
 * Durable state, atomic lease locks, run journal and read-only session signal
 * queries for Workspace Memory Auto Dream (periodic consolidation).
 *
 * Tables are created idempotently with `CREATE TABLE IF NOT EXISTS` so adding
 * Auto Dream does not require bumping CURRENT_SCHEMA_VERSION.
 */
import crypto from 'node:crypto';
import { keyPrefixRange } from './sql-key-prefix.js';
import type {
  WorkspaceMemoryKind,
  WorkspaceMemoryStatus,
} from './memory-store.js';

interface SqliteRunResult {
  changes: number;
}

interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction<T extends (...args: never[]) => unknown>(fn: T): T;
}

let database: SqliteDatabase | null = null;

export type MemoryDreamMode = 'auto' | 'propose';

export type MemoryDreamTrigger = 'scheduled' | 'manual' | 'dry_run';

export type MemoryDreamRunStatus =
  | 'running'
  | 'changed'
  | 'no_change'
  | 'blocked'
  | 'failed'
  | 'dry_run';

export type MemoryDreamUndoState =
  | 'none'
  | 'available'
  | 'undone'
  | 'conflict'
  | 'expired';

export interface MemoryDreamConfig {
  enabled: boolean;
  mode: MemoryDreamMode;
  minHours: number;
  minSessions: number;
}

export const DEFAULT_MEMORY_DREAM_CONFIG: Readonly<MemoryDreamConfig> = {
  enabled: true,
  mode: 'propose',
  minHours: 24,
  minSessions: 5,
};

/**
 * Resolve default Auto Dream settings for workspaces without a persisted row.
 * Existing workspaces with rows in `workspace_memory_dream_state` always keep
 * their saved settings unchanged.
 *
 * Admin environment overrides:
 * - `HAPPYCLAW_MEMORY_DREAM_DEFAULT_ENABLED`: `false`/`0`/`no` makes Auto Dream
 *   opt-in per workspace (default `true`).
 * - `HAPPYCLAW_MEMORY_DREAM_DEFAULT_MODE`: `auto` or `propose` (default
 *   `propose`, so new workspaces review proposals instead of auto-mutating).
 */
export function resolveDefaultMemoryDreamConfig(): MemoryDreamConfig {
  const rawEnabled =
    process.env.HAPPYCLAW_MEMORY_DREAM_DEFAULT_ENABLED?.trim().toLowerCase();
  const enabled =
    rawEnabled === '0' || rawEnabled === 'false' || rawEnabled === 'no'
      ? false
      : rawEnabled === '1' || rawEnabled === 'true' || rawEnabled === 'yes'
        ? true
        : DEFAULT_MEMORY_DREAM_CONFIG.enabled;

  const rawMode =
    process.env.HAPPYCLAW_MEMORY_DREAM_DEFAULT_MODE?.trim().toLowerCase();
  const mode: MemoryDreamMode =
    rawMode === 'auto'
      ? 'auto'
      : rawMode === 'propose'
        ? 'propose'
        : DEFAULT_MEMORY_DREAM_CONFIG.mode;

  return {
    enabled,
    mode,
    minHours: DEFAULT_MEMORY_DREAM_CONFIG.minHours,
    minSessions: DEFAULT_MEMORY_DREAM_CONFIG.minSessions,
  };
}

/** Max runs retained per workspace in the dream history journal. */
export const MEMORY_DREAM_HISTORY_LIMIT = 30;
/** Lease lock TTL to recover cleanly if a process crashes mid-dream. */
export const MEMORY_DREAM_LOCK_TTL_MS = 15 * 60 * 1000;
/** How long an applied dream batch remains eligible for one-click undo. */
export const MEMORY_DREAM_UNDO_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

export interface MemoryDreamState {
  workspaceJid: string;
  enabled: boolean;
  mode: MemoryDreamMode;
  minHours: number;
  minSessions: number;
  lastConsolidatedAt: string | null;
  lastMessageTimestamp: string | null;
  lastStoreRevision: number;
  lastStatus: Exclude<MemoryDreamRunStatus, 'running' | 'dry_run'> | null;
  lastReason: string | null;
  lastRunId: string | null;
  lockedAt: string | null;
  lockOwner: string | null;
  updatedAt: string;
}

export interface MemoryDreamEvidenceQuote {
  messageId: string;
  quote: string;
}

export interface MemoryDreamPlannedOperation {
  op: 'create' | 'update' | 'supersede' | 'forget';
  itemId?: string;
  expectedRevision?: number;
  kind?: WorkspaceMemoryKind;
  title?: string | null;
  content?: string;
  canonicalKey?: string | null;
  importance?: number;
  expiresAt?: string | null;
  reason?: string;
  sourceMessageIds?: string[];
  evidence?: MemoryDreamEvidenceQuote[];
  /** Human-readable snapshot of the item before the change (for preview/diff). */
  beforeTitle?: string | null;
  beforeContent?: string | null;
  beforeKind?: WorkspaceMemoryKind | null;
  beforeImportance?: number | null;
}

export interface MemoryDreamItemSnapshot {
  kind: WorkspaceMemoryKind;
  title: string | null;
  content: string;
  canonicalKey: string | null;
  status: Exclude<WorkspaceMemoryStatus, 'deleted'>;
  importance: number;
  confidence: number;
  validFrom: string | null;
  validUntil: string | null;
  expiresAt: string | null;
}

export interface MemoryDreamUndoRecord {
  op: 'create' | 'update' | 'supersede' | 'forget';
  itemId: string;
  afterRevision: number;
  before: MemoryDreamItemSnapshot | null;
}

export interface MemoryDreamRunStats {
  activeBefore: number;
  activeAfter: number;
  sessionsScanned: number;
  messagesInspected: number;
  created: number;
  updated: number;
  superseded: number;
  forgotten: number;
  proposed: number;
  droppedInvalid: number;
  droppedUnverified: number;
  circuitBroken: boolean;
}

export interface MemoryDreamRunRecord {
  id: string;
  workspaceJid: string;
  trigger: MemoryDreamTrigger;
  status: MemoryDreamRunStatus;
  reason: string | null;
  model: string | null;
  startedAt: string;
  finishedAt: string | null;
  summary: string | null;
  stats: MemoryDreamRunStats | null;
  operations: MemoryDreamPlannedOperation[];
  undoRecords: MemoryDreamUndoRecord[];
  undoState: MemoryDreamUndoState;
  undoneAt: string | null;
}

export interface RecentWorkspaceMessageRow {
  id: string;
  chatJid: string;
  sessionId: string;
  sourceJid: string | null;
  sender: string;
  senderName: string | null;
  content: string;
  timestamp: string;
  sourceKind: string | null;
}

export interface RecentWorkspaceSessionSummary {
  sessionId: string;
  chatJid: string;
  name: string | null;
  messageCount: number;
  firstMessageAt: string;
  lastMessageAt: string;
  latestExcerpt: string;
}

function requireDatabase(): SqliteDatabase {
  if (!database) {
    throw new Error('Memory dream store is not initialized');
  }
  return database;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function initMemoryDreamStore(db: SqliteDatabase | null): void {
  database = db;
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_memory_dream_state (
      workspace_jid TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      mode TEXT NOT NULL DEFAULT 'propose' CHECK (mode IN ('auto', 'propose')),
      min_hours INTEGER NOT NULL DEFAULT 24 CHECK (min_hours >= 1 AND min_hours <= 720),
      min_sessions INTEGER NOT NULL DEFAULT 5 CHECK (min_sessions >= 1 AND min_sessions <= 100),
      last_consolidated_at TEXT,
      last_message_timestamp TEXT,
      last_store_revision INTEGER NOT NULL DEFAULT 0,
      last_status TEXT,
      last_reason TEXT,
      last_run_id TEXT,
      locked_at TEXT,
      lock_owner TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS workspace_memory_dream_runs (
      id TEXT PRIMARY KEY,
      workspace_jid TEXT NOT NULL,
      trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual', 'dry_run')),
      status TEXT NOT NULL CHECK (status IN ('running', 'changed', 'no_change', 'blocked', 'failed', 'dry_run')),
      reason TEXT,
      model TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      summary TEXT,
      stats_json TEXT,
      operations_json TEXT,
      undo_records_json TEXT,
      undo_state TEXT NOT NULL DEFAULT 'none'
        CHECK (undo_state IN ('none', 'available', 'undone', 'conflict', 'expired')),
      undone_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_workspace_memory_dream_runs_ws_started
      ON workspace_memory_dream_runs(workspace_jid, started_at DESC, id DESC);
  `);
}

export function deleteWorkspaceMemoryDreamData(workspaceJid: string): void {
  if (!database) return;
  database
    .prepare(`DELETE FROM workspace_memory_dream_runs WHERE workspace_jid = ?`)
    .run(workspaceJid);
  database
    .prepare(`DELETE FROM workspace_memory_dream_state WHERE workspace_jid = ?`)
    .run(workspaceJid);
}

interface StateRow {
  workspace_jid: string;
  enabled: number;
  mode: MemoryDreamMode;
  min_hours: number;
  min_sessions: number;
  last_consolidated_at: string | null;
  last_message_timestamp: string | null;
  last_store_revision: number;
  last_status: Exclude<MemoryDreamRunStatus, 'running' | 'dry_run'> | null;
  last_reason: string | null;
  last_run_id: string | null;
  locked_at: string | null;
  lock_owner: string | null;
  updated_at: string;
}

function mapState(row: StateRow): MemoryDreamState {
  return {
    workspaceJid: row.workspace_jid,
    enabled: Number(row.enabled) !== 0,
    mode: row.mode === 'propose' ? 'propose' : 'auto',
    minHours: Number(row.min_hours) || DEFAULT_MEMORY_DREAM_CONFIG.minHours,
    minSessions:
      Number(row.min_sessions) || DEFAULT_MEMORY_DREAM_CONFIG.minSessions,
    lastConsolidatedAt: row.last_consolidated_at,
    lastMessageTimestamp: row.last_message_timestamp,
    lastStoreRevision: Number(row.last_store_revision) || 0,
    lastStatus: row.last_status,
    lastReason: row.last_reason,
    lastRunId: row.last_run_id,
    lockedAt: row.locked_at,
    lockOwner: row.lock_owner,
    updatedAt: row.updated_at,
  };
}

function defaultState(workspaceJid: string, at: string): MemoryDreamState {
  const defaults = resolveDefaultMemoryDreamConfig();
  return {
    workspaceJid,
    enabled: defaults.enabled,
    mode: defaults.mode,
    minHours: defaults.minHours,
    minSessions: defaults.minSessions,
    lastConsolidatedAt: null,
    lastMessageTimestamp: null,
    lastStoreRevision: 0,
    lastStatus: null,
    lastReason: null,
    lastRunId: null,
    lockedAt: null,
    lockOwner: null,
    updatedAt: at,
  };
}

export function getMemoryDreamState(workspaceJid: string): MemoryDreamState {
  const db = requireDatabase();
  const row = db
    .prepare(
      `SELECT * FROM workspace_memory_dream_state WHERE workspace_jid = ?`,
    )
    .get(workspaceJid) as StateRow | undefined;
  return row ? mapState(row) : defaultState(workspaceJid, nowIso());
}

export function ensureMemoryDreamState(workspaceJid: string): MemoryDreamState {
  const db = requireDatabase();
  const at = nowIso();
  const defaults = resolveDefaultMemoryDreamConfig();
  db.prepare(
    `INSERT OR IGNORE INTO workspace_memory_dream_state (
      workspace_jid, enabled, mode, min_hours, min_sessions,
      last_store_revision, updated_at
    ) VALUES (?, ?, ?, ?, ?, 0, ?)`,
  ).run(
    workspaceJid,
    defaults.enabled ? 1 : 0,
    defaults.mode,
    defaults.minHours,
    defaults.minSessions,
    at,
  );
  return getMemoryDreamState(workspaceJid);
}

export function updateMemoryDreamConfig(
  workspaceJid: string,
  patch: Partial<MemoryDreamConfig>,
): MemoryDreamState {
  const db = requireDatabase();
  const current = ensureMemoryDreamState(workspaceJid);
  const next: MemoryDreamConfig = {
    enabled: patch.enabled ?? current.enabled,
    mode: patch.mode ?? current.mode,
    minHours: patch.minHours ?? current.minHours,
    minSessions: patch.minSessions ?? current.minSessions,
  };
  const at = nowIso();
  db.prepare(
    `UPDATE workspace_memory_dream_state
     SET enabled = ?, mode = ?, min_hours = ?, min_sessions = ?, updated_at = ?
     WHERE workspace_jid = ?`,
  ).run(
    next.enabled ? 1 : 0,
    next.mode,
    next.minHours,
    next.minSessions,
    at,
    workspaceJid,
  );
  return getMemoryDreamState(workspaceJid);
}

/**
 * Atomic compare-and-swap lease lock for a workspace dream pass.
 * Reclaims a stale lock older than `lockTtlMs` to survive process crashes.
 */
export function tryAcquireMemoryDreamLock(
  workspaceJid: string,
  lockOwner: string,
  now: Date = new Date(),
  lockTtlMs: number = MEMORY_DREAM_LOCK_TTL_MS,
): boolean {
  const db = requireDatabase();
  ensureMemoryDreamState(workspaceJid);
  const at = now.toISOString();
  const staleBefore = new Date(now.getTime() - lockTtlMs).toISOString();
  const res = db
    .prepare(
      `UPDATE workspace_memory_dream_state
       SET locked_at = ?, lock_owner = ?, updated_at = ?
       WHERE workspace_jid = ?
         AND (locked_at IS NULL OR locked_at < ?)`,
    )
    .run(at, lockOwner, at, workspaceJid, staleBefore);
  return res.changes === 1;
}

export function releaseMemoryDreamLock(
  workspaceJid: string,
  lockOwner: string,
): void {
  const db = requireDatabase();
  const at = nowIso();
  db.prepare(
    `UPDATE workspace_memory_dream_state
     SET locked_at = NULL, lock_owner = NULL, updated_at = ?
     WHERE workspace_jid = ? AND lock_owner = ?`,
  ).run(at, workspaceJid, lockOwner);
}

/**
 * Record the terminal outcome of a dream pass.
 * Only advances watermarks (`lastConsolidatedAt`, `lastMessageTimestamp`,
 * `lastStoreRevision`) when `advanceWatermark` is true (never on failure or
 * circuit-breaker block, so the workspace retries cleanly on a later pass).
 */
export function recordMemoryDreamOutcome(input: {
  workspaceJid: string;
  runId: string;
  status: Exclude<MemoryDreamRunStatus, 'running' | 'dry_run'>;
  reason?: string | null;
  advanceWatermark: boolean;
  consolidatedAt?: string;
  lastMessageTimestamp?: string | null;
  lastStoreRevision?: number;
}): MemoryDreamState {
  const db = requireDatabase();
  const current = ensureMemoryDreamState(input.workspaceJid);
  const at = input.consolidatedAt ?? nowIso();
  const nextConsolidatedAt = input.advanceWatermark
    ? at
    : current.lastConsolidatedAt;
  const nextMsgTs = input.advanceWatermark
    ? (input.lastMessageTimestamp ?? current.lastMessageTimestamp)
    : current.lastMessageTimestamp;
  const nextStoreRev = input.advanceWatermark
    ? (input.lastStoreRevision ?? current.lastStoreRevision)
    : current.lastStoreRevision;
  db.prepare(
    `UPDATE workspace_memory_dream_state
     SET last_consolidated_at = ?,
         last_message_timestamp = ?,
         last_store_revision = ?,
         last_status = ?,
         last_reason = ?,
         last_run_id = ?,
         updated_at = ?
     WHERE workspace_jid = ?`,
  ).run(
    nextConsolidatedAt,
    nextMsgTs,
    nextStoreRev,
    input.status,
    input.reason ?? null,
    input.runId,
    at,
    input.workspaceJid,
  );
  return getMemoryDreamState(input.workspaceJid);
}

interface RunRow {
  id: string;
  workspace_jid: string;
  trigger: MemoryDreamTrigger;
  status: MemoryDreamRunStatus;
  reason: string | null;
  model: string | null;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  stats_json: string | null;
  operations_json: string | null;
  undo_records_json: string | null;
  undo_state: MemoryDreamUndoState;
  undone_at: string | null;
}

function parseJsonSafe<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapRun(row: RunRow, nowMs: number = Date.now()): MemoryDreamRunRecord {
  let undoState = row.undo_state;
  if (
    undoState === 'available' &&
    row.finished_at &&
    nowMs - Date.parse(row.finished_at) > MEMORY_DREAM_UNDO_WINDOW_MS
  ) {
    undoState = 'expired';
  }
  return {
    id: row.id,
    workspaceJid: row.workspace_jid,
    trigger: row.trigger,
    status: row.status,
    reason: row.reason,
    model: row.model,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    summary: row.summary,
    stats: parseJsonSafe<MemoryDreamRunStats | null>(row.stats_json, null),
    operations: parseJsonSafe<MemoryDreamPlannedOperation[]>(
      row.operations_json,
      [],
    ),
    undoRecords: parseJsonSafe<MemoryDreamUndoRecord[]>(
      row.undo_records_json,
      [],
    ),
    undoState,
    undoneAt: row.undone_at,
  };
}

export function createMemoryDreamRun(input: {
  workspaceJid: string;
  trigger: MemoryDreamTrigger;
  model?: string | null;
  startedAt?: string;
}): MemoryDreamRunRecord {
  const db = requireDatabase();
  const id = `wmd_${crypto.randomUUID()}`;
  const startedAt = input.startedAt ?? nowIso();
  db.prepare(
    `INSERT INTO workspace_memory_dream_runs (
      id, workspace_jid, trigger, status, model, started_at, undo_state
    ) VALUES (?, ?, ?, 'running', ?, ?, 'none')`,
  ).run(id, input.workspaceJid, input.trigger, input.model ?? null, startedAt);
  pruneOldMemoryDreamRuns(input.workspaceJid);
  return getMemoryDreamRun(input.workspaceJid, id)!;
}

export function completeMemoryDreamRun(input: {
  workspaceJid: string;
  runId: string;
  status: Exclude<MemoryDreamRunStatus, 'running'>;
  reason?: string | null;
  model?: string | null;
  summary?: string | null;
  stats?: MemoryDreamRunStats | null;
  operations?: MemoryDreamPlannedOperation[];
  undoRecords?: MemoryDreamUndoRecord[];
  undoState?: MemoryDreamUndoState;
  finishedAt?: string;
}): MemoryDreamRunRecord {
  const db = requireDatabase();
  const finishedAt = input.finishedAt ?? nowIso();
  const undoState =
    input.undoState ??
    (input.undoRecords && input.undoRecords.length > 0 ? 'available' : 'none');
  db.prepare(
    `UPDATE workspace_memory_dream_runs
     SET status = ?,
         reason = ?,
         model = COALESCE(?, model),
         finished_at = ?,
         summary = ?,
         stats_json = ?,
         operations_json = ?,
         undo_records_json = ?,
         undo_state = ?
     WHERE workspace_jid = ? AND id = ?`,
  ).run(
    input.status,
    input.reason ?? null,
    input.model ?? null,
    finishedAt,
    input.summary ?? null,
    input.stats ? JSON.stringify(input.stats) : null,
    JSON.stringify(input.operations ?? []),
    JSON.stringify(input.undoRecords ?? []),
    undoState,
    input.workspaceJid,
    input.runId,
  );
  return getMemoryDreamRun(input.workspaceJid, input.runId)!;
}

export function updateMemoryDreamRunUndoState(input: {
  workspaceJid: string;
  runId: string;
  undoState: MemoryDreamUndoState;
  undoneAt?: string | null;
}): MemoryDreamRunRecord | null {
  const db = requireDatabase();
  db.prepare(
    `UPDATE workspace_memory_dream_runs
     SET undo_state = ?, undone_at = ?
     WHERE workspace_jid = ? AND id = ?`,
  ).run(
    input.undoState,
    input.undoneAt ?? null,
    input.workspaceJid,
    input.runId,
  );
  return getMemoryDreamRun(input.workspaceJid, input.runId);
}

export function getMemoryDreamRun(
  workspaceJid: string,
  runId: string,
): MemoryDreamRunRecord | null {
  const db = requireDatabase();
  const row = db
    .prepare(
      `SELECT * FROM workspace_memory_dream_runs
       WHERE workspace_jid = ? AND id = ?`,
    )
    .get(workspaceJid, runId) as RunRow | undefined;
  return row ? mapRun(row) : null;
}

export function listMemoryDreamRuns(
  workspaceJid: string,
  limit = 15,
): MemoryDreamRunRecord[] {
  const db = requireDatabase();
  const bounded = Math.max(1, Math.min(limit, MEMORY_DREAM_HISTORY_LIMIT));
  const rows = db
    .prepare(
      `SELECT * FROM workspace_memory_dream_runs
       WHERE workspace_jid = ?
       ORDER BY started_at DESC, id DESC
       LIMIT ?`,
    )
    .all(workspaceJid, bounded) as RunRow[];
  const nowMs = Date.now();
  return rows.map((row) => mapRun(row, nowMs));
}

function pruneOldMemoryDreamRuns(workspaceJid: string): void {
  const db = requireDatabase();
  db.prepare(
    `DELETE FROM workspace_memory_dream_runs
     WHERE workspace_jid = ?
       AND id NOT IN (
         SELECT id FROM workspace_memory_dream_runs
         WHERE workspace_jid = ?
         ORDER BY started_at DESC, id DESC
         LIMIT ?
       )`,
  ).run(workspaceJid, workspaceJid, MEMORY_DREAM_HISTORY_LIMIT);
}

/**
 * Startup & scheduler settlement (borrowed from Persona memorydream):
 * Marks interrupted `running` runs from a prior crashed process as `failed`
 * (`reason='interrupted'`) and clears expired locks without advancing watermarks.
 */
export function recoverStaleMemoryDreamRuns(
  now: Date = new Date(),
  staleMs: number = 0,
): { recoveredRuns: number; clearedLocks: number } {
  const db = requireDatabase();
  const at = now.toISOString();
  const cutoff =
    staleMs > 0 ? new Date(now.getTime() - staleMs).toISOString() : at;
  return db.transaction(() => {
    const runs = db
      .prepare(
        `UPDATE workspace_memory_dream_runs
         SET status = 'failed',
             reason = 'interrupted',
             finished_at = ?
         WHERE status = 'running' AND started_at <= ?`,
      )
      .run(at, cutoff).changes;
    const locks = db
      .prepare(
        `UPDATE workspace_memory_dream_state
         SET locked_at = NULL, lock_owner = NULL, updated_at = ?
         WHERE locked_at IS NOT NULL AND locked_at <= ?`,
      )
      .run(at, cutoff).changes;
    return { recoveredRuns: runs, clearedLocks: locks };
  })();
}

/**
 * List active workspaces ordered by oldest consolidation / attempt first so
 * scheduled passes rotate fairly across all workspaces and failing/blocked
 * workspaces cannot permanently starve healthy ones.
 */
export function listActiveWorkspaceJidsForDream(): string[] {
  const db = requireDatabase();
  const defaultEnabled = resolveDefaultMemoryDreamConfig().enabled ? 1 : 0;
  const rows = db
    .prepare(
      `SELECT w.jid
       FROM workspaces w
       LEFT JOIN workspace_memory_dream_state d ON d.workspace_jid = w.jid
       WHERE w.status = 'active'
         AND COALESCE(d.enabled, ?) = 1
       ORDER BY
         CASE
           WHEN d.last_status IN ('failed', 'blocked') THEN d.updated_at
           ELSE COALESCE(d.last_consolidated_at, '')
         END ASC,
         w.updated_at DESC,
         w.jid ASC`,
    )
    .all(defaultEnabled) as Array<{ jid: string }>;
  return rows.map((row) => row.jid);
}

/**
 * Read human-sent (non-bot, non-automation, non-work-item) messages inside a
 * workspace since `sinceTimestamp` (exclusive). Supports pagination (`offset`)
 * and chronological (`asc`, for incremental watermark catch-up) or reverse
 * (`desc`, for initial bootstrap) ordering. Caller filters further with
 * `isWorkspaceOwnerInput` so non-owner group messages never enter Auto Dream.
 */
export function listWorkspaceHumanMessagesSince(input: {
  workspaceJid: string;
  sinceTimestamp: string | null;
  limit: number;
  offset?: number;
  order?: 'asc' | 'desc';
  sessionId?: string | null;
}): RecentWorkspaceMessageRow[] {
  const db = requireDatabase();
  const range = keyPrefixRange(`${input.workspaceJid}#agent:`);
  const clauses: string[] = [
    `is_from_me = 0`,
    `(source_kind IS NULL OR source_kind NOT IN ('automation_prompt', 'work_item_input', 'system'))`,
    `LENGTH(TRIM(COALESCE(content, ''))) > 0`,
  ];
  const params: unknown[] = [];

  if (input.sessionId) {
    if (input.sessionId === input.workspaceJid) {
      clauses.push(`chat_jid = ?`);
      params.push(input.workspaceJid);
    } else {
      clauses.push(`chat_jid = ?`);
      params.push(`${input.workspaceJid}#agent:${input.sessionId}`);
    }
  } else {
    clauses.push(`(chat_jid = ? OR (chat_jid >= ? AND chat_jid < ?))`);
    params.push(input.workspaceJid, range.from, range.to);
  }

  if (input.sinceTimestamp) {
    clauses.push(`timestamp > ?`);
    params.push(input.sinceTimestamp);
  }
  const direction = input.order === 'asc' ? 'ASC' : 'DESC';
  const limit = Math.max(1, Math.min(input.limit, 1000));
  const offset = Math.max(0, input.offset ?? 0);
  params.push(limit, offset);

  const rows = db
    .prepare(
      `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, source_kind
       FROM messages
       WHERE ${clauses.join(' AND ')}
       ORDER BY timestamp ${direction}, id ${direction}
       LIMIT ? OFFSET ?`,
    )
    .all(...params) as Array<{
    id: string;
    chat_jid: string;
    source_jid: string | null;
    sender: string;
    sender_name: string | null;
    content: string;
    timestamp: string;
    source_kind: string | null;
  }>;

  const prefix = `${input.workspaceJid}#agent:`;
  return rows.map((row) => ({
    id: row.id,
    chatJid: row.chat_jid,
    sessionId: row.chat_jid.startsWith(prefix)
      ? row.chat_jid.slice(prefix.length)
      : row.chat_jid,
    sourceJid: row.source_jid,
    sender: row.sender,
    senderName: row.sender_name,
    content: row.content,
    timestamp: row.timestamp,
    sourceKind: row.source_kind,
  }));
}

export function getWorkspaceSessionNames(
  workspaceJid: string,
): Map<string, string> {
  const db = requireDatabase();
  const rows = db
    .prepare(`SELECT id, name FROM agents WHERE chat_jid = ?`)
    .all(workspaceJid) as Array<{ id: string; name: string | null }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    if (row.name) map.set(row.id, row.name);
  }
  return map;
}
