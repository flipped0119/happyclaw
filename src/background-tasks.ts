import fs from 'fs';
import os from 'os';
import path from 'path';
import type { StreamEvent } from './stream-event.types.js';

export type BackgroundTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface PublicBackgroundTask {
  id: string;
  taskType: string;
  title: string;
  command?: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  hasOutputFile: boolean;
  lastToolName?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

interface InternalBackgroundTask extends PublicBackgroundTask {
  outputFile?: string;
}

export interface BackgroundTaskOutputTail {
  text: string;
  truncated: boolean;
  totalBytes: number;
  missing?: boolean;
  binary?: boolean;
}

const MAX_TASKS_PER_SESSION = 30;
const MAX_TRACKED_SESSIONS = 200;
const MAX_COMMAND_CHARS = 4000;
const MAX_SUMMARY_CHARS = 500;
const MAX_TITLE_CHARS = 200;
const DEFAULT_TAIL_BYTES = 65_536;

export const TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'killed',
  'stopped',
  'aborted',
]);

const sessionTasks = new Map<string, Map<string, InternalBackgroundTask>>();

function allowedOutputTempRoots(): string[] {
  const candidates = [os.tmpdir(), '/tmp', '/private/tmp'];
  const roots = new Set<string>();
  for (const dir of candidates) {
    try {
      roots.add(fs.realpathSync(dir));
    } catch {
      roots.add(path.resolve(dir));
    }
  }
  return [...roots];
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolveSafeTempOutputFile(filePath: string): string | null {
  if (!path.isAbsolute(filePath) || filePath.includes('\0')) return null;
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
  let real: string;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    return null;
  }
  const roots = allowedOutputTempRoots();
  if (!roots.some((root) => isPathInsideDir(real, root))) return null;
  return real;
}

function pruneTrackedSessions(): void {
  if (sessionTasks.size <= MAX_TRACKED_SESSIONS) return;
  for (const [jid, map] of sessionTasks) {
    if (sessionTasks.size <= MAX_TRACKED_SESSIONS) return;
    const hasRunning = [...map.values()].some((t) => t.status === 'running');
    if (!hasRunning) {
      sessionTasks.delete(jid);
    }
  }
}

function isRunning(status: BackgroundTaskStatus): boolean {
  return status === 'running';
}

function mapTerminalStatus(
  status: string | undefined,
): Exclude<BackgroundTaskStatus, 'running'> {
  if (status === 'completed') return 'completed';
  if (status === 'stopped' || status === 'killed') return 'stopped';
  return 'failed';
}

function toPublic(task: InternalBackgroundTask): PublicBackgroundTask {
  return {
    id: task.id,
    taskType: task.taskType,
    title: task.title,
    ...(task.command ? { command: task.command } : {}),
    status: task.status,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
    ...(task.summary ? { summary: task.summary } : {}),
    hasOutputFile: Boolean(task.outputFile),
    ...(task.lastToolName ? { lastToolName: task.lastToolName } : {}),
    ...(task.usage ? { usage: task.usage } : {}),
  };
}

