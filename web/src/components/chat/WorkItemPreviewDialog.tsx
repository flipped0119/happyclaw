import { useEffect, useMemo, useState } from 'react';
import type { NavigateFunction } from 'react-router-dom';
import { ExternalLink, MessageSquare, Square } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { openWorkspaceSession } from '@/lib/chat-navigation';
import {
  formatWorkTime,
  workItemHref,
  workItemSource,
  workItemTitle,
  workOriginWords,
  workStageLabel,
  workStageVariant,
  WORK_EVENT_LABELS,
  WORK_REPORT_LABELS,
} from '@/lib/team-mode';
import { cn } from '@/lib/utils';
import { useWorkItemsStore } from '@/stores/work-items';
import type { WorkItemView, WorkReportState } from '@/work-items';
import { confirmWorkItemAction } from '../team/work-item-actions';
import { MarkdownRenderer } from './MarkdownRenderer';

export function WorkerFollowupForm({
  id,
  busy,
  defaultOpen = false,
  compact = false,
  open: controlledOpen,
  onOpenChange,
  hideToggleWhenOpen = false,
}: {
  id: string;
  busy: boolean;
  defaultOpen?: boolean;
  compact?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideToggleWhenOpen?: boolean;
}) {
  const followupItem = useWorkItemsStore((s) => s.followupItem);
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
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
      {(!open || !hideToggleWhenOpen) && (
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
      )}
      {open &&
        (hideToggleWhenOpen ? (
          <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-surface-border bg-background/70 px-2 py-1.5 transition-colors focus-within:border-ring/50 focus-within:ring-2 focus-within:ring-ring/20 phone:flex-wrap">
            <Input
              autoFocus={!defaultOpen}
              data-worker-followup=""
              aria-label="引导或跟进内容"
              className="h-7 min-w-0 flex-1 border-0 bg-transparent px-1.5 text-body text-foreground shadow-none focus-visible:ring-0 phone:h-11 phone:text-base"
              data-testid="work-item-followup-input"
              placeholder="向运行中的任务插话引导或排队跟进（Enter 发送）…"
              value={followupText}
              disabled={busy}
              onChange={(e) => setFollowupText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
                  return;
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  if (controlledOpen !== undefined) {
                    close();
                  } else {
                    setFollowupText('');
                  }
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  void submit(true);
                }
              }}
            />
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="outline"
                size="xs"
                data-testid="work-item-followup-queue"
                disabled={busy || !trimmed}
                onClick={() => void submit(false)}
              >
                排队跟进
              </Button>
              <Button
                size="xs"
                data-testid="work-item-followup-steer"
                disabled={busy || !trimmed}
                onClick={() => void submit(true)}
              >
                插话引导
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex min-w-0 basis-full flex-wrap items-center gap-1.5 pt-1">
            <Input
              autoFocus={!defaultOpen}
              data-worker-followup=""
              aria-label="引导或跟进内容"
              className={cn(
                'min-w-0 flex-1 text-foreground',
                compact && 'h-7 md:text-caption phone:h-11 phone:text-base',
              )}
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
            <div className="flex shrink-0 items-center gap-1">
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
          </div>
        ))}
    </>
  );
}

const PREVIEW_EVENT_LIMIT = 8;

