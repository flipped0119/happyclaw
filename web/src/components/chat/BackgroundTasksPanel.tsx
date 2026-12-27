import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useInRouterContext,
  useNavigate,
  type NavigateFunction,
} from 'react-router-dom';
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  GitBranch,
  Layers,
  Radio,
  RefreshCw,
  Terminal,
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
import { IconButton } from '@/components/common/IconButton';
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

function formatDurationSeconds(startedAt: number, endedAt?: number): string {
  const end = endedAt ?? Date.now();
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
  useTick(running);
  const subagent = isSubagentTaskType(task.taskType);
  const shellLike = isShellOrMonitorTaskType(task.taskType);
  const liveStreamTask = useChatStore(
    (s) => s.agentStreaming[agentId]?.taskStates[task.id],
  );
  const canPollShellOutput = Boolean(task.hasOutputFile || task.hasLiveOutput);
  const [commandExpanded, setCommandExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [output, setOutput] = useState<BackgroundTaskOutputTail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const followBottomRef = useRef(true);
  const reqIdRef = useRef(0);

  const loadOutput = useCallback(async () => {
    if (!subagent && !canPollShellOutput) return;
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const res = await fetchBackgroundTaskOutputTail(
        groupJid,
        agentId,
        task.id,
      );
      if (reqId !== reqIdRef.current) return;
      setOutput(res);
      setError(null);
    } catch {
      if (reqId !== reqIdRef.current) return;
      if (!subagent) setError('无法读取后台任务输出');
    } finally {
      if (reqId === reqIdRef.current) setLoading(false);
    }
  }, [groupJid, agentId, task.id, subagent, canPollShellOutput]);

  // For shell/monitor tasks: poll live while running, and re-run once on
  // transition to ended to fetch the final tail.
  // For subagent tasks: live deltas stream over WebSocket into `liveStreamTask`;
  // fetch the server-retained trace once on open and once when ended so page
  // reloads and post-turn inspection always retain the full subagent activity.
  useEffect(() => {
    if (!subagent && !canPollShellOutput) return;
    let active = true;
    const tick = async () => {
      if (!active) return;
      await loadOutput();
    };
    void tick();
    if (!running || subagent) {
      return () => {
        active = false;
      };
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) void tick();
    }, OUTPUT_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [subagent, canPollShellOutput, running, loadOutput]);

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

  useEffect(() => {
    const el = outputRef.current;
    if (!el || !followBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [output?.text]);

  const handleCopyCommand = async () => {
    if (!task.command) return;
    try {
      await navigator.clipboard.writeText(task.command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error('复制失败');
    }
  };

  const KindIcon = taskKindIcon(task.taskType);
  const kindLabel = sdkKindLabel(task.taskType);
  const st = statusMeta(task.status);
  const duration = formatDurationSeconds(task.startedAt, task.endedAt);
  const subagentType = liveStreamTask?.subagentType || task.subagentType;
  const lastToolName = liveStreamTask?.lastToolName || task.lastToolName;
  const summaryText = liveStreamTask?.latestSummary || task.summary;
  const usage = liveStreamTask?.usage || task.usage;
  const hasSubagentBody =
    mergedSubagentTask !== null && subAgentHasBody(mergedSubagentTask);

  return (
    <div
      data-testid="background-task-detail"
      className="flex h-full min-h-0 flex-col bg-background"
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

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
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

        {task.command && (
          <Collapsible
            open={commandExpanded}
            onOpenChange={setCommandExpanded}
            className="overflow-hidden rounded-xl bg-surface-raised ring-1 ring-surface-border"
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
                {copied ? (
                  <Check className="size-3" />
                ) : (
                  <Copy className="size-3" />
                )}
                {copied ? '已复制' : '复制'}
              </Button>
            </div>
            {!commandExpanded && (
              <pre className="line-clamp-2 overflow-hidden border-t border-surface-border px-3 py-2 font-mono text-micro text-muted-foreground whitespace-pre-wrap break-all">
                {task.command}
              </pre>
            )}
            <CollapsibleContent>
              <pre className="overflow-x-auto border-t border-surface-border px-3 py-2 font-mono text-micro text-foreground whitespace-pre-wrap break-all">
                {task.command}
              </pre>
            </CollapsibleContent>
          </Collapsible>
        )}

        {summaryText && (
          <div className="rounded-xl bg-surface-raised px-3 py-2 text-caption text-foreground ring-1 ring-surface-border whitespace-pre-wrap break-words">
            {summaryText}
          </div>
        )}

        {task.taskType === 'local_workflow' && liveStreamTask?.workflowRun ? (
          <WorkflowRunCard run={liveStreamTask.workflowRun} />
        ) : subagent ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-muted-foreground">
                {running ? '实时活动' : '执行记录'}
              </span>
              <Button
                variant="ghost"
                size="xs"
                disabled={loading}
                onClick={() => void loadOutput()}
              >
                <RefreshCw
                  className={cn('size-3', loading && 'animate-spin')}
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
                      : loading
                        ? '正在读取执行记录…'
                        : '暂无子代理执行详情'}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption font-medium text-muted-foreground">
                实时输出
                {output?.truncated
                  ? output.liveSource === 'sdk_control'
                    ? '（仅显示最后 8 KB）'
                    : '（仅显示最后 64 KB）'
                  : ''}
              </span>
              {canPollShellOutput && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={loading}
                  onClick={() => void loadOutput()}
                >
                  <RefreshCw
                    className={cn('size-3', loading && 'animate-spin')}
                  />
                  刷新
                </Button>
              )}
            </div>

            {(!canPollShellOutput && running && shellLike) ||
            output?.waiting ? (
              <Empty className="rounded-xl border border-surface-border bg-surface-raised py-6">
                <EmptyHeader>
                  <EmptyDescription>正在等待命令输出…</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : !canPollShellOutput ? (
              <Empty className="rounded-xl border border-surface-border bg-surface-raised py-6">
                <EmptyHeader>
                  <EmptyDescription>该任务没有可预览的输出</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : error ? (
              <div className="rounded-xl bg-surface-raised px-3 py-4 text-center text-caption text-error ring-1 ring-surface-border">
                {error}
              </div>
            ) : output?.binary ? (
              <Empty className="rounded-xl border border-surface-border bg-surface-raised py-6">
                <EmptyHeader>
                  <EmptyDescription>
                    输出包含二进制内容，无法直接预览
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : output?.missing ? (
              <Empty className="rounded-xl border border-surface-border bg-surface-raised py-6">
                <EmptyHeader>
                  <EmptyDescription>输出文件尚未生成或已清理</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <pre
                ref={outputRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  followBottomRef.current =
                    el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                }}
                className="max-h-96 min-h-32 overflow-auto rounded-xl bg-surface-raised p-3 font-mono text-micro leading-5 text-foreground ring-1 ring-surface-border whitespace-pre-wrap break-words"
              >
                {output?.text || (loading ? '正在读取输出…' : '暂无输出')}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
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
    const stoppable = workItem.status === 'open';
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
