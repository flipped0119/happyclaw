import { memo, useMemo } from 'react';
import { Hourglass, Terminal } from 'lucide-react';
import { PixelLoader } from '@/components/ui/bui/PixelLoader';
import { ShimmerText } from '@/components/ui/bui/ShimmerText';
import { cn } from '@/lib/utils';
import {
  isLiveStream,
  isProactiveRuntime,
  liveStreamOf,
  proactiveTurnQuiet,
  runTurnAnswered,
  useChatStore,
} from '../../stores/chat';
import { useIsGuest } from '../../stores/auth';
import {
  EMPTY_BACKGROUND_TASKS,
  useBackgroundTasksStore,
} from '../../stores/background-tasks';
import { useShellStore } from '../../stores/shell';
import { useConnectionStatus } from '../../hooks/useConnectionStatus';
import { useReplyRate } from '../../hooks/useReplyRate';
import {
  cacheHitRate,
  formatHitRate,
  formatTokensPerSecond,
  generationTokensPerSecond,
} from '../../lib/usage-metrics';
import { useRunElapsed } from '../../hooks/useRunElapsed';
import { useThrottledValue } from '../../hooks/useThrottledValue';
import { sessionJidOf } from '../../lib/session-jid';
import { useAfterDelay, useTick } from '../../hooks/useTick';
import {
  latestProgress,
  normalizeProcessVisibility,
} from '../../lib/process-visibility';
import { describeRunStatus, formatRunElapsed } from '../../lib/run-phase';
import { stripInlineMarkdown } from '../../lib/thinking-text';
import {
  formatResumeTime,
  useUsageLimitWaits,
} from '../../stores/usage-limit-waits';

/**
 * How long a proactive turn may go on quietly after its reply before the bar
 * shows it again: longer than the request in which the model decides it is
 * done, so that one never flashes it.
 */
const QUIET_DELAY_MS = 3000;

/** What a proactive turn shows when its owner keeps the process hidden. */
const BUSY_TEXT = '处理中';

const PILL =
  'inline-flex min-h-7 min-w-0 items-center gap-1.5 rounded-full bg-surface-raised/85 px-3 text-caption ring-1 ring-surface-border backdrop-blur-sm pointer-coarse:min-h-8';

/**
 * The state of a run, above the composer, after cindy's activity pills: what
 * it is doing on the left (the phase, in the status accent while it works),
 * how long it has run and how fast it writes on the right. Nothing when no run
 * is active, or while one only closes after its turn ended. A proactive
 * workspace shows no more than its process level already does: at `hidden`
 * only that it is busy, and after its reply nothing until it has been going
 * quietly for a while. While it works, the latest progress the Agent sent the
 * user follows the phase, at every level.
 */
