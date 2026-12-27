import fs from 'fs';
import path from 'path';
import { runSdkControlWithTimeout } from './sdk-control.js';

export const TASK_OUTPUT_IPC_SUBDIR = 'task-output';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REQ_FILE_RE = /^req-([A-Za-z0-9_-]{1,80})\.json$/;
const STALE_FILE_MS = 30_000;
const FALLBACK_POLL_MS = 750;
const DEFAULT_CONTROL_TIMEOUT_MS = 3_500;

export interface SdkTaskOutputResponse {
  output?: string;
  total_bytes?: number;
  truncated?: boolean;
}

export interface QueryWithTaskOutput {
  getTaskOutput?: (taskId: string) => Promise<SdkTaskOutputResponse>;
}

export interface TaskOutputIpcResponse {
  ok: boolean;
  text?: string;
  totalBytes?: number;
  truncated?: boolean;
  binary?: boolean;
  error?: string;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function pruneStaleFiles(dir: string, now = Date.now()): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (
      !name.startsWith('req-') &&
      !name.startsWith('res-') &&
      !name.endsWith('.tmp')
    ) {
      continue;
    }
    const fullPath = path.join(dir, name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > STALE_FILE_MS) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      /* ignore */
    }
  }
}

/**
 * Watch `<workspaceIpcDir>/task-output` while a Claude Agent SDK query is alive
 * and answer host `get_task_output` requests via `query.getTaskOutput(taskId)`.
 * Read-only, no model turn, works in both Host and Container execution modes.
 */
export function startTaskOutputIpcWatcher(
  workspaceIpcDir: string,
  query: QueryWithTaskOutput,
  log: (msg: string) => void,
  timeoutMs = DEFAULT_CONTROL_TIMEOUT_MS,
): { close: () => void } {
  const dir = path.join(workspaceIpcDir, TASK_OUTPUT_IPC_SUBDIR);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    log(
      `[task-output-ipc] failed to create dir ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { close: () => {} };
  }

  pruneStaleFiles(dir);

  let closed = false;
  const inFlight = new Set<string>();

  const processRequestFile = async (filename: string, requestId: string) => {
    const reqPath = path.join(dir, filename);
    const resPath = path.join(dir, `res-${requestId}.json`);
    let taskId = '';
    try {
      const raw = fs.readFileSync(reqPath, 'utf8');
      try {
        fs.unlinkSync(reqPath);
      } catch {
        /* already removed */
      }
      const parsed = JSON.parse(raw) as {
        requestId?: unknown;
        taskId?: unknown;
      };
      if (
        typeof parsed.taskId !== 'string' ||
        !SAFE_ID_RE.test(parsed.taskId)
      ) {
        writeJsonAtomic(resPath, {
          ok: false,
          error: 'invalid_task_id',
        } satisfies TaskOutputIpcResponse);
        return;
      }
      taskId = parsed.taskId;
    } catch {
      try {
        fs.unlinkSync(reqPath);
      } catch {
        /* ignore */
      }
      return;
    }

    if (closed) return;

    const getTaskOutput =
      typeof query.getTaskOutput === 'function'
        ? query.getTaskOutput.bind(query)
        : null;
    if (!getTaskOutput) {
      try {
        writeJsonAtomic(resPath, {
          ok: false,
          error: 'unsupported',
        } satisfies TaskOutputIpcResponse);
      } catch {
        /* ignore */
      }
      return;
    }

    try {
      const res = await runSdkControlWithTimeout(
        'getTaskOutput',
        () => getTaskOutput(taskId),
        timeoutMs,
      );
      if (closed) return;
      const text = typeof res?.output === 'string' ? res.output : '';
      const totalBytes =
        typeof res?.total_bytes === 'number' && Number.isFinite(res.total_bytes)
          ? res.total_bytes
          : Buffer.byteLength(text, 'utf8');
      const truncated = res?.truncated === true;
      const isBinary = text.includes('\0');
      const payload: TaskOutputIpcResponse = isBinary
        ? {
            ok: true,
            text: '',
            totalBytes,
            truncated,
            binary: true,
          }
        : {
            ok: true,
            text,
            totalBytes,
            truncated,
          };
      writeJsonAtomic(resPath, payload);
    } catch (err) {
      if (closed) return;
      try {
        writeJsonAtomic(resPath, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies TaskOutputIpcResponse);
      } catch {
        /* ignore */
      }
    }
  };

  const scan = () => {
    if (closed) return;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const match = REQ_FILE_RE.exec(name);
      if (!match || inFlight.has(name)) continue;
      inFlight.add(name);
      void processRequestFile(name, match[1]).finally(() => {
        inFlight.delete(name);
      });
    }
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(dir, () => scan());
    watcher.on('error', () => {
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      watcher = null;
    });
  } catch {
    watcher = null;
  }

  const pollTimer = setInterval(scan, FALLBACK_POLL_MS);
  pollTimer.unref?.();
  scan();

  return {
    close: () => {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      try {
        watcher?.close();
      } catch {
        /* ignore */
      }
      watcher = null;
      pruneStaleFiles(dir);
    },
  };
}
