import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent as ReactUIEvent,
} from 'react';
import {
  useInRouterContext,
  useNavigate,
  type NavigateFunction,
} from 'react-router-dom';
import {
  ArrowDown,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  GitBranch,
  Layers,
  Plug,
  Radio,
  RefreshCw,
  Terminal,
  WrapText,
} from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { IconButton } from '@/components/common/IconButton';
import { PixelLoader } from '@/components/ui/bui/PixelLoader';
import {
  TaskPill,
  TaskRowItem,
  TaskRowList,
  type TaskPillTone,
} from '@/components/ui/bui/TaskRows';
import { cn } from '@/lib/utils';
import { useTick } from '../../hooks/useTick';
import {
  BACKGROUND_DOCK_AUTO_EXPAND_MAX,
  formatQuietDuration,
  sanitizeTerminalOutput,
  sdkKindLabel,
  selectPanelBackgroundSections,
  type UnifiedBackgroundItem,
} from '../../lib/background-work';
import { openWorkspaceSession } from '../../lib/chat-navigation';
import { formatRunElapsed } from '../../lib/run-phase';
import { workItemHref } from '../../lib/team-mode';
import {
  EMPTY_BACKGROUND_TASKS,
  fetchBackgroundTaskOutputTail,
  useBackgroundTasksStore,
  type BackgroundTaskOutputTail,
  type SessionBackgroundTask,
} from '../../stores/background-tasks';
import {
  useChatStore,
  type StreamingTaskRuntimeState,
} from '../../stores/chat';
import { useWorkItemsStore } from '../../stores/work-items';
import type { WorkMode } from '../../work-items';
import { confirmWorkItemAction } from '../team/work-item-actions';
import { SubAgentBody, subAgentHasBody } from './SubAgentCard';
import { WorkflowRunCard } from './WorkflowRunCard';

const OUTPUT_POLL_MS = 2000;
const FOLLOW_BOTTOM_THRESHOLD_PX = 32;
const COPY_FEEDBACK_MS = 1500;

const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"], dialog[open], [data-slot="popover-content"], [data-slot="dropdown-menu-content"], [data-slot="select-content"]';
const HOST_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';

function isOpenOverlay(el: Element): boolean {
  if (el.getAttribute('data-state') === 'closed') return false;
  return !el.closest('[data-closing], [inert], [hidden], .hidden');
}

/**
 * Returns true when an open dialog/popover/menu sits above `subject`.
 * If `subject` itself lives inside a narrow-screen Sheet (`role="dialog"`),
 * that hosting Sheet is ignored while any distinct overlay inside or later in
 * document order blocks Escape handling.
 */
