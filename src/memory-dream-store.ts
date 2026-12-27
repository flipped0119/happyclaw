/**
 * Durable state, atomic lease locks, run journal and read-only session signal
 * queries for Workspace Memory Auto Dream (schema v95).
 */
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { keyPrefixRange } from './sql-key-prefix.js';
import { ensureColumn } from './sqlite-columns.js';
import type {
  WorkspaceMemoryKind,
  WorkspaceMemoryStatus,
} from './memory-store.js';

let database: Database.Database | null = null;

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
  modelConfigId: string | null;
  model: string | null;
}

/** Opt-in by default (`enabled: false`, `mode: 'propose'`) so new workspaces
 * have zero silent background token spend or automatic mutations. */
export const DEFAULT_MEMORY_DREAM_CONFIG: Readonly<MemoryDreamConfig> = {
  enabled: false,
  mode: 'propose',
  minHours: 24,
  minSessions: 5,
  modelConfigId: null,
  model: null,
};

/** Resolve default settings for workspaces without a persisted row (existing
 * persisted rows always retain their saved settings unchanged). */
export function resolveDefaultMemoryDreamConfig(): MemoryDreamConfig {
  const rawEn =
    process.env.HAPPYCLAW_MEMORY_DREAM_DEFAULT_ENABLED?.trim().toLowerCase();
  const enabled =
    rawEn === '1' || rawEn === 'true' || rawEn === 'yes'
      ? true
      : rawEn === '0' || rawEn === 'false' || rawEn === 'no'
        ? false
        : DEFAULT_MEMORY_DREAM_CONFIG.enabled;
  const rawMode =
    process.env.HAPPYCLAW_MEMORY_DREAM_DEFAULT_MODE?.trim().toLowerCase();
  const mode: MemoryDreamMode =
    rawMode === 'auto' || rawMode === 'propose'
      ? rawMode
      : DEFAULT_MEMORY_DREAM_CONFIG.mode;
  return { ...DEFAULT_MEMORY_DREAM_CONFIG, enabled, mode };
}

export const MEMORY_DREAM_HISTORY_LIMIT = 30;
export const MEMORY_DREAM_LOCK_TTL_MS = 15 * 60 * 1000;
export const MEMORY_DREAM_UNDO_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