export function WorkItemPreviewDialog({
  item,
  open,
  onOpenChange,
  navigate,
}: {
  item: WorkItemView | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  navigate?: NavigateFunction | null;
}) {
  const id = open ? item?.id : undefined;
  const activeItem =
    useWorkItemsStore((s) => (id ? s.items[id] : undefined)) ?? item;
  const detail = useWorkItemsStore((s) => (id ? s.details[id] : undefined));
  const busy = useWorkItemsStore((s) => (id ? !!s.busy[id] : false));
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!id) return;
    let current = true;
    setFailed(false);
    void useWorkItemsStore
      .getState()
      .loadDetail(id)
      .catch(() => {
        if (current) setFailed(true);
      });
    return () => {
      current = false;
    };
  }, [id, attempt]);

  const events = useMemo(
    () =>
      detail?.events
        .slice()
        .sort(
          (a, b) =>
            Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id,
        )
        .slice(0, PREVIEW_EVENT_LIMIT),
    [detail?.events],
  );

  if (!activeItem) return null;
  const summary = activeItem.attention ?? activeItem.lastSummary;
  const normalizedSummary = summary?.trim() ?? '';
  const source = workItemSource(activeItem);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        overlayClassName="backdrop-blur-none bg-black/30"
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        data-testid="work-item-preview-dialog"
        onEscapeKeyDown={(event) => {
          // Radix listens in capture before the input can stop propagation.
          if (
            event.target instanceof HTMLInputElement &&
            event.target.hasAttribute('data-worker-followup')
          )
            event.preventDefault();
        }}
      >
        <DialogHeader className="min-w-0 shrink-0 border-b border-surface-border px-5 pt-4 pr-11 pb-3">
          <DialogTitle className="flex flex-wrap items-center gap-2 leading-snug">
            <span className="break-words">{workItemTitle(activeItem)}</span>
            <Badge variant={workStageVariant(activeItem)}>
              {workStageLabel(activeItem)}
            </Badge>
          </DialogTitle>
          <DialogDescription className="break-words text-caption tabular-nums">
            {activeItem.workspaceName}
            {source && ` · ${source}`}
            {' · '}创建 {formatWorkTime(activeItem.createdAt)} · 更新{' '}
            {formatWorkTime(activeItem.updatedAt)}
            {activeItem.endedAt &&
              ` · 结束 ${formatWorkTime(activeItem.endedAt)}`}
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4 hc-scroll-pane [contain:layout_style]">
          {summary && (
            <div
              className={cn(
                'min-w-0 text-body [--md-table-bg:var(--surface-raised)]',
                activeItem.stage === 'failed' || activeItem.outcome === 'failed'
                  ? 'border-l-2 border-error pl-3 text-error'
                  : activeItem.attention || activeItem.stage === 'blocked'
                    ? 'border-l-2 border-warning pl-3 text-warning'
                    : 'text-foreground',
              )}
            >
              <MarkdownRenderer
                content={summary}
                groupJid={activeItem.workspaceJid}
                variant="chat"
              />
            </div>
          )}
          {activeItem.status === 'open' &&
            activeItem.origin === 'delegated' && (
              <div className="border-t border-surface-border pt-4">
                <WorkerFollowupForm
                  key={activeItem.id}
                  id={activeItem.id}
                  busy={busy}
                  defaultOpen
                  hideToggleWhenOpen
                />
              </div>
            )}
          <section className="space-y-2.5 border-t border-surface-border pt-4 text-caption">
            <h3 className="font-medium text-label text-foreground">时间线</h3>
            {failed && (
              <div role="alert" className="flex items-center gap-2 text-error">
                加载任务详情失败
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setAttempt((n) => n + 1)}
                >
                  重试
                </Button>
              </div>
            )}
            {!detail && !failed && (
              <p className="flex items-center gap-1.5 text-muted-foreground">
                <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
                正在加载…
              </p>
            )}
            {events?.length === 0 && (
              <p className="text-muted-foreground">暂无事件。</p>
            )}
            {!!events?.length && (
              <ol className="space-y-3 border-l border-surface-border pl-3.5">
                {events.map((event) => {
                  const trimmedEventText = event.text?.trim() ?? '';
                  const sameAsSummary =
                    normalizedSummary.length > 0 &&
                    trimmedEventText === normalizedSummary;
                  return (
                    <li key={event.id} className="space-y-1">
                      <div className="flex flex-wrap items-baseline gap-x-1.5 text-label text-foreground">
                        {WORK_EVENT_LABELS[event.kind] ?? event.kind}
                        {event.kind === 'report' && event.state && (
                          <span className="text-caption text-muted-foreground">
                            {WORK_REPORT_LABELS[event.state as WorkReportState]}
                          </span>
                        )}
                        <time
                          className="text-caption text-faint-foreground tabular-nums"
                          dateTime={event.createdAt}
                        >
                          {formatWorkTime(event.createdAt)}
                        </time>
                      </div>
                      {trimmedEventText &&
                        (sameAsSummary ? (
                          <p className="text-caption text-faint-foreground">
                            内容同上方结果摘要
                          </p>
                        ) : (
                          <div className="min-w-0 text-caption text-muted-foreground [--md-table-bg:var(--surface-raised)]">
                            <MarkdownRenderer
                              content={trimmedEventText}
                              groupJid={activeItem.workspaceJid}
                              variant="chat"
                            />
                          </div>
                        ))}
                    </li>
                  );
                })}
              </ol>
            )}
            {detail && detail.events.length > PREVIEW_EVENT_LIMIT && (
              <p className="text-muted-foreground">
                仅显示最近 {PREVIEW_EVENT_LIMIT} 条（共 {detail.events.length}{' '}
                条），更多请打开完整页查看。
              </p>
            )}
          </section>
        </div>
        <DialogFooter className="mx-0 mb-0 shrink-0 flex-row items-center justify-between gap-2 rounded-b-xl border-t border-surface-border bg-surface-raised px-5 py-3">
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground"
            disabled={!navigate}
            onClick={() => {
              navigate?.(workItemHref(activeItem.id));
              onOpenChange(false);
            }}
          >
            <ExternalLink />
            打开完整页
          </Button>
          <div className="flex items-center gap-2">
            {activeItem.status === 'open' && (
              <Button
                variant="ghost"
                size="sm"
                className="text-error hover:bg-error-bg hover:text-error"
                disabled={busy}
                onClick={() => void confirmWorkItemAction(activeItem, 'stop')}
              >
                <Square />
                停止
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={!navigate}
              onClick={() => {
                if (!navigate) return;
                openWorkspaceSession(
                  navigate,
                  {
                    jid: activeItem.workspaceJid,
                    folder: activeItem.workspaceFolder,
                  },
                  activeItem.agentId,
                );
                onOpenChange(false);
              }}
            >
              <MessageSquare />
              {`查看 ${workOriginWords(activeItem).session}`}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