function hasOverlayAbove(subject: Element | null): boolean {
  const doc = subject?.ownerDocument ?? document;
  const overlays = Array.from(doc.querySelectorAll(OVERLAY_SELECTOR)).filter(
    isOpenOverlay,
  );
  if (overlays.length === 0) return false;
  const host = subject?.closest(HOST_OVERLAY_SELECTOR) ?? null;
  if (!host) return true;
  if (!host.isConnected) return true;
  return overlays.some(
    (el) =>
      !el.contains(subject!) &&
      (host.contains(el) ||
        Boolean(
          host.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
        )),
  );
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatStartedAt(startedAt: number, nowMs: number): string | null {
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  const d = new Date(startedAt);
  const now = new Date(nowMs);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return time;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function isSubagentTaskType(taskType: string): boolean {
  return (
    taskType === 'local_agent' ||
    taskType === 'remote_agent' ||
    taskType === 'in_process_teammate'
  );
}

function isShellOrMonitorTaskType(taskType: string): boolean {
  return (
    taskType === 'local_bash' ||
    taskType === 'monitor' ||
    taskType.startsWith('monitor_')
  );
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M tokens`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k tokens`;
  return `${tokens} tokens`;
}

function taskKindIcon(taskType: string): typeof Terminal {
  if (taskType.startsWith('mcp_')) return Plug;
  if (taskType === 'local_bash') return Terminal;
  if (taskType === 'monitor' || taskType.startsWith('monitor_')) return Radio;
  if (taskType === 'local_workflow') return GitBranch;
  if (
    taskType === 'local_agent' ||
    taskType === 'remote_agent' ||
    taskType === 'in_process_teammate'
  ) {
    return Bot;
  }
  return Layers;
}

function statusMeta(status: SessionBackgroundTask['status']): {
  label: string;
  variant: 'info' | 'success' | 'error' | 'neutral';
} {
  switch (status) {
    case 'running':
      return { label: '运行中', variant: 'info' };
    case 'completed':
      return { label: '已完成', variant: 'success' };
    case 'stopped':
      return { label: '已停止', variant: 'neutral' };
    case 'failed':
      return { label: '失败', variant: 'error' };
  }
}

function pillToneForStatus(
  status: UnifiedBackgroundItem['status'],
): TaskPillTone | null {
  switch (status) {
    case 'attention':
      return 'warning';
    case 'failed':
      return 'error';
    case 'completed':
      return 'success';
    case 'stopped':
      return 'neutral';
    case 'running':
    case 'pending':
      return null;
  }
}

function formatDurationSeconds(
  startedAt: number,
  endedAt?: number,
  nowMs?: number,
): string {
  const end = endedAt ?? nowMs ?? Date.now();
  const sec = Math.max(0, Math.floor((end - startedAt) / 1000));
  return formatRunElapsed(sec);
}

function BackgroundTaskDetail({
  groupJid,
  agentId,
  task,
  onBack,
}: {
  groupJid: string;
  agentId: string;
  task: SessionBackgroundTask;
  onBack: () => void;
}) {
  const running = task.status === 'running';
  const now = useTick(running);
  const subagent = isSubagentTaskType(task.taskType);
  const shellLike = isShellOrMonitorTaskType(task.taskType);
  const liveStreamTask = useChatStore(
    (s) => s.agentStreaming[agentId]?.taskStates[task.id],
  );
  const isWorkflowView =
    task.taskType === 'local_workflow' && Boolean(liveStreamTask?.workflowRun);
  const isOutputDetailLayout = !isWorkflowView && !subagent;
  const canPollShellOutput = Boolean(task.hasOutputFile || task.hasLiveOutput);

  const [commandExpanded, setCommandExpanded] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [copiedOutput, setCopiedOutput] = useState(false);
  const [wrapLines, setWrapLines] = useState(true);
  const [isFollowingBottom, setIsFollowingBottom] = useState(true);
  const [output, setOutput] = useState<BackgroundTaskOutputTail | null>(null);
  const [manualLoading, setManualLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastOutputChangedAt, setLastOutputChangedAt] = useState<number>(
    () => task.startedAt,
  );

  const detailRef = useRef<HTMLDivElement | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const followBottomRef = useRef(true);
  const reqIdRef = useRef(0);
  const hasLoadedOnceRef = useRef(false);
  const activeSpinnerRef = useRef(false);
  const lastObservedTextRef = useRef<string | null>(null);
  const copyCmdTimerRef = useRef<number | null>(null);
  const copyOutTimerRef = useRef<number | null>(null);

  const setFollowingBottom = useCallback((next: boolean) => {
    followBottomRef.current = next;
    setIsFollowingBottom(next);
  }, []);

  useEffect(() => {
    detailRef.current?.focus({ preventScroll: true });
    return () => {
      if (copyCmdTimerRef.current !== null) {
        window.clearTimeout(copyCmdTimerRef.current);
      }
      if (copyOutTimerRef.current !== null) {
        window.clearTimeout(copyOutTimerRef.current);
      }
    };
  }, []);

  const loadOutput = useCallback(
    async (opts?: { showSpinner?: boolean }) => {
      if (!subagent && !canPollShellOutput) return;
      const showSpinner = Boolean(opts?.showSpinner);
      const reqId = ++reqIdRef.current;
      if (showSpinner) {
        activeSpinnerRef.current = true;
        setManualLoading(true);
      }
      try {
        const res = await fetchBackgroundTaskOutputTail(
          groupJid,
          agentId,
          task.id,
        );
        if (reqId !== reqIdRef.current) return;
        hasLoadedOnceRef.current = true;
        const cleanedText = sanitizeTerminalOutput(res.text ?? '').text;
        if (lastObservedTextRef.current === null) {
          lastObservedTextRef.current = cleanedText;
        } else if (cleanedText !== lastObservedTextRef.current) {
          lastObservedTextRef.current = cleanedText;
          setLastOutputChangedAt(Date.now());
        }
        setOutput(res);
        setError(null);
      } catch {
        if (reqId !== reqIdRef.current) return;
        if (!subagent) setError('无法读取后台任务输出');
      } finally {
        if (reqId === reqIdRef.current && activeSpinnerRef.current) {
          activeSpinnerRef.current = false;
          setManualLoading(false);
        }
      }
    },
    [groupJid, agentId, task.id, subagent, canPollShellOutput],
  );

  // For shell/monitor tasks: poll live silently while running, and re-run once
  // on transition to ended to fetch the final tail.
  // For subagent tasks: live deltas stream over WebSocket into `liveStreamTask`;
  // fetch the server-retained trace once on open and once when ended so page
  // reloads and post-turn inspection always retain the full subagent activity.
  useEffect(() => {
    if (!subagent && !canPollShellOutput) return;
    let active = true;
    const runFetch = async (showSpinner: boolean) => {
      if (!active) return;
      await loadOutput({ showSpinner });
    };
    void runFetch(!hasLoadedOnceRef.current);
    if (!running || subagent) {
      return () => {
        active = false;
      };
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) void runFetch(false);
    }, OUTPUT_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [subagent, canPollShellOutput, running, loadOutput]);

  const sanitized = useMemo(
    () => sanitizeTerminalOutput(output?.text ?? ''),
    [output?.text],
  );
  const hasCleanOutput = sanitized.text.length > 0;

  const mergedSubagentTask = useMemo<StreamingTaskRuntimeState | null>(() => {
    if (!subagent) return null;
    const trace = output?.subagentTrace;
    const activeTools = liveStreamTask?.activeTools?.length
      ? liveStreamTask.activeTools
      : (trace?.activeTools ?? []).map((t) => ({
          ...t,
          startTime: task.updatedAt,
        }));
    const recentTools =
      liveStreamTask && liveStreamTask.recentTools.length > 0
        ? liveStreamTask.recentTools
        : (trace?.recentTools ?? []).map((r) => ({
            id: r.id,
            kind: r.kind,
            text: r.text,
            timestamp: task.updatedAt,
          }));
    const thinkingTail =
      liveStreamTask?.thinkingTail || trace?.thinkingTail || '';
    const textTail =
      liveStreamTask?.textTail || trace?.finalResult || trace?.textTail || '';
    return {
      id: task.id,
      title: liveStreamTask?.title || task.title,
      status:
        task.status === 'running'
          ? 'running'
          : task.status === 'completed'
            ? 'completed'
            : task.status === 'stopped'
              ? 'stopped'
              : 'error',
      subagentType: liveStreamTask?.subagentType || task.subagentType,
      taskType: task.taskType,
      usage: liveStreamTask?.usage || task.usage,
      latestSummary: liveStreamTask?.latestSummary || task.summary,
      lastToolName: liveStreamTask?.lastToolName || task.lastToolName,
      thinkingTail,
      textTail,
      activeTools,
      recentTools,
      updatedAt: liveStreamTask?.updatedAt ?? task.updatedAt,
    };
  }, [subagent, liveStreamTask, output?.subagentTrace, task]);

  useLayoutEffect(() => {
    const el = outputRef.current;
    if (!el || !followBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [sanitized.text]);

  const handleOutputScroll = (e: ReactUIEvent<HTMLPreElement>) => {
    const el = e.currentTarget;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < FOLLOW_BOTTOM_THRESHOLD_PX;
    if (followBottomRef.current !== nearBottom) {
      setFollowingBottom(nearBottom);
    }
  };

  const handleScrollToBottom = () => {
    const el = outputRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
    setFollowingBottom(true);
  };

  const handleCopyCommand = async () => {
    if (!task.command) return;
    try {
      await navigator.clipboard.writeText(task.command);
      setCopiedCommand(true);
      if (copyCmdTimerRef.current !== null) {
        window.clearTimeout(copyCmdTimerRef.current);
      }
      copyCmdTimerRef.current = window.setTimeout(
        () => setCopiedCommand(false),
        COPY_FEEDBACK_MS,
      );
    } catch {
      toast.error('复制失败');
    }
  };

  const handleCopyOutput = async () => {
    if (!hasCleanOutput) return;
    try {
      await navigator.clipboard.writeText(sanitized.text);
      setCopiedOutput(true);
      if (copyOutTimerRef.current !== null) {
        window.clearTimeout(copyOutTimerRef.current);
      }
      copyOutTimerRef.current = window.setTimeout(
        () => setCopiedOutput(false),
        COPY_FEEDBACK_MS,
      );
    } catch {
      toast.error('复制失败');
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      return;
    }
    if (event.defaultPrevented || hasOverlayAbove(event.currentTarget)) return;
    event.preventDefault();
    event.stopPropagation();
    onBack();
  };

  const KindIcon = taskKindIcon(task.taskType);
  const kindLabel = sdkKindLabel(task.taskType);
  const st = statusMeta(task.status);
  const duration = formatDurationSeconds(task.startedAt, task.endedAt, now);
  const startedLabel = formatStartedAt(task.startedAt, now);
  const subagentType = liveStreamTask?.subagentType || task.subagentType;
  const lastToolName = liveStreamTask?.lastToolName || task.lastToolName;
  const summaryText = liveStreamTask?.latestSummary || task.summary;
  const usage = liveStreamTask?.usage || task.usage;
  const hasSubagentBody =
    mergedSubagentTask !== null && subAgentHasBody(mergedSubagentTask);

  const tailLimitLabel =
    output?.liveSource === 'sdk_control' ? '8 KB' : '64 KB';
  const outputStatLabel =
    sanitized.lineCount > 0
      ? output?.truncated
        ? `最后 ${sanitized.lineCount} 行 · ${tailLimitLabel}`
        : `${sanitized.lineCount} 行`
      : null;
  const quietLabel = running
    ? formatQuietDuration(Math.max(0, now - lastOutputChangedAt))
    : null;

  const commandBlock = task.command ? (
    <Collapsible
      open={commandExpanded}
      onOpenChange={setCommandExpanded}
      className={
        isOutputDetailLayout
          ? 'border-t border-surface-border bg-surface-raised/50'
          : 'overflow-hidden rounded-xl bg-surface-raised ring-1 ring-surface-border'
      }
    >
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="inline-flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-caption font-medium text-muted-foreground hover:text-foreground"
          >
            {commandExpanded ? (
              <ChevronDown className="size-3.5 shrink-0" />
            ) : (
              <ChevronRight className="size-3.5 shrink-0" />
            )}
            <span>执行命令</span>
          </button>
        </CollapsibleTrigger>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void handleCopyCommand()}
        >
          {copiedCommand ? (
            <Check className="size-3" />
          ) : (
            <Copy className="size-3" />
          )}
          {copiedCommand ? '已复制' : '复制'}
        </Button>
      </div>
      {!commandExpanded && (
        <div
          data-testid="background-command-preview"
          className="border-t border-surface-border px-3 py-2"
        >
          <code className="line-clamp-2 font-mono text-micro text-muted-foreground whitespace-pre-wrap break-all">
            {task.command}
          </code>
        </div>
      )}
      <CollapsibleContent>
        <pre
          data-testid="background-command-full"
          className="max-h-44 overflow-y-auto overflow-x-auto border-t border-surface-border px-3 py-2 font-mono text-micro text-foreground whitespace-pre-wrap break-all"
        >
          {task.command}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  ) : null;

  return (
    <div
      ref={detailRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      data-testid="background-task-detail"
      className="flex h-full min-h-0 flex-col bg-background outline-none"
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-surface-border px-3 py-2">
        <IconButton
          label="返回列表"
          icon={<ArrowLeft />}
          size="icon-xs"
          onClick={onBack}
        />
        <span className="min-w-0 flex-1 truncate text-label font-medium text-foreground">
          {task.title}
        </span>
        <Badge variant={st.variant} dot={running ? 'primary' : undefined}>
          {st.label}
        </Badge>
      </div>

      {isOutputDetailLayout ? (
        <>
          <div
            data-testid="background-task-meta"
            className="shrink-0 border-b border-surface-border"
          >
            <div className="space-y-1.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
                <span className="inline-flex items-center gap-1">
                  <KindIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  {kindLabel}
                </span>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{duration}</span>
                {startedLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">启动于 {startedLabel}</span>
                  </>
                )}
                {lastToolName && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{lastToolName}</span>
                  </>
                )}
                {usage && usage.toolUses > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {usage.toolUses} 次工具
                    </span>
                  </>
                )}
                {usage && usage.totalTokens > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {formatCompactTokens(usage.totalTokens)}
                    </span>
                  </>
                )}
              </div>
              {summaryText && (
                <p className="text-caption text-foreground whitespace-pre-wrap break-words">
                  {summaryText}
                </p>
              )}
            </div>
            {commandBlock}
          </div>

          <div
            data-testid="background-task-output-section"
            className="flex min-h-0 flex-1 flex-col"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-surface-border px-3 py-1.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-caption">
                <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                  {running && canPollShellOutput && (
                    <PixelLoader
                      variant="orbit"
                      className="text-primary-text"
                    />
                  )}
                  <span>实时输出</span>
                </span>
                {outputStatLabel && (
                  <span
                    data-testid="background-output-stats"
                    className="tabular-nums text-micro text-muted-foreground"
                  >
                    {outputStatLabel}
                  </span>
                )}
                {quietLabel && (
                  <span
                    data-testid="background-output-quiet"
                    title="任务仍在运行，输出暂时没有变化"
                    className="inline-flex items-center gap-1 text-micro text-muted-foreground"
                  >
                    <Clock className="size-3 shrink-0" aria-hidden="true" />
                    <span className="tabular-nums">{quietLabel}</span>
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-0.5">
                <IconButton
                  label={wrapLines ? '关闭自动换行' : '开启自动换行'}
                  icon={<WrapText />}
                  size="icon-xs"
                  aria-pressed={wrapLines}
                  data-testid="background-output-wrap-toggle"
                  className={cn(
                    wrapLines
                      ? 'bg-surface-selected text-foreground'
                      : 'text-muted-foreground',
                  )}
                  onClick={() => setWrapLines((v) => !v)}
                />
                <IconButton
                  label={copiedOutput ? '已复制输出' : '复制输出'}
                  icon={copiedOutput ? <Check /> : <Copy />}
                  size="icon-xs"
                  disabled={!hasCleanOutput}
                  data-testid="background-output-copy"
                  className={cn(
                    copiedOutput ? 'text-success' : 'text-muted-foreground',
                  )}
                  onClick={() => void handleCopyOutput()}
                />
                {canPollShellOutput && (
                  <IconButton
                    label="刷新输出"
                    icon={
                      <RefreshCw
                        className={cn(manualLoading && 'animate-spin')}
                      />
                    }
                    size="icon-xs"
                    disabled={manualLoading}
                    data-testid="background-output-refresh"
                    className="text-muted-foreground"
                    onClick={() => void loadOutput({ showSpinner: true })}
                  />
                )}
              </div>
            </div>

            {output?.truncated && (
              <p className="shrink-0 border-b border-surface-border/60 bg-surface-raised/40 px-3 py-1 text-micro text-muted-foreground">
                仅显示最后 {tailLimitLabel} 输出
              </p>
            )}

            <div className="relative flex min-h-0 flex-1 flex-col">
              {(!canPollShellOutput && running && shellLike) ||
              output?.waiting ? (
                <Empty className="flex-1 py-6">
                  <EmptyHeader>
                    <EmptyDescription>正在等待命令输出…</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : !canPollShellOutput ? (
                <Empty className="flex-1 py-6">
                  <EmptyHeader>
                    <EmptyDescription>该任务没有可预览的输出</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : error ? (
                <div
                  role="alert"
                  className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-6 text-center text-caption text-error"
                >
                  <span>{error}</span>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={manualLoading}
                    onClick={() => void loadOutput({ showSpinner: true })}
                  >
                    重试
                  </Button>
                </div>
              ) : output?.binary ? (
                <Empty className="flex-1 py-6">
                  <EmptyHeader>
                    <EmptyDescription>
                      输出包含二进制内容，无法直接预览
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : output?.missing ? (
                <Empty className="flex-1 py-6">
                  <EmptyHeader>
                    <EmptyDescription>
                      输出文件尚未生成或已清理
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <>
                  <pre
                    ref={outputRef}
                    data-testid="background-task-output"
                    onScroll={handleOutputScroll}
                    className={cn(
                      'min-h-0 flex-1 overflow-auto bg-surface-raised/30 px-3 py-2.5 font-mono text-micro leading-5 text-foreground hc-scroll-pane',
                      wrapLines
                        ? 'whitespace-pre-wrap break-words'
                        : 'whitespace-pre',
                    )}
                  >
                    {hasCleanOutput
                      ? sanitized.text
                      : manualLoading
                        ? '正在读取输出…'
                        : '暂无输出'}
                  </pre>
                  {!isFollowingBottom && hasCleanOutput && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="background-output-follow-bottom"
                      onClick={handleScrollToBottom}
                      className="absolute right-3 bottom-3 z-10 rounded-full border-surface-border bg-surface-raised/95 px-2.5 text-caption text-foreground shadow-floating backdrop-blur-xs hover:bg-surface-hover"
                    >
                      <ArrowDown className="size-3" aria-hidden="true" />
                      回到底部
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 hc-scroll-pane">
          <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <KindIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {kindLabel}
            </span>
            {subagentType && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{subagentType}</span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{duration}</span>
            {lastToolName && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{lastToolName}</span>
              </>
            )}
            {usage && usage.toolUses > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{usage.toolUses} 次工具</span>
              </>
            )}
            {usage && usage.totalTokens > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">
                  {formatCompactTokens(usage.totalTokens)}
                </span>
              </>
            )}
          </div>

          {commandBlock}

          {summaryText && (
            <div className="rounded-xl bg-surface-raised px-3 py-2 text-caption text-foreground ring-1 ring-surface-border whitespace-pre-wrap break-words">
              {summaryText}
            </div>
          )}

          {isWorkflowView && liveStreamTask?.workflowRun ? (
            <WorkflowRunCard run={liveStreamTask.workflowRun} />
          ) : (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-caption font-medium text-muted-foreground">
                  {running ? '实时活动' : '执行记录'}
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={manualLoading}
                  onClick={() => void loadOutput({ showSpinner: true })}
                >
                  <RefreshCw
                    className={cn('size-3', manualLoading && 'animate-spin')}
                  />
                  刷新
                </Button>
              </div>

              {hasSubagentBody && mergedSubagentTask ? (
                <div
                  data-testid="background-subagent-stream"
                  className="space-y-2 rounded-xl bg-surface-raised p-3 text-caption ring-1 ring-surface-border [--md-table-bg:var(--surface-raised)]"
                >
                  <SubAgentBody task={mergedSubagentTask} groupJid={groupJid} />
                </div>
              ) : (
                <Empty className="rounded-xl border border-surface-border bg-surface-raised py-6">
                  <EmptyHeader>
                    <EmptyDescription>
                      {running
                        ? '子代理正在运行，等待工具调用或输出…'
                        : manualLoading
                          ? '正在读取执行记录…'
                          : '暂无子代理执行详情'}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function WorkerFollowup({ id, busy }: { id: string; busy: boolean }) {
  const followupItem = useWorkItemsStore((s) => s.followupItem);
  const [open, setOpen] = useState(false);
  const [followupText, setFollowupText] = useState('');
  const trimmed = followupText.trim();

  const close = () => {
    setFollowupText('');
    setOpen(false);
  };
  const submit = async (steer: boolean) => {
    if (busy || !trimmed) return;
    const ok = await followupItem(id, trimmed, steer);
    if (ok) close();
  };

  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        data-testid="work-item-followup-toggle"
        aria-expanded={open}
        disabled={busy}
        onClick={() => (open ? close() : setOpen(true))}
      >
        引导 / 跟进
      </Button>
      {open && (
        <div className="flex min-w-0 basis-full flex-wrap gap-1.5">
          <Input
            autoFocus
            aria-label="引导或跟进内容"
            className="h-7 text-foreground md:text-caption"
            data-testid="work-item-followup-input"
            placeholder="输入引导或跟进内容…"
            value={followupText}
            disabled={busy}
            onChange={(e) => setFollowupText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                return;
              if (e.key === 'Escape') {
                e.stopPropagation();
                close();
              } else if (e.key === 'Enter') {
                e.preventDefault();
                void submit(true);
              }
            }}
          />
          <Button
            size="xs"
            data-testid="work-item-followup-steer"
            disabled={busy || !trimmed}
            onClick={() => void submit(true)}
          >
            插话引导
          </Button>
          <Button
            variant="outline"
            size="xs"
            data-testid="work-item-followup-queue"
            disabled={busy || !trimmed}
            onClick={() => void submit(false)}
          >
            排队跟进
          </Button>
          <Button variant="ghost" size="xs" disabled={busy} onClick={close}>
            取消
          </Button>
        </div>
      )}
    </>
  );
}

function PanelItemRow({
  entry,
  expanded,
  onToggleExpand,
  onSelectSdkTask,
  navigate,
}: {
  entry: UnifiedBackgroundItem;
  expanded: boolean;
  onToggleExpand: () => void;
  onSelectSdkTask: (taskId: string) => void;
  navigate: NavigateFunction | null;
}) {
  const workItem = entry.workItem;
  const sdkTask = entry.sdkTask;
  const busy = useWorkItemsStore((s) =>
    workItem ? !!s.busy[workItem.id] : false,
  );
  const tone = pillToneForStatus(entry.status);

  if (workItem) {
    const stoppable =
      workItem.status === 'open' && workItem.origin === 'delegated';
    const openWorker = () => {
      if (!navigate) return;
      openWorkspaceSession(
        navigate,
        { jid: workItem.workspaceJid, folder: workItem.workspaceFolder },
        workItem.agentId,
      );
    };
    const openDetail = () => {
      if (!navigate) return;
      navigate(workItemHref(workItem.id));
    };
    const stopWorker = () => void confirmWorkItemAction(workItem, 'stop');
    const detailText = workItem.attention ?? workItem.lastSummary;

    return (
      <TaskRowItem
        data-work-item={workItem.id}
        status={entry.status}
        badgeText={workItem.seq}
        title={entry.title}
        subtitle={!expanded ? entry.subtitle : undefined}
        pills={
          <>
            {tone && <TaskPill tone={tone}>{entry.statusLabel}</TaskPill>}
            {entry.missingEvidence && (
              <TaskPill tone="warning">缺验证</TaskPill>
            )}
          </>
        }
        expanded={expanded}
        onToggle={onToggleExpand}
        detail={
          <div className="space-y-2">
            {detailText && (
              <p className="whitespace-pre-wrap break-words leading-5 text-foreground/90">
                {detailText}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="ghost" size="xs" onClick={openDetail}>
                详情
              </Button>
              <Button variant="ghost" size="xs" onClick={openWorker}>
                查看会话
              </Button>
              {stoppable && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={stopWorker}
                  className="text-error hover:text-error"
                >
                  停止
                </Button>
              )}
              {expanded && stoppable && (
                <WorkerFollowup id={workItem.id} busy={busy} />
              )}
            </div>
          </div>
        }
      />
    );
  }

  if (!sdkTask) return null;

  const KindIcon = taskKindIcon(sdkTask.taskType);
  const duration = formatDurationSeconds(sdkTask.startedAt, sdkTask.endedAt);

  return (
    <TaskRowItem
      data-bg-task={sdkTask.id}
      status={entry.status}
      leadingIcon={<KindIcon className="size-3" aria-hidden="true" />}
      title={sdkTask.title}
      subtitle={
        <span className="inline-flex items-center gap-1.5">
          <span>{sdkKindLabel(sdkTask.taskType)}</span>
          {isSubagentTaskType(sdkTask.taskType)
            ? (sdkTask.status === 'running' || sdkTask.hasSubagentTrace) && (
                <span>· 可查看活动流</span>
              )
            : (sdkTask.hasOutputFile || sdkTask.hasLiveOutput) && (
                <span>· 可查看输出</span>
              )}
          {sdkTask.summary && <span>· {sdkTask.summary}</span>}
        </span>
      }
      meta={duration}
      pills={
        tone ? <TaskPill tone={tone}>{entry.statusLabel}</TaskPill> : undefined
      }
      onSelect={() => onSelectSdkTask(sdkTask.id)}
      actions={
        sdkTask.command ? (
          <IconButton
            label="复制命令"
            icon={<Copy />}
            size="icon-xs"
            onClick={async (e) => {
              e.stopPropagation();
              try {
                await navigator.clipboard.writeText(sdkTask.command!);
                toast.success('已复制命令');
              } catch {
                toast.error('复制失败');
              }
            }}
            className="text-muted-foreground"
          />
        ) : undefined
      }
    />
  );
}

interface BackgroundTasksPanelProps {
  groupJid: string;
  agentId: string;
  workMode?: WorkMode;
  focusTaskId?: string | null;
  onClearFocus?: () => void;
}

function BackgroundTasksPanelInner({
  groupJid,
  agentId,
  workMode,
  focusTaskId,
  onClearFocus,
  navigate,
}: BackgroundTasksPanelProps & { navigate: NavigateFunction | null }) {
  const includeDelegated = workMode === 'multi';
  const ensureWorkspace = useWorkItemsStore((s) => s.ensureWorkspace);
  const workItemsRecord = useWorkItemsStore((s) => s.items);
  const tasks = useBackgroundTasksStore(
    (s) => s.tasksBySession[agentId] ?? EMPTY_BACKGROUND_TASKS,
  );
  const loadTasks = useBackgroundTasksStore((s) => s.loadTasks);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(
    focusTaskId ?? null,
  );
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});
  const [endedManualOpen, setEndedManualOpen] = useState<boolean | null>(null);
  const prevAgentIdRef = useRef(agentId);

  useEffect(() => {
    if (agentId in useBackgroundTasksStore.getState().tasksBySession) return;
    void loadTasks(groupJid, agentId);
  }, [groupJid, agentId, loadTasks]);

  useEffect(() => {
    if (!includeDelegated) return;
    ensureWorkspace(groupJid, true);
  }, [groupJid, includeDelegated, ensureWorkspace]);

  useEffect(() => {
    if (prevAgentIdRef.current === agentId) return;
    prevAgentIdRef.current = agentId;
    setSelectedTaskId(focusTaskId ?? null);
    setExpandedRows({});
    setEndedManualOpen(null);
  }, [agentId, focusTaskId]);

  useEffect(() => {
    if (focusTaskId) {
      setSelectedTaskId(focusTaskId);
      onClearFocus?.();
    }
  }, [focusTaskId, onClearFocus]);

  const { attention, running, ended, all } = useMemo(
    () =>
      selectPanelBackgroundSections({
        workItems: includeDelegated ? Object.values(workItemsRecord) : [],
        sdkTasks: tasks,
        sessionId: agentId,
        includeDelegated,
      }),
    [includeDelegated, workItemsRecord, tasks, agentId],
  );

  const hasRunningSdk = useMemo(
    () => tasks.some((t) => t.status === 'running'),
    [tasks],
  );
  useTick(hasRunningSdk);

  const selectedTask = selectedTaskId
    ? (tasks.find((t) => t.id === selectedTaskId) ?? null)
    : null;

  if (selectedTask) {
    return (
      <BackgroundTaskDetail
        key={`${agentId}:${selectedTask.id}`}
        groupJid={groupJid}
        agentId={agentId}
        task={selectedTask}
        onBack={() => setSelectedTaskId(null)}
      />
    );
  }

  if (all.length === 0) {
    return (
      <Empty data-testid="background-tasks-empty" className="h-full">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Layers />
          </EmptyMedia>
          <EmptyTitle>暂无后台任务</EmptyTitle>
          <EmptyDescription>
            派发给 Worker 的任务与后台命令、监视器、子代理会统一在此实时显示。
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const toggleRow = (key: string) => {
    setExpandedRows((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const hasActive = attention.length > 0 || running.length > 0;
  // Mirror the <=2 expanded / >=3 collapsed policy for ended items when active
  // tasks are present so history never crowds live tasks.
  const endedDefaultOpen =
    !hasActive || ended.length <= BACKGROUND_DOCK_AUTO_EXPAND_MAX;
  const endedOpen = endedManualOpen ?? endedDefaultOpen;

  const renderSection = (
    label: string,
    sectionItems: UnifiedBackgroundItem[],
    toneClass?: string,
  ) => (
    <section aria-label={label} className="space-y-1.5">
      <div
        className={cn(
          'flex items-center justify-between px-1 text-caption font-medium text-muted-foreground',
          toneClass,
        )}
      >
        <span>{label}</span>
        <span className="tabular-nums">{sectionItems.length}</span>
      </div>
      <TaskRowList aria-label={label}>
        {sectionItems.map((entry) => (
          <PanelItemRow
            key={entry.key}
            entry={entry}
            expanded={!!expandedRows[entry.key]}
            onToggleExpand={() => toggleRow(entry.key)}
            onSelectSdkTask={setSelectedTaskId}
            navigate={navigate}
          />
        ))}
      </TaskRowList>
    </section>
  );

  return (
    <div
      data-testid="background-tasks-panel"
      className="h-full space-y-4 overflow-y-auto px-3 py-3 hc-scroll-pane"
    >
      {attention.length > 0 &&
        renderSection('等你处理', attention, 'text-warning')}
      {running.length > 0 && renderSection('运行中', running)}
      {ended.length > 0 && (
        <section aria-label="已结束" className="space-y-1.5">
          <button
            type="button"
            data-testid="background-tasks-ended-toggle"
            aria-expanded={endedOpen}
            onClick={() => setEndedManualOpen(!endedOpen)}
            className="flex w-full cursor-pointer items-center justify-between rounded-md px-1 py-0.5 text-caption font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11"
          >
            <span className="inline-flex items-center gap-1">
              {endedOpen ? (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronRight className="size-3.5" aria-hidden="true" />
              )}
              <span>已结束</span>
            </span>
            <span className="tabular-nums">{ended.length}</span>
          </button>
          {endedOpen && (
            <TaskRowList aria-label="已结束">
              {ended.map((entry) => (
                <PanelItemRow
                  key={entry.key}
                  entry={entry}
                  expanded={!!expandedRows[entry.key]}
                  onToggleExpand={() => toggleRow(entry.key)}
                  onSelectSdkTask={setSelectedTaskId}
                  navigate={navigate}
                />
              ))}
            </TaskRowList>
          )}
        </section>
      )}
    </div>
  );
}

function BackgroundTasksPanelWithRouter(props: BackgroundTasksPanelProps) {
  const navigate = useNavigate();
  return <BackgroundTasksPanelInner {...props} navigate={navigate} />;
}

/**
 * Unified right-sidebar Background Tasks panel (combining Persona's
 * BackgroundPanel & SubagentOverview with Beautiful UI TaskRows):
 * surfaces both multi-task delegated Workers and SDK background tasks
 * (Bash / Monitor / Subagent / Workflow) with live tail output preview.
 */
export const BackgroundTasksPanel = memo(function BackgroundTasksPanel(
  props: BackgroundTasksPanelProps,
) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <BackgroundTasksPanelWithRouter {...props} />;
  }
  return <BackgroundTasksPanelInner {...props} navigate={null} />;
});