export interface MemoryDreamState extends MemoryDreamConfig {
  workspaceJid: string;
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

const nowIso = () => new Date().toISOString();

function requireDb(): Database.Database {
  if (!database) throw new Error('Memory dream store is not initialized');
  return database;
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function initMemoryDreamStore(db: Database.Database | null): void {
  database = db;
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_memory_dream_state (
      workspace_jid TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      mode TEXT NOT NULL DEFAULT 'propose' CHECK (mode IN ('auto', 'propose')),
      min_hours INTEGER NOT NULL DEFAULT 24 CHECK (min_hours >= 1 AND min_hours <= 720),
      min_sessions INTEGER NOT NULL DEFAULT 5 CHECK (min_sessions >= 1 AND min_sessions <= 100),
      model_config_id TEXT,
      model TEXT,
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
  // Idempotent upgrade for pre-v95 installations that already created the table.
  ensureColumn(db, 'workspace_memory_dream_state', 'model_config_id', 'TEXT');
  ensureColumn(db, 'workspace_memory_dream_state', 'model', 'TEXT');
}

export function deleteWorkspaceMemoryDreamData(workspaceJid: string): void {
  if (!database) return;
  database
    .prepare('DELETE FROM workspace_memory_dream_runs WHERE workspace_jid = ?')
    .run(workspaceJid);
  database
    .prepare('DELETE FROM workspace_memory_dream_state WHERE workspace_jid = ?')
    .run(workspaceJid);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mapState = (r: Record<string, any>): MemoryDreamState => ({
  workspaceJid: r.workspace_jid,
  enabled: Number(r.enabled) !== 0,
  mode: r.mode === 'auto' ? 'auto' : 'propose',
  minHours: Number(r.min_hours) || DEFAULT_MEMORY_DREAM_CONFIG.minHours,
  minSessions:
    Number(r.min_sessions) || DEFAULT_MEMORY_DREAM_CONFIG.minSessions,
  modelConfigId: r.model_config_id ?? null,
  model: r.model ?? null,
  lastConsolidatedAt: r.last_consolidated_at,
  lastMessageTimestamp: r.last_message_timestamp,
  lastStoreRevision: Number(r.last_store_revision) || 0,
  lastStatus: r.last_status,
  lastReason: r.last_reason,
  lastRunId: r.last_run_id,
  lockedAt: r.locked_at,
  lockOwner: r.lock_owner,
  updatedAt: r.updated_at,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapRun(
  r: Record<string, any>,
  nowMs = Date.now(),
): MemoryDreamRunRecord {
  const expired =
    r.undo_state === 'available' &&
    Boolean(r.finished_at) &&
    nowMs - Date.parse(r.finished_at) > MEMORY_DREAM_UNDO_WINDOW_MS;
  return {
    id: r.id,
    workspaceJid: r.workspace_jid,
    trigger: r.trigger,
    status: r.status,
    reason: r.reason,
    model: r.model,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    summary: r.summary,
    stats: parseJson<MemoryDreamRunStats | null>(r.stats_json, null),
    operations: parseJson<MemoryDreamPlannedOperation[]>(r.operations_json, []),
    undoRecords: parseJson<MemoryDreamUndoRecord[]>(r.undo_records_json, []),
    undoState: expired ? 'expired' : r.undo_state,
    undoneAt: r.undone_at,
  };
}

export function getMemoryDreamState(workspaceJid: string): MemoryDreamState {
  const row = requireDb()
    .prepare(
      'SELECT * FROM workspace_memory_dream_state WHERE workspace_jid = ?',
    )
    .get(workspaceJid) as Record<string, unknown> | undefined;
  return row
    ? mapState(row)
    : {
        workspaceJid,
        ...resolveDefaultMemoryDreamConfig(),
        lastConsolidatedAt: null,
        lastMessageTimestamp: null,
        lastStoreRevision: 0,
        lastStatus: null,
        lastReason: null,
        lastRunId: null,
        lockedAt: null,
        lockOwner: null,
        updatedAt: nowIso(),
      };
}

export function ensureMemoryDreamState(workspaceJid: string): MemoryDreamState {
  const d = resolveDefaultMemoryDreamConfig();
  requireDb()
    .prepare(
      `INSERT OR IGNORE INTO workspace_memory_dream_state (
        workspace_jid, enabled, mode, min_hours, min_sessions,
        model_config_id, model, last_store_revision, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      workspaceJid,
      d.enabled ? 1 : 0,
      d.mode,
      d.minHours,
      d.minSessions,
      d.modelConfigId,
      d.model,
      nowIso(),
    );
  return getMemoryDreamState(workspaceJid);
}

export function updateMemoryDreamConfig(
  workspaceJid: string,
  patch: Partial<MemoryDreamConfig>,
): MemoryDreamState {
  const cur = ensureMemoryDreamState(workspaceJid);
  requireDb()
    .prepare(
      `UPDATE workspace_memory_dream_state
       SET enabled = ?, mode = ?, min_hours = ?, min_sessions = ?,
           model_config_id = ?, model = ?, updated_at = ?
       WHERE workspace_jid = ?`,
    )
    .run(
      (patch.enabled ?? cur.enabled) ? 1 : 0,
      patch.mode ?? cur.mode,
      patch.minHours ?? cur.minHours,
      patch.minSessions ?? cur.minSessions,
      patch.modelConfigId !== undefined
        ? patch.modelConfigId
        : cur.modelConfigId,
      patch.model !== undefined ? patch.model : cur.model,
      nowIso(),
      workspaceJid,
    );
  return getMemoryDreamState(workspaceJid);
}

/** Atomic compare-and-swap lease lock (reclaims locks older than `lockTtlMs`). */
export function tryAcquireMemoryDreamLock(
  workspaceJid: string,
  lockOwner: string,
  now = new Date(),
  lockTtlMs = MEMORY_DREAM_LOCK_TTL_MS,
): boolean {
  ensureMemoryDreamState(workspaceJid);
  const at = now.toISOString();
  const staleBefore = new Date(now.getTime() - lockTtlMs).toISOString();
  return (
    requireDb()
      .prepare(
        `UPDATE workspace_memory_dream_state
         SET locked_at = ?, lock_owner = ?, updated_at = ?
         WHERE workspace_jid = ? AND (locked_at IS NULL OR locked_at < ?)`,
      )
      .run(at, lockOwner, at, workspaceJid, staleBefore).changes === 1
  );
}

export function releaseMemoryDreamLock(
  workspaceJid: string,
  lockOwner: string,
): void {
  requireDb()
    .prepare(
      `UPDATE workspace_memory_dream_state
       SET locked_at = NULL, lock_owner = NULL, updated_at = ?
       WHERE workspace_jid = ? AND lock_owner = ?`,
    )
    .run(nowIso(), workspaceJid, lockOwner);
}

/** Record terminal outcome; only advances watermarks when `advanceWatermark` is true. */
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
  const cur = ensureMemoryDreamState(input.workspaceJid);
  const at = input.consolidatedAt ?? nowIso();
  requireDb()
    .prepare(
      `UPDATE workspace_memory_dream_state
       SET last_consolidated_at = ?, last_message_timestamp = ?,
           last_store_revision = ?, last_status = ?, last_reason = ?,
           last_run_id = ?, updated_at = ?
       WHERE workspace_jid = ?`,
    )
    .run(
      input.advanceWatermark ? at : cur.lastConsolidatedAt,
      input.advanceWatermark
        ? (input.lastMessageTimestamp ?? cur.lastMessageTimestamp)
        : cur.lastMessageTimestamp,
      input.advanceWatermark
        ? (input.lastStoreRevision ?? cur.lastStoreRevision)
        : cur.lastStoreRevision,
      input.status,
      input.reason ?? null,
      input.runId,
      at,
      input.workspaceJid,
    );
  return getMemoryDreamState(input.workspaceJid);
}

export function createMemoryDreamRun(input: {
  workspaceJid: string;
  trigger: MemoryDreamTrigger;
  model?: string | null;
  startedAt?: string;
}): MemoryDreamRunRecord {
  const db = requireDb();
  const id = `wmd_${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO workspace_memory_dream_runs (
      id, workspace_jid, trigger, status, model, started_at, undo_state
    ) VALUES (?, ?, ?, 'running', ?, ?, 'none')`,
  ).run(
    id,
    input.workspaceJid,
    input.trigger,
    input.model ?? null,
    input.startedAt ?? nowIso(),
  );
  db.prepare(
    `DELETE FROM workspace_memory_dream_runs
     WHERE workspace_jid = ? AND id NOT IN (
       SELECT id FROM workspace_memory_dream_runs
       WHERE workspace_jid = ? ORDER BY started_at DESC, id DESC LIMIT ?
     )`,
  ).run(input.workspaceJid, input.workspaceJid, MEMORY_DREAM_HISTORY_LIMIT);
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
  const undoState =
    input.undoState ??
    (input.undoRecords && input.undoRecords.length > 0 ? 'available' : 'none');
  requireDb()
    .prepare(
      `UPDATE workspace_memory_dream_runs
       SET status = ?, reason = ?, model = COALESCE(?, model), finished_at = ?,
           summary = ?, stats_json = ?, operations_json = ?,
           undo_records_json = ?, undo_state = ?
       WHERE workspace_jid = ? AND id = ?`,
    )
    .run(
      input.status,
      input.reason ?? null,
      input.model ?? null,
      input.finishedAt ?? nowIso(),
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
  requireDb()
    .prepare(
      `UPDATE workspace_memory_dream_runs SET undo_state = ?, undone_at = ?
       WHERE workspace_jid = ? AND id = ?`,
    )
    .run(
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
  const row = requireDb()
    .prepare(
      'SELECT * FROM workspace_memory_dream_runs WHERE workspace_jid = ? AND id = ?',
    )
    .get(workspaceJid, runId) as Record<string, unknown> | undefined;
  return row ? mapRun(row) : null;
}

export function listMemoryDreamRuns(
  workspaceJid: string,
  limit = 15,
): MemoryDreamRunRecord[] {
  const bounded = Math.max(1, Math.min(limit, MEMORY_DREAM_HISTORY_LIMIT));
  const rows = requireDb()
    .prepare(
      `SELECT * FROM workspace_memory_dream_runs
       WHERE workspace_jid = ? ORDER BY started_at DESC, id DESC LIMIT ?`,
    )
    .all(workspaceJid, bounded) as Array<Record<string, unknown>>;
  const nowMs = Date.now();
  return rows.map((r) => mapRun(r, nowMs));
}

/** Settle interrupted `running` runs and expired locks without advancing watermarks. */
export function recoverStaleMemoryDreamRuns(
  now = new Date(),
  staleMs = 0,
): { recoveredRuns: number; clearedLocks: number } {
  const db = requireDb();
  const at = now.toISOString();
  const cutoff =
    staleMs > 0 ? new Date(now.getTime() - staleMs).toISOString() : at;
  return db.transaction(() => ({
    recoveredRuns: db
      .prepare(
        `UPDATE workspace_memory_dream_runs
         SET status = 'failed', reason = 'interrupted', finished_at = ?
         WHERE status = 'running' AND started_at <= ?`,
      )
      .run(at, cutoff).changes,
    clearedLocks: db
      .prepare(
        `UPDATE workspace_memory_dream_state
         SET locked_at = NULL, lock_owner = NULL, updated_at = ?
         WHERE locked_at IS NOT NULL AND locked_at <= ?`,
      )
      .run(at, cutoff).changes,
  }))();
}

/** Active enabled workspaces ordered oldest-consolidated/attempted first. */
export function listActiveWorkspaceJidsForDream(): string[] {
  const defaultEn = resolveDefaultMemoryDreamConfig().enabled ? 1 : 0;
  return (
    requireDb()
      .prepare(
        `SELECT w.jid FROM workspaces w
         LEFT JOIN workspace_memory_dream_state d ON d.workspace_jid = w.jid
         WHERE w.status = 'active' AND COALESCE(d.enabled, ?) = 1
         ORDER BY
           CASE WHEN d.last_status IN ('failed', 'blocked') THEN d.updated_at
                ELSE COALESCE(d.last_consolidated_at, '') END ASC,
           w.updated_at DESC, w.jid ASC`,
      )
      .all(defaultEn) as Array<{ jid: string }>
  ).map((r) => r.jid);
}

/** Read human-sent messages inside a workspace since `sinceTimestamp` (exclusive). */
export function listWorkspaceHumanMessagesSince(input: {
  workspaceJid: string;
  sinceTimestamp: string | null;
  limit: number;
  offset?: number;
  order?: 'asc' | 'desc';
  sessionId?: string | null;
}): RecentWorkspaceMessageRow[] {
  const prefix = `${input.workspaceJid}#agent:`;
  const range = keyPrefixRange(prefix);
  const clauses = [
    'is_from_me = 0',
    `(source_kind IS NULL OR source_kind NOT IN ('automation_prompt', 'work_item_input', 'system'))`,
    `LENGTH(TRIM(COALESCE(content, ''))) > 0`,
  ];
  const params: unknown[] = [];
  if (input.sessionId) {
    clauses.push('chat_jid = ?');
    params.push(
      input.sessionId === input.workspaceJid
        ? input.workspaceJid
        : `${prefix}${input.sessionId}`,
    );
  } else {
    clauses.push('(chat_jid = ? OR (chat_jid >= ? AND chat_jid < ?))');
    params.push(input.workspaceJid, range.from, range.to);
  }
  if (input.sinceTimestamp) {
    clauses.push('timestamp > ?');
    params.push(input.sinceTimestamp);
  }
  const dir = input.order === 'asc' ? 'ASC' : 'DESC';
  params.push(
    Math.max(1, Math.min(input.limit, 1000)),
    Math.max(0, input.offset ?? 0),
  );
  const rows = requireDb()
    .prepare(
      `SELECT id, chat_jid, source_jid, sender, sender_name, content, timestamp, source_kind
       FROM messages WHERE ${clauses.join(' AND ')}
       ORDER BY timestamp ${dir}, id ${dir} LIMIT ? OFFSET ?`,
    )
    .all(...params) as Array<Record<string, string | null>>;
  return rows.map((r) => ({
    id: r.id!,
    chatJid: r.chat_jid!,
    sessionId: r.chat_jid!.startsWith(prefix)
      ? r.chat_jid!.slice(prefix.length)
      : r.chat_jid!,
    sourceJid: r.source_jid,
    sender: r.sender!,
    senderName: r.sender_name,
    content: r.content!,
    timestamp: r.timestamp!,
    sourceKind: r.source_kind,
  }));
}

export function getWorkspaceSessionNames(
  workspaceJid: string,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of requireDb()
    .prepare('SELECT id, name FROM agents WHERE chat_jid = ?')
    .all(workspaceJid) as Array<{ id: string; name: string | null }>) {
    if (r.name) map.set(r.id, r.name);
  }
  return map;
}