export const RunStatusBar = memo(function RunStatusBar({
  groupJid,
  agentId,
  hideBackgroundPill = false,
}: {
  groupJid: string;
  agentId: string;
  /** Suppress duplicate background pills when BackgroundWorkDock is mounted above. */
  hideBackgroundPill?: boolean;
}) {
  const runtimeJid = sessionJidOf(groupJid, agentId);
  const running = useChatStore(
    (s) => !!s.agentWaiting[agentId] || isLiveStream(s.agentStreaming[agentId]),
  );
  const stopping = useChatStore((s) => !!s.stopRequests[runtimeJid]);
  const proactive = useChatStore((s) => isProactiveRuntime(s, runtimeJid));
  const hidden = useChatStore(
    (s) =>
      normalizeProcessVisibility(s.groups[groupJid]?.process_visibility) ===
      'hidden',
  );
  const canChangeVisibility = useChatStore(
    (s) => !!s.groups[groupJid]?.can_modify,
  );
  // Primitives, so the bar renders when they change, not on every frame.
  const phase = useChatStore((s) =>
    describeRunStatus(liveStreamOf(s, runtimeJid), stopping),
  );
  // An Assistant turn that ended in place: the run only closes.
  const ended = useChatStore(
    (s) =>
      !proactive &&
      runTurnAnswered(
        s.activeRuns[runtimeJid]?.answered,
        liveStreamOf(s, runtimeJid),
      ),
  );
  const quiet = useChatStore((s) => proactiveTurnQuiet(s, runtimeJid));
  const progressText = useChatStore((s) =>
    proactive ? latestProgress(liveStreamOf(s, runtimeJid)?.steps) : null,
  );
  const progress = useMemo(
    () => (progressText ? stripInlineMarkdown(progressText) : null),
    [progressText],
  );
  const stillGoing = useAfterDelay(running && quiet, QUIET_DELAY_MS);
  const elapsed = useRunElapsed(runtimeJid);
  const rate = useReplyRate(agentId);
  // Measured as each model call ends; primitives, so a call's end renders
  // the bar once.
  const hitRate = useChatStore((s) => {
    const p = s.agentStreaming[agentId]?.usageProgress;
    return p && p.cacheReadInputTokens > 0 ? cacheHitRate(p) : null;
  });
  const measuredRate = useChatStore((s) => {
    const p = s.agentStreaming[agentId]?.usageProgress;
    return p ? generationTokensPerSecond(p) : null;
  });
  const offline = useConnectionStatus() === 'offline';
  const busyOnly = (proactive && hidden) || quiet;
  const label = offline
    ? '网络已断开，恢复后同步'
    : busyOnly
      ? BUSY_TEXT
      : phase;
  const shownProgress = !offline && !quiet ? progress : null;
  const announced = useThrottledValue(
    shownProgress ? `${label}：${shownProgress}` : label,
    3000,
  );
  const usageWait = useUsageLimitWaits((s) => s.waits[runtimeJid]);
  const isGuest = useIsGuest();
  const bgTasks = useBackgroundTasksStore(
    (s) => s.tasksBySession[agentId] ?? EMPTY_BACKGROUND_TASKS,
  );
  const runningBgTasks = useMemo(
    () =>
      isGuest || hideBackgroundPill
        ? []
        : bgTasks.filter((t) => t.status === 'running'),
    [bgTasks, isGuest, hideBackgroundPill],
  );
  const hasRunningBg = runningBgTasks.length > 0;
  useTick(hasRunningBg);

  const openBackgroundPanel = () => {
    useShellStore
      .getState()
      .requestBackgroundPanel(
        groupJid,
        agentId,
        runningBgTasks.length === 1 ? runningBgTasks[0].id : undefined,
      );
  };

  // Between runs, an input waiting for a usage-limit reset says when it goes on.
  if (!running && usageWait) {
    return (
      <div
        data-hc-usage-limit-wait=""
        className="flex min-h-11 items-center gap-2 px-1 font-sans"
      >
        <span
          role="status"
          aria-live="polite"
          className={cn(PILL, 'font-medium text-warning')}
        >
          <Hourglass className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">
            额度用尽，预计 {formatResumeTime(usageWait.resumeAt)} 自动继续
          </span>
        </span>
      </div>
    );
  }

  // Even after the foreground turn has settled, detached background commands
  // (e.g. Bash run_in_background) keep running in the warm runner. Surface a
  // clickable dock pill (after Persona's background running bar) so the user
  // can track elapsed time and inspect live tail output in one click.
  if (!running || ended || (quiet && !stillGoing)) {
    if (!hasRunningBg) return null;
    const primaryTask = runningBgTasks[0];
    const allBash = runningBgTasks.every((t) => t.taskType === 'local_bash');
    const bgElapsedSec = Math.max(
      0,
      Math.floor((Date.now() - primaryTask.startedAt) / 1000),
    );
    const bgLabel = allBash ? '后台命令运行中' : '后台任务运行中';
    return (
      <div
        data-hc-background-status-bar=""
        className="flex min-h-11 items-center justify-between gap-2 px-1 font-sans"
      >
        <button
          type="button"
          onClick={openBackgroundPanel}
          className={cn(
            PILL,
            'cursor-pointer font-medium text-status-accent transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none',
          )}
        >
          <PixelLoader variant="orbit" />
          <span className="shrink-0">
            <ShimmerText>
              {bgLabel}
              {runningBgTasks.length > 1 ? ` · ${runningBgTasks.length}` : ''}
            </ShimmerText>
          </span>
          <span
            title={primaryTask.title}
            className="min-w-0 truncate font-normal text-muted-foreground"
          >
            {primaryTask.title}
          </span>
        </button>
        <span
          className={cn(PILL, 'shrink-0 text-faint-foreground tabular-nums')}
        >
          {formatRunElapsed(bgElapsedSec)}
        </span>
      </div>
    );
  }

  // Once a call has ended, its measured speed replaces the estimate from
  // the reply's characters.
  const speed =
    measuredRate != null
      ? formatTokensPerSecond(measuredRate)
      : rate != null
        ? `${rate} tok/s`
        : null;
  const meta = [
    elapsed != null && !offline ? formatRunElapsed(elapsed) : null,
    hitRate != null && !offline ? `命中 ${formatHitRate(hitRate)}` : null,
    speed != null && !stopping && !offline ? speed : null,
  ].filter(Boolean);
  return (
    <div
      data-hc-run-status-bar=""
      className="flex min-h-11 items-center justify-between gap-2 px-1 font-sans"
    >
      <span
        className={cn(
          PILL,
          'font-medium',
          offline || stopping ? 'text-muted-foreground' : 'text-status-accent',
        )}
      >
        <PixelLoader variant="drive" paused={offline || stopping} />
        <span
          data-hc-run-phase=""
          className={shownProgress ? 'shrink-0' : 'truncate'}
        >
          <ShimmerText active={!offline && !stopping}>{label}</ShimmerText>
        </span>
        {shownProgress && (
          <span
            data-hc-run-progress=""
            title={shownProgress}
            className="min-w-0 truncate font-normal text-muted-foreground"
          >
            {shownProgress}
          </span>
        )}
      </span>
      <span role="status" aria-live="polite" className="sr-only">
        {announced}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {hasRunningBg && (
          <button
            type="button"
            data-hc-background-pill=""
            onClick={openBackgroundPanel}
            className={cn(
              PILL,
              'shrink-0 cursor-pointer font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none',
            )}
            title="查看后台任务与实时输出"
          >
            <Terminal
              className="size-3.5 shrink-0 text-primary-text"
              aria-hidden="true"
            />
            <span className="tabular-nums">后台 · {runningBgTasks.length}</span>
          </button>
        )}
        {(meta.length > 0 || (proactive && hidden && canChangeVisibility)) && (
          <span className={cn(PILL, 'shrink-0 text-faint-foreground')}>
            {meta.length > 0 && (
              <span className="tabular-nums">{meta.join(' · ')}</span>
            )}
            {proactive && hidden && canChangeVisibility && (
              <button
                type="button"
                onClick={() =>
                  useShellStore.getState().requestWorkspaceSettings(groupJid)
                }
                className="-mr-1.5 inline-flex h-6 cursor-pointer items-center rounded-full px-1.5 text-faint-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:outline-none pointer-coarse:h-10"
              >
                显示过程
              </button>
            )}
          </span>
        )}
      </div>
    </div>
  );
});
