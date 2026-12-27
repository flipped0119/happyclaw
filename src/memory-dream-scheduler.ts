/**
 * Background scheduler for Workspace Memory Auto Dream.
 *
 * Follows the same lifecycle pattern as `model-catalog-sync.ts`:
 *  - On startup, immediately settles any interrupted runs/locks left by a prior
 *    crashed process (even if automatic dreaming is disabled).
 *  - After a short startup delay, scans active enabled workspaces periodically.
 *  - Caps actual executed model passes per tick so a busy server never spikes
 *    token spend; skipped workspaces do not consume the per-tick budget.
 */
import { getRegisteredGroup, getUserById } from './db.js';
import { logger } from './logger.js';
import {
  listActiveWorkspaceJidsForDream,
  MEMORY_DREAM_LOCK_TTL_MS,
  recoverStaleMemoryDreamRuns,
} from './memory-dream-store.js';
import { runWorkspaceMemoryDream } from './memory-dream-service.js';

const DREAM_STARTUP_DELAY_MS = 2 * 60 * 1000;
const DREAM_TICK_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_PASSES_PER_TICK = 3;

function schedulerDisabledByEnv(): boolean {
  const raw = process.env.HAPPYCLAW_MEMORY_DREAM_DISABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function maxPassesPerTick(): number {
  const raw = Number(process.env.HAPPYCLAW_MEMORY_DREAM_MAX_PER_TICK);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 20) return raw;
  return DEFAULT_MAX_PASSES_PER_TICK;
}

export interface MemoryDreamScheduledPassSummary {
  evaluated: number;
  executed: number;
  changed: number;
  skipped: number;
  failed: number;
}

/**
 * Run one scheduled pass across active workspaces, executing at most
 * `maxPasses` actual model passes (workspaces skipped by gates do not count
 * against the cap).
 */
export async function runMemoryDreamScheduledPass(options?: {
  now?: Date;
  maxPasses?: number;
}): Promise<MemoryDreamScheduledPassSummary> {
  const now = options?.now ?? new Date();
  const cap = options?.maxPasses ?? maxPassesPerTick();
  recoverStaleMemoryDreamRuns(now, MEMORY_DREAM_LOCK_TTL_MS);

  const summary: MemoryDreamScheduledPassSummary = {
    evaluated: 0,
    executed: 0,
    changed: 0,
    skipped: 0,
    failed: 0,
  };

  const jids = listActiveWorkspaceJidsForDream();
  let billingCheck: {
    isBillingEnabled: () => boolean;
    checkBillingAccess: (
      userId: string,
      userRole: string,
    ) => { allowed: boolean };
  } | null = null;
  try {
    billingCheck = await import('./billing.js');
  } catch {
    billingCheck = null;
  }

  for (const workspaceJid of jids) {
    if (summary.executed >= cap) break;
    const group = getRegisteredGroup(workspaceJid);
    const ownerId = group?.created_by;
    if (!group || !ownerId) continue;
    const owner = getUserById(ownerId);
    if (!owner || owner.status !== 'active') continue;

    if (
      billingCheck &&
      owner.role !== 'admin' &&
      billingCheck.isBillingEnabled()
    ) {
      const access = billingCheck.checkBillingAccess(owner.id, owner.role);
      if (!access.allowed) {
        summary.evaluated += 1;
        summary.skipped += 1;
        continue;
      }
    }

    summary.evaluated += 1;
    try {
      const result = await runWorkspaceMemoryDream({
        actor: { id: owner.id, role: owner.role },
        workspaceJid,
        trigger: 'scheduled',
        dryRun: false,
        force: false,
        now: options?.now ?? new Date(),
      });
      if (result.skipped) {
        summary.skipped += 1;
        continue;
      }
      summary.executed += 1;
      if (result.run?.status === 'changed') summary.changed += 1;
      else if (result.run?.status === 'failed') summary.failed += 1;
    } catch (err) {
      summary.executed += 1;
      summary.failed += 1;
      logger.warn(
        { workspaceJid, err: (err as Error).message?.slice(0, 200) },
        'Memory dream scheduled pass threw',
      );
    }
  }

  return summary;
}

let startTimer: ReturnType<typeof setTimeout> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;
let passRunning = false;

async function scheduledTick(): Promise<void> {
  if (passRunning || schedulerDisabledByEnv()) return;
  passRunning = true;
  try {
    const res = await runMemoryDreamScheduledPass();
    if (res.executed > 0) {
      logger.info(res, 'Memory dream scheduled pass completed');
    }
  } catch (err) {
    logger.warn(
      { err: (err as Error).message?.slice(0, 200) },
      'Memory dream scheduled tick failed',
    );
  } finally {
    passRunning = false;
  }
}

/** Start the background Auto Dream scheduler (idempotent; never blocks exit). */
export function initMemoryDreamScheduler(options?: {
  /** Skip immediate `staleMs=0` recovery during live blue-green handover so
   * a peer draining slot's in-flight dream run is not interrupted. */
  skipImmediateRecovery?: boolean;
}): void {
  if (!options?.skipImmediateRecovery) {
    try {
      const settled = recoverStaleMemoryDreamRuns(new Date(), 0);
      if (settled.recoveredRuns > 0 || settled.clearedLocks > 0) {
        logger.info(
          settled,
          'Settled interrupted memory dream runs on startup',
        );
      }
    } catch (err) {
      logger.warn(
        { err: (err as Error).message?.slice(0, 200) },
        'Memory dream startup recovery skipped',
      );
    }
  }

  if (schedulerDisabledByEnv()) return;
  if (startTimer || tickTimer) return;

  startTimer = setTimeout(() => {
    startTimer = null;
    void scheduledTick();
    tickTimer = setInterval(() => void scheduledTick(), DREAM_TICK_INTERVAL_MS);
    tickTimer.unref?.();
  }, DREAM_STARTUP_DELAY_MS);
  startTimer.unref?.();
}

export function stopMemoryDreamScheduler(): void {
  if (startTimer) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}
