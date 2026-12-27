import { memo, useEffect, useMemo, useState } from 'react';
import {
  useInRouterContext,
  useNavigate,
  type NavigateFunction,
} from 'react-router-dom';
import {
  Bot,
  ChevronDown,
  ChevronUp,
  FileText,
  GitBranch,
  Layers,
  MessageSquare,
  MoreHorizontal,
  PanelRight,
  Radio,
  Square,
  Terminal,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { IconButton } from '@/components/common/IconButton';
import {
  ResponsiveMenu,
  type MenuAction,
} from '@/components/common/ResponsiveMenu';
import { PixelLoader } from '@/components/ui/bui/PixelLoader';
import { ShimmerText } from '@/components/ui/bui/ShimmerText';
import {
  TaskPill,
  TaskRowItem,
  TaskRowList,
  type TaskPillTone,
} from '@/components/ui/bui/TaskRows';
import { cn } from '@/lib/utils';
import { useIsPhone } from '../layout/phone';
import { useTick } from '../../hooks/useTick';
import { openWorkspaceSession } from '../../lib/chat-navigation';
import {
  BACKGROUND_DOCK_AUTO_EXPAND_MAX,
  createDockExpandState,
  isDockExpanded,
  reconcileDockExpandState,
  sdkKindLabel,
  selectDockBackgroundItems,
  summarizeBackgroundItems,
  type DockExpandState,
  type UnifiedBackgroundItem,
} from '../../lib/background-work';
import { formatRunElapsed } from '../../lib/run-phase';
import {
  WorkerFollowupForm,
  WorkItemPreviewDialog,
} from './WorkItemPreviewDialog';
import { MarkdownRenderer } from './MarkdownRenderer';
import { useIsGuest } from '../../stores/auth';
import {
  EMPTY_BACKGROUND_TASKS,
  useBackgroundTasksStore,
} from '../../stores/background-tasks';
import { useShellStore } from '../../stores/shell';
import { useWorkItemsStore } from '../../stores/work-items';
import type { WorkMode } from '../../work-items';
import { confirmWorkItemAction } from '../team/work-item-actions';

function sdkKindIcon(taskType: string) {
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

function UnifiedDockRow({
  groupJid,
  sessionId,
  entry,
  expanded,
  onToggleExpand,
  onOpenPreview,
  navigate,
}: {
  groupJid: string;
  sessionId: string;
  entry: UnifiedBackgroundItem;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenPreview: (id: string) => void;
  navigate: NavigateFunction | null;
}) {
  const [followupOpen, setFollowupOpen] = useState(false);
  const isPhone = useIsPhone();
  const workItem = entry.workItem;
  const sdkTask = entry.sdkTask;
  const busy = useWorkItemsStore((s) =>
    workItem ? !!s.busy[workItem.id] : false,
  );

  if (workItem) {
    const stoppable = workItem.status === 'open';
    const canFollowup = stoppable && workItem.origin === 'delegated';
    const openWorker = () =>
      navigate &&
      openWorkspaceSession(
        navigate,
        { jid: workItem.workspaceJid, folder: workItem.workspaceFolder },
        workItem.agentId,
      );
    const openDetail = () => onOpenPreview(workItem.id);
    const stopWorker = () => void confirmWorkItemAction(workItem, 'stop');
    const tone = pillToneForStatus(entry.status);
    const detailText = workItem.attention ?? workItem.lastSummary;

    const expandable = !!detailText || canFollowup;
    return (
      <TaskRowItem
        data-bg-dock-item={entry.key}
        data-bg-kind="delegated"
        status={entry.status}
        badgeText={workItem.seq}
        title={entry.title}
        subtitle={!expanded ? entry.subtitle : undefined}
        subtitleTitle={!expanded ? entry.subtitle : undefined}
        pills={
          <>
            {tone && <TaskPill tone={tone}>{entry.statusLabel}</TaskPill>}
            {entry.missingEvidence && (
              <TaskPill tone="warning">缺验证</TaskPill>
            )}
          </>
        }
        expanded={expanded}
        onToggle={
          expandable
            ? () => {
                setFollowupOpen(false);
                onToggleExpand();
              }
            : undefined
        }
        onSelect={!expandable && navigate ? openWorker : undefined}
        detail={
          expandable ? (
            <div className="space-y-1.5">
              {detailText && (
                <div className="min-w-0 text-caption leading-5 text-foreground/90 [--md-table-bg:var(--surface-raised)]">
                  <MarkdownRenderer
                    content={detailText}
                    groupJid={workItem.workspaceJid}
                    variant="chat"
                  />
                </div>
              )}
              {expanded && canFollowup && (
                <WorkerFollowupForm
                  id={workItem.id}
                  busy={busy}
                  compact
                  open={followupOpen}
                  onOpenChange={setFollowupOpen}
                  hideToggleWhenOpen
                />
              )}
            </div>
          ) : undefined
        }
        actions={
          isPhone ? (
            <ResponsiveMenu
              title={entry.title}
              groups={[
                [
                  {
                    label: '详情预览',
                    icon: FileText,
                    onSelect: openDetail,
                  },
                  {
                    label: '查看 Worker 会话',
                    icon: MessageSquare,
                    disabled: !navigate,
                    onSelect: openWorker,
                  },
                ],
                stoppable
                  ? [
                      {
                        label: '停止',
                        icon: Square,
                        destructive: true,
                        disabled: busy,
                        onSelect: stopWorker,
                      } satisfies MenuAction,
                    ]
                  : [],
              ]}
              trigger={
                <IconButton
                  label={`${entry.title} 的操作`}
                  icon={<MoreHorizontal />}
                  hideTooltip
                  className="text-muted-foreground"
                />
              }
            />
          ) : (
            <>
              <Button variant="ghost" size="xs" onClick={openDetail}>
                详情
              </Button>
              {canFollowup && (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  onClick={() => {
                    if (!expanded) onToggleExpand();
                    setFollowupOpen(true);
                  }}
                >
                  引导
                </Button>
              )}
              <Button
                variant="ghost"
                size="xs"
                disabled={!navigate}
                onClick={openWorker}
              >
                查看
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
            </>
          )
        }
      />
    );
  }

  if (!sdkTask) return null;

  const KindIcon = sdkKindIcon(sdkTask.taskType);
  const tone = pillToneForStatus(entry.status);
  const elapsedSec = Math.max(
    0,
    Math.floor(((sdkTask.endedAt ?? Date.now()) - sdkTask.startedAt) / 1000),
  );
  const openOutput = () =>
    useShellStore
      .getState()
      .requestBackgroundPanel(groupJid, sessionId, sdkTask.id);

  const isSubagentOrWorkflow =
    sdkTask.taskType === 'local_agent' ||
    sdkTask.taskType === 'remote_agent' ||
    sdkTask.taskType === 'in_process_teammate' ||
    sdkTask.taskType === 'local_workflow';

  return (
    <TaskRowItem
      data-bg-dock-item={entry.key}
      data-bg-kind="sdk"
      status={entry.status}
      leadingIcon={<KindIcon className="size-3" aria-hidden="true" />}
      title={sdkTask.title}
      subtitle={entry.subtitle}
      meta={formatRunElapsed(elapsedSec)}
      pills={
        <>
          <TaskPill tone="neutral">{sdkKindLabel(sdkTask.taskType)}</TaskPill>
          {tone && <TaskPill tone={tone}>{entry.statusLabel}</TaskPill>}
        </>
      }
      onSelect={openOutput}
      actions={
        <Button variant="ghost" size="xs" onClick={openOutput}>
          {isSubagentOrWorkflow ? '查看' : '输出'}
        </Button>
      }
    />
  );
}

interface BackgroundWorkDockProps {
  groupJid: string;
  sessionId: string;
  workMode?: WorkMode;
  personWroteAt: number;
}

function RoutedDock(props: BackgroundWorkDockProps) {
  const navigate = useNavigate();
  return <BackgroundWorkDockInner {...props} navigate={navigate} />;
}

/**
 * Composer-docked background work shelf (combining Alma's capsule bar, Hermes's
 * collapsible composer status stack, Persona's unified overview, and Beautiful
 * UI's TaskRows & PixelLoader):
 *
 * - Sits directly above the composer — NEVER inside MessageList's scroll flow,
 *   so many parallel tasks cannot push StreamingDisplay off-screen or have
 *   their bottom borders clipped by overflow-y-clip.
 * - Auto-expand rule: <= 2 active items expand by default; >= 3 collapse to a
 *   single crisp bar with fail-visible attention/failure badges and a bounded
 *   scrollable drawer when expanded.
 */
export const BackgroundWorkDock = memo(function BackgroundWorkDock(
  props: BackgroundWorkDockProps,
) {
  return useInRouterContext() ? (
    <RoutedDock {...props} />
  ) : (
    <BackgroundWorkDockInner {...props} navigate={null} />
  );
});

function BackgroundWorkDockInner({
  groupJid,
  sessionId,
  workMode,
  personWroteAt,
  navigate,
}: BackgroundWorkDockProps & { navigate: NavigateFunction | null }) {
  const isGuest = useIsGuest();
  const includeDelegated = workMode === 'multi' && !isGuest;
  const ensureWorkspace = useWorkItemsStore((s) => s.ensureWorkspace);

  useEffect(() => {
    if (!includeDelegated) return;
    ensureWorkspace(groupJid, true);
  }, [groupJid, includeDelegated, ensureWorkspace]);

  const workItemsRecord = useWorkItemsStore((s) => s.items);
  const sdkTasks = useBackgroundTasksStore(
    (s) => s.tasksBySession[sessionId] ?? EMPTY_BACKGROUND_TASKS,
  );

  const items = useMemo(() => {
    if (isGuest) return [];
    return selectDockBackgroundItems({
      workItems: includeDelegated ? Object.values(workItemsRecord) : [],
      sdkTasks,
      sessionId,
      personWroteAt,
      includeDelegated,
    });
  }, [
    isGuest,
    includeDelegated,
    workItemsRecord,
    sdkTasks,
    sessionId,
    personWroteAt,
  ]);

  const summary = useMemo(() => summarizeBackgroundItems(items), [items]);
  const hasRunningSdk = useMemo(
    () => items.some((i) => i.kind === 'sdk' && i.status === 'running'),
    [items],
  );
  useTick(hasRunningSdk);

  const [expandState, setExpandState] = useState<DockExpandState>(() =>
    createDockExpandState(items.length),
  );
  const [previewItemId, setPreviewItemId] = useState<string | null>(null);
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>({});

  // Reset per-session manual disclosure state if rendered without a changing key.
  useEffect(() => {
    setExpandState(createDockExpandState(items.length));
    setExpandedRows({});
    setPreviewItemId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset only on session switch
  }, [sessionId]);

  // Commit bucket transitions (0 <-> 1..2 <-> 3+) back into state so stale
  // manual overrides never survive round-trips like 2 -> 3 -> 2 or 2 -> 0 -> 1.
  useEffect(() => {
    setExpandState((prev) => reconcileDockExpandState(prev, items.length));
  }, [items.length]);

  const reconciledState = reconcileDockExpandState(expandState, items.length);
  const expanded = isDockExpanded(reconciledState, items.length);

  if (isGuest || items.length === 0) return null;

  const toggleDrawer = () => {
    setExpandState({
      bucket: reconciledState.bucket,
      manualOverride: !expanded,
    });
  };

  const toggleRow = (key: string) => {
    setExpandedRows((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openPanel = () => {
    useShellStore.getState().requestBackgroundPanel(groupJid, sessionId);
  };

  const hasActive = summary.running > 0 || summary.attention > 0;
  const isOverflowList = items.length > BACKGROUND_DOCK_AUTO_EXPAND_MAX;

  return (
    <section
      aria-label="后台任务"
      data-testid="background-work-dock"
      data-expanded={String(expanded)}
      data-item-count={items.length}
      className="mb-1.5 font-sans"
    >
      <div className="overflow-hidden rounded-xl bg-surface-raised/95 ring-1 ring-surface-border shadow-card backdrop-blur-sm">
        {/* Unified header / collapsed capsule bar */}
        <div
          className={cn(
            'flex min-h-9 items-center gap-1.5 px-2.5 py-1 transition-colors',
            expanded && 'border-b border-surface-border',
          )}
        >
          <button
            type="button"
            data-testid="background-work-dock-toggle"
            aria-expanded={expanded}
            onClick={toggleDrawer}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5 text-left text-caption outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"
          >
            {summary.running > 0 ? (
              <PixelLoader variant="drive" className="text-primary-text" />
            ) : (
              <Layers
                className={cn(
                  'size-3.5 shrink-0',
                  summary.attention > 0
                    ? 'text-warning'
                    : summary.failed > 0
                      ? 'text-error'
                      : 'text-muted-foreground',
                )}
                aria-hidden="true"
              />
            )}
            <span className="shrink-0 font-medium text-foreground">
              <ShimmerText active={summary.running > 0}>后台任务</ShimmerText>
            </span>
            <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-muted-foreground tabular-nums">
              {summary.attention > 0 && (
                <span className="font-medium text-warning">
                  · {summary.attention} 个等你处理
                </span>
              )}
              {summary.failed > 0 && (
                <span className="font-medium text-error">
                  · {summary.failed} 个失败
                </span>
              )}
              {summary.running > 0 && <span>· {summary.running} 个进行中</span>}
              {!hasActive && summary.failed === 0 && (
                <span>· {summary.total} 个已结束</span>
              )}
            </span>
            <span className="ml-auto inline-flex shrink-0 items-center gap-1 text-micro text-faint-foreground">
              <span className="hidden sm:inline">
                {expanded ? '收起' : `展开 (${items.length})`}
              </span>
              {expanded ? (
                <ChevronDown className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronUp className="size-3.5" aria-hidden="true" />
              )}
            </span>
          </button>

          <IconButton
            label="在侧栏打开后台任务"
            icon={<PanelRight />}
            size="icon-xs"
            onClick={openPanel}
            className="text-muted-foreground"
          />
        </div>

        {/* Expandable drawer body — bounded scrollable height when >= 3 items */}
        {expanded && (
          <div
            data-testid="background-work-dock-list"
            className={cn(
              isOverflowList &&
                'max-h-[min(36vh,20rem)] overflow-y-auto hc-scroll-pane phone:max-h-[28vh]',
            )}
          >
            <TaskRowList
              aria-label="后台任务列表"
              className="rounded-none bg-transparent shadow-none ring-0"
            >
              {items.map((entry) => (
                <UnifiedDockRow
                  key={entry.key}
                  groupJid={groupJid}
                  sessionId={sessionId}
                  entry={entry}
                  navigate={navigate}
                  onOpenPreview={setPreviewItemId}
                  expanded={!!expandedRows[entry.key]}
                  onToggleExpand={() => toggleRow(entry.key)}
                />
              ))}
            </TaskRowList>
          </div>
        )}
      </div>
      {previewItemId && (
        <WorkItemPreviewDialog
          item={workItemsRecord[previewItemId] ?? null}
          open
          onOpenChange={(open) => {
            if (!open) setPreviewItemId(null);
          }}
          navigate={navigate}
        />
      )}
    </section>
  );
}