function sortTasks(
  map: Map<string, InternalBackgroundTask>,
): PublicBackgroundTask[] {
  const running: InternalBackgroundTask[] = [];
  const ended: InternalBackgroundTask[] = [];
  for (const task of map.values()) {
    if (isRunning(task.status)) running.push(task);
    else ended.push(task);
  }
  running.sort((a, b) => a.startedAt - b.startedAt);
  ended.sort((a, b) => (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
  return [...running, ...ended].map(toPublic);
}

function pruneSessionMap(map: Map<string, InternalBackgroundTask>): void {
  if (map.size <= MAX_TASKS_PER_SESSION) return;
  const ended = [...map.values()]
    .filter((t) => !isRunning(t.status))
    .sort((a, b) => (a.endedAt ?? a.updatedAt) - (b.endedAt ?? b.updatedAt));
  for (const task of ended) {
    if (map.size <= MAX_TASKS_PER_SESSION) return;
    map.delete(task.id);
  }
  // If still above cap (extreme case: >30 running), drop oldest running.
  const remaining = [...map.values()].sort((a, b) => a.startedAt - b.startedAt);
  for (const task of remaining) {
    if (map.size <= MAX_TASKS_PER_SESSION) return;
    map.delete(task.id);
  }
}

function extractCommand(event: StreamEvent): string | undefined {
  const raw =
    event.toolInput &&
    typeof event.toolInput === 'object' &&
    typeof (event.toolInput as Record<string, unknown>).command === 'string'
      ? ((event.toolInput as Record<string, unknown>).command as string).trim()
      : '';
  return raw ? raw.slice(0, MAX_COMMAND_CHARS) : undefined;
}

function clip(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function defaultTitle(
  taskType: string,
  command: string | undefined,
  event: StreamEvent,
): string {
  const explicit = clip(
    event.taskDescription || event.workflowName || event.toolInputSummary,
    MAX_TITLE_CHARS,
  );
  if (explicit && explicit !== 'Task') return explicit;
  if (command) {
    const firstLine = command.split(/\r?\n/, 1)[0]?.trim();
    if (firstLine) return clip(firstLine, MAX_TITLE_CHARS) || '后台命令';
  }
  if (taskType === 'local_bash') return '后台命令';
  if (taskType === 'monitor' || taskType.startsWith('monitor_'))
    return '监视器';
  if (taskType === 'local_workflow') return '工作流';
  return '后台任务';
}

export function listSessionBackgroundTasks(
  runtimeJid: string,
): PublicBackgroundTask[] {
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) return [];
  return sortTasks(map);
}

export function hasSessionBackgroundTask(
  runtimeJid: string,
  taskId: string,
): boolean {
  return Boolean(sessionTasks.get(runtimeJid)?.has(taskId));
}

/**
 * Update the per-session background task registry from an agent StreamEvent.
 * Tracks all SDK task lifecycle events (`task_start`, `task_progress`,
 * `task_updated`, `task_notification`) so background commands (`local_bash`),
 * monitors, sub-agents and workflows remain observable across turn settlement
 * and page reloads.
 */
export function recordBackgroundTaskEvent(
  runtimeJid: string,
  event: StreamEvent,
  now = Date.now(),
): { changed: boolean; tasks: PublicBackgroundTask[] } {
  if (
    event.eventType !== 'task_start' &&
    event.eventType !== 'task_progress' &&
    event.eventType !== 'task_updated' &&
    event.eventType !== 'task_notification'
  ) {
    return { changed: false, tasks: listSessionBackgroundTasks(runtimeJid) };
  }

  const taskId = event.taskId || event.toolUseId;
  if (!taskId) {
    return { changed: false, tasks: listSessionBackgroundTasks(runtimeJid) };
  }

  let map = sessionTasks.get(runtimeJid);
  if (!map) {
    map = new Map();
    sessionTasks.set(runtimeJid, map);
  }

  const existing = map.get(taskId);
  const command = extractCommand(event) ?? existing?.command;
  const taskType = event.taskType || existing?.taskType || 'unknown';
  const outputFile =
    (typeof event.outputFile === 'string' && event.outputFile.trim()
      ? event.outputFile.trim()
      : undefined) ?? existing?.outputFile;

  let task: InternalBackgroundTask;
  if (existing) {
    task = { ...existing, updatedAt: now };
  } else {
    task = {
      id: taskId,
      taskType,
      title: defaultTitle(taskType, command, event),
      ...(command ? { command } : {}),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      hasOutputFile: Boolean(outputFile),
      ...(outputFile ? { outputFile } : {}),
    };
  }

  if (event.taskType && (!existing || existing.taskType === 'unknown')) {
    task.taskType = event.taskType;
  }
  if (command && !task.command) {
    task.command = command;
  }
  if (outputFile) {
    task.outputFile = outputFile;
    task.hasOutputFile = true;
  }
  const incomingTitle = clip(
    event.taskDescription || event.workflowName,
    MAX_TITLE_CHARS,
  );
  if (
    incomingTitle &&
    incomingTitle !== 'Task' &&
    (!existing ||
      task.title === '后台命令' ||
      task.title === '后台任务' ||
      task.title === 'Task')
  ) {
    task.title = incomingTitle;
  } else if (
    command &&
    (task.title === '后台命令' || task.title === '后台任务')
  ) {
    task.title = defaultTitle(task.taskType, command, event);
  }
  if (event.lastToolName) {
    task.lastToolName = event.lastToolName;
  }
  if (event.sdkTaskUsage) {
    task.usage = event.sdkTaskUsage;
  }

  if (event.eventType === 'task_start') {
    task.status = 'running';
    task.endedAt = undefined;
    const summary = clip(event.summary, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
  } else if (event.eventType === 'task_progress') {
    if (task.status === 'running') {
      const summary = clip(
        event.taskSummary || event.summary || event.taskDescription,
        MAX_SUMMARY_CHARS,
      );
      if (summary) task.summary = summary;
    }
  } else if (event.eventType === 'task_updated') {
    const patch = event.taskPatch;
    if (patch?.status && TERMINAL_TASK_STATUSES.has(patch.status)) {
      task.status = mapTerminalStatus(patch.status);
      task.endedAt = patch.end_time ?? task.endedAt ?? now;
    } else if (
      patch?.is_backgrounded === true &&
      (!existing || task.status === 'running')
    ) {
      task.status = 'running';
    }
    const summary = clip(
      event.summary || patch?.error || patch?.description,
      MAX_SUMMARY_CHARS,
    );
    if (summary) task.summary = summary;
  } else if (event.eventType === 'task_notification') {
    task.status = mapTerminalStatus(event.taskStatus);
    task.endedAt = task.endedAt ?? now;
    const summary = clip(event.taskSummary || event.summary, MAX_SUMMARY_CHARS);
    if (summary) task.summary = summary;
  }

  map.set(taskId, task);
  pruneSessionMap(map);
  pruneTrackedSessions();
  return { changed: true, tasks: sortTasks(map) };
}

/**
 * Mark any still-running background tasks in `runtimeJid` as stopped when the
 * underlying runner process exits (no background command can outlive a closed
 * runner).
 */
export function markSessionBackgroundTasksEndedOnRunnerExit(
  runtimeJid: string,
  now = Date.now(),
): { changed: boolean; tasks: PublicBackgroundTask[] } {
  const map = sessionTasks.get(runtimeJid);
  if (!map || map.size === 0) return { changed: false, tasks: [] };
  let changed = false;
  for (const [id, task] of map) {
    if (task.status === 'running') {
      map.set(id, {
        ...task,
        status: 'stopped',
        updatedAt: now,
        endedAt: now,
        summary: task.summary || '运行进程已退出',
      });
      changed = true;
    }
  }
  return { changed, tasks: sortTasks(map) };
}

export function clearSessionBackgroundTasks(runtimeJid: string): boolean {
  return sessionTasks.delete(runtimeJid);
}

/**
 * Read the bounded UTF-8 tail of a server-recorded background task output file.
 * Never accepts arbitrary paths from callers — looks up `taskId` strictly in
 * the session's server-side task registry.
 */
export function readBackgroundTaskOutputTail(
  runtimeJid: string,
  taskId: string,
  maxBytes = DEFAULT_TAIL_BYTES,
): BackgroundTaskOutputTail | null {
  const task = sessionTasks.get(runtimeJid)?.get(taskId);
  if (!task || !task.outputFile) return null;

  const safePath = resolveSafeTempOutputFile(task.outputFile);
  if (!safePath) {
    return { text: '', truncated: false, totalBytes: 0, missing: true };
  }

  let fd: number | null = null;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NONBLOCK ?? 0) |
      (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(safePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { text: '', truncated: false, totalBytes: 0, missing: true };
    }
    const totalBytes = stat.size;
    if (totalBytes === 0) {
      return { text: '', truncated: false, totalBytes: 0 };
    }
    const clampedMax = Math.max(1024, Math.min(maxBytes, 262_144));
    const truncated = totalBytes > clampedMax;
    const start = truncated ? totalBytes - clampedMax : 0;
    const length = totalBytes - start;
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const bytesRead = fs.readSync(
        fd,
        buf,
        offset,
        length - offset,
        start + offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    const slice = buf.subarray(0, offset);
    if (slice.includes(0)) {
      return {
        text: '',
        truncated,
        totalBytes,
        binary: true,
      };
    }
    // Trim incomplete leading UTF-8 continuation bytes when reading a suffix.
    let from = 0;
    if (truncated) {
      while (from < slice.length && (slice[from] & 0xc0) === 0x80) {
        from += 1;
      }
    }
    let text = slice.subarray(from).toString('utf8');
    if (truncated) {
      const nl = text.indexOf('\n');
      if (nl !== -1 && nl < text.length - 1) {
        text = text.slice(nl + 1);
      }
    }
    return { text, truncated, totalBytes };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { text: '', truncated: false, totalBytes: 0, missing: true };
    }
    return { text: '', truncated: false, totalBytes: 0, missing: true };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Test-only helper to reset the in-memory registry between unit tests. */
export function _resetBackgroundTasksForTests(): void {
  sessionTasks.clear();
}
