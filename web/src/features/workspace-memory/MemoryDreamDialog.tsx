import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Eye,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
} from 'lucide-react';
import { toast } from 'sonner';

import { api } from '@/api/client';
import { SessionModelChoiceField } from '@/components/chat/SessionModelChoiceField';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { ModelChoice } from '@/lib/session-model-choice';
import { confirmDialog } from '@/stores/confirm';
import { errorMessageOr } from '@/utils/error';
import {
  KIND_META,
  memoryDreamConfigPath,
  memoryDreamPath,
  memoryDreamRunPath,
  memoryDreamUndoPath,
  type MemoryDreamConfig,
  type MemoryDreamMode,
  type MemoryDreamPlannedOperation,
  type MemoryDreamRunRecord,
  type WorkspaceMemoryDreamRunResponse,
  type WorkspaceMemoryDreamStatus,
} from './model';

interface MemoryDreamDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceJid: string;
  workspaceName: string;
  onMutated: () => Promise<void> | void;
}

type BadgeVariant = 'default' | 'secondary' | 'outline' | 'destructive';

const OP_LABELS: Record<
  MemoryDreamPlannedOperation['op'],
  { label: string; variant: BadgeVariant }
> = {
  create: { label: '新增', variant: 'default' },
  update: { label: '合并/更新', variant: 'secondary' },
  supersede: { label: '标记过时', variant: 'outline' },
  forget: { label: '清理删除', variant: 'destructive' },
};

const STATUS_LABELS: Record<
  MemoryDreamRunRecord['status'],
  { label: string; variant: BadgeVariant }
> = {
  running: { label: '整理中', variant: 'secondary' },
  changed: { label: '已应用', variant: 'default' },
  no_change: { label: '无需变更', variant: 'outline' },
  blocked: { label: '熔断拦截', variant: 'destructive' },
  failed: { label: '失败', variant: 'destructive' },
  dry_run: { label: '仅预览', variant: 'secondary' },
};

const GATE_LABELS: Record<string, string> = {
  disabled: '自动整理已关闭',
  cooldown: '冷却期内',
  failure_backoff: '上次失败/熔断，退避等待中',
  conversation_busy: '工作区会话运行中',
  insufficient_sessions: '新增活跃会话数未达阈值',
  no_delta: '暂无新增对话或记忆变动',
};

function formatTime(iso: string | null): string {
  if (!iso) return '从未';
  const ts = Date.parse(iso);
  return Number.isFinite(ts)
    ? new Date(ts).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    : iso;
}

export function MemoryDreamDialog({
  open,
  onOpenChange,
  workspaceJid,
  workspaceName,
  onMutated,
}: MemoryDreamDialogProps) {
  const [status, setStatus] = useState<WorkspaceMemoryDreamStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState<'dry_run' | 'apply' | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [previewRun, setPreviewRun] = useState<MemoryDreamRunRecord | null>(
    null,
  );
  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<MemoryDreamMode>('propose');
  const [minHours, setMinHours] = useState('24');
  const [minSessions, setMinSessions] = useState('5');
  const [modelChoice, setModelChoice] = useState<ModelChoice | null>(null);
  const loadGenRef = useRef(0);

  const syncForm = useCallback((cfg: MemoryDreamConfig) => {
    setEnabled(cfg.enabled);
    setMode(cfg.mode);
    setMinHours(String(cfg.minHours));
    setMinSessions(String(cfg.minSessions));
    setModelChoice(
      cfg.modelConfigId
        ? {
            modelConfigId: cfg.modelConfigId,
            model: cfg.model ?? null,
            effort: null,
          }
        : null,
    );
  }, []);

  const loadStatus = useCallback(async () => {
    if (!workspaceJid) return;
    const gen = ++loadGenRef.current;
    setLoading(true);
    try {
      const loaded = await api.get<WorkspaceMemoryDreamStatus>(
        memoryDreamPath(workspaceJid),
      );
      if (loadGenRef.current !== gen) return;
      setStatus(loaded);
      syncForm(loaded.config);
    } catch (error) {
      if (loadGenRef.current === gen) {
        toast.error(errorMessageOr(error, '加载自动整理状态失败'));
      }
    } finally {
      if (loadGenRef.current === gen) setLoading(false);
    }
  }, [workspaceJid, syncForm]);

  useEffect(() => {
    if (open) {
      setPreviewRun(null);
      void loadStatus();
    }
  }, [open, loadStatus]);

  const handleSaveConfig = async (
    override?: Partial<MemoryDreamConfig>,
  ): Promise<void> => {
    if (!workspaceJid) return;
    const hours = override?.minHours ?? Number.parseInt(minHours, 10);
    const sessions = override?.minSessions ?? Number.parseInt(minSessions, 10);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
      toast.error('冷却时间需为 1–720 之间的整数小时');
      return;
    }
    if (!Number.isInteger(sessions) || sessions < 1 || sessions > 100) {
      toast.error('最少活跃会话数需为 1–100 之间的整数');
      return;
    }
    setSaving(true);
    try {
      const res = await api.patch<{ config: MemoryDreamConfig }>(
        memoryDreamConfigPath(workspaceJid),
        {
          enabled: override?.enabled ?? enabled,
          mode: override?.mode ?? mode,
          minHours: hours,
          minSessions: sessions,
          modelConfigId:
            override?.modelConfigId !== undefined
              ? override.modelConfigId
              : (modelChoice?.modelConfigId ?? null),
          model:
            override?.model !== undefined
              ? override.model
              : (modelChoice?.model ?? null),
        },
      );
      syncForm(res.config);
      toast.success('自动整理配置已更新');
      await loadStatus();
    } catch (error) {
      toast.error(errorMessageOr(error, '保存自动整理配置失败'));
    } finally {
      setSaving(false);
    }
  };

  const handleRun = async (dryRun: boolean, allowHighChurn = false) => {
    if (!workspaceJid || running) return;
    setRunning(dryRun ? 'dry_run' : 'apply');
    try {
      const res = await api.post<WorkspaceMemoryDreamRunResponse>(
        memoryDreamRunPath(workspaceJid),
        { dryRun, force: true, allowHighChurn },
      );
      if (res.run) {
        if (dryRun) {
          setPreviewRun(res.run);
          toast.success(
            res.run.operations.length > 0
              ? `预览完成：发现 ${res.run.operations.length} 项建议变更`
              : '预览完成：当前记忆结构清晰，无需变更',
          );
        } else if (res.run.status === 'blocked') {
          setPreviewRun(res.run);
          toast.warning('触发安全熔断（移除比例 >40%），请先预览确认');
        } else if (res.run.status === 'changed') {
          setPreviewRun(null);
          toast.success('记忆整理已应用，随时可在历史中一键撤回');
          await onMutated();
        } else {
          setPreviewRun(null);
          toast.success('整理完成：当前无需变更');
        }
      }
      await loadStatus();
    } catch (error) {
      toast.error(
        errorMessageOr(error, dryRun ? '预览整理失败' : '执行记忆整理失败'),
      );
    } finally {
      setRunning(null);
    }
  };

  const handleUndo = async (run: MemoryDreamRunRecord) => {
    if (!workspaceJid || undoingId) return;
    const ok = await confirmDialog({
      title: '撤回这次记忆整理？',
      message:
        '将逆序恢复本批整理修改、替代或删除的条目。若条目在整理后被手改，撤回将中止以保护手改。',
      confirmText: '确认撤回',
    });
    if (!ok) return;
    setUndoingId(run.id);
    try {
      const res = await api.post<{ restoredCount: number }>(
        memoryDreamUndoPath(workspaceJid, run.id),
        {},
      );
      toast.success(`已撤回本次整理（恢复 ${res.restoredCount} 项变更）`);
      await onMutated();
      await loadStatus();
    } catch (error) {
      toast.error(errorMessageOr(error, '撤回整理失败'));
      await loadStatus();
    } finally {
      setUndoingId(null);
    }
  };

  const metricCards = status
    ? [
        {
          label: '活跃记忆预算',
          value: `${status.metrics.activeMemoryCount} / ${status.metrics.directoryMaxEntries} 条`,
          sub: `${status.metrics.directoryChars} / ${status.metrics.directoryMaxChars} 字`,
        },
        {
          label: '待整理增量',
          value: `${status.metrics.pendingSessions} 会话`,
          sub: `${status.metrics.pendingOwnerMessages} 条主人消息`,
        },
        {
          label: '上次成功整理',
          value: formatTime(status.state.lastConsolidatedAt),
          sub: status.state.running ? '正在整理中' : '空闲',
        },
        {
          label: '自动门禁状态',
          value: status.metrics.gate.allowed
            ? '满足自动触发'
            : GATE_LABELS[status.metrics.gate.reason ?? ''] ||
              status.metrics.gate.reason ||
              '等待中',
          sub: status.metrics.gate.nextEligibleAt
            ? `下次 ${formatTime(status.metrics.gate.nextEligibleAt)}`
            : null,
        },
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="size-4 text-muted-foreground" />
            自动记忆整理（Auto Dream）
          </DialogTitle>
          <DialogDescription>
            {workspaceName} ·
            按需或定期盘点存量记忆与近期主人对话，合并碎片并消解过时事实，所有批量改动支持一键撤回。
          </DialogDescription>
        </DialogHeader>

        {loading && !status ? (
          <div className="flex items-center justify-center py-10 text-caption text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" />
            正在读取工作区整理状态…
          </div>
        ) : (
          <div className="space-y-4">
            {metricCards.length > 0 && (
              <div className="grid grid-cols-2 gap-3 rounded-lg bg-surface-raised p-3 ring-1 ring-surface-border sm:grid-cols-4">
                {metricCards.map((c) => (
                  <div key={c.label}>
                    <div className="text-micro text-muted-foreground">
                      {c.label}
                    </div>
                    <div className="mt-0.5 text-label text-foreground tabular-nums">
                      {c.value}
                    </div>
                    {c.sub && (
                      <div className="text-micro text-muted-foreground tabular-nums">
                        {c.sub}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <section className="space-y-3 rounded-lg p-3 ring-1 ring-surface-border">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-label text-foreground">
                    启用后台定时整理
                  </div>
                  <p className="text-caption text-muted-foreground">
                    默认关闭；开启后在空闲期满足门禁时整理，默认优先用连接轻量模型（roles.smallFast），零增量不耗
                    Token，消耗记入用量统计。
                  </p>
                </div>
                <Switch
                  checked={enabled}
                  disabled={saving}
                  onCheckedChange={(checked) => {
                    setEnabled(checked);
                    void handleSaveConfig({ enabled: checked });
                  }}
                />
              </div>

              <div className="grid grid-cols-1 gap-3 border-t border-surface-border pt-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="dream-mode" className="text-caption">
                    定时落地方式
                  </Label>
                  <Select
                    value={mode}
                    onValueChange={(v) => setMode(v as MemoryDreamMode)}
                    disabled={saving}
                  >
                    <SelectTrigger id="dream-mode">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="propose">
                        仅提议新条目（默认安全档）
                      </SelectItem>
                      <SelectItem value="auto">
                        自动应用（40% 熔断 + 可撤回）
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="dream-min-hours" className="text-caption">
                    冷却间隔（小时）
                  </Label>
                  <Input
                    id="dream-min-hours"
                    type="number"
                    min={1}
                    max={720}
                    value={minHours}
                    onChange={(e) => setMinHours(e.target.value)}
                    disabled={saving}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="dream-min-sessions" className="text-caption">
                    最少活跃会话数
                  </Label>
                  <Input
                    id="dream-min-sessions"
                    type="number"
                    min={1}
                    max={100}
                    value={minSessions}
                    onChange={(e) => setMinSessions(e.target.value)}
                    disabled={saving}
                  />
                </div>
              </div>

              <div className="space-y-1.5 border-t border-surface-border pt-3">
                <Label htmlFor="dream-model" className="text-caption">
                  整理模型（可选，留空沿用连接 roles.smallFast 或工作区默认）
                </Label>
                <SessionModelChoiceField
                  id="dream-model"
                  workspaceJid={workspaceJid}
                  value={modelChoice}
                  onChange={(next) =>
                    setModelChoice(next ? { ...next, effort: null } : null)
                  }
                  disabled={saving}
                  hideEffort
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleSaveConfig()}
                  disabled={saving}
                >
                  {saving && <Loader2 className="animate-spin" />}
                  保存配置
                </Button>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void handleRun(true)}
                    disabled={running !== null}
                  >
                    {running === 'dry_run' ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <Eye />
                    )}
                    预览整理
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => void handleRun(false)}
                    disabled={running !== null}
                  >
                    {running === 'apply' ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <Play />
                    )}
                    立即整理
                  </Button>
                </div>
              </div>
            </section>

            {previewRun && (
              <section className="space-y-2.5 rounded-lg bg-surface-raised p-3 ring-1 ring-surface-border">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-label text-foreground">
                      整理预览结果
                    </span>
                    <Badge variant={STATUS_LABELS[previewRun.status].variant}>
                      {STATUS_LABELS[previewRun.status].label}
                    </Badge>
                    {previewRun.model && (
                      <span className="text-micro text-muted-foreground">
                        {previewRun.model}
                      </span>
                    )}
                  </div>
                  {previewRun.operations.length > 0 &&
                    (previewRun.stats?.circuitBroken ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        onClick={async () => {
                          if (
                            await confirmDialog({
                              title: '确认忽略高比例清理熔断并应用？',
                              message:
                                '本次整理将清理或替代超过 40% 的活跃记忆。应用后仍可在 45 天内一键撤回。',
                              confirmText: '确认应用',
                              variant: 'danger',
                            })
                          ) {
                            await handleRun(false, true);
                          }
                        }}
                        disabled={running !== null}
                      >
                        <AlertTriangle />
                        忽略熔断并应用
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        onClick={() => void handleRun(false)}
                        disabled={running !== null}
                      >
                        <Play />
                        应用此方案
                      </Button>
                    ))}
                </div>
                {previewRun.summary && (
                  <p className="text-caption text-muted-foreground">
                    {previewRun.summary}
                  </p>
                )}
                {previewRun.operations.length === 0 ? (
                  <p className="text-caption text-muted-foreground">
                    未发现需要合并、替代或清理的记忆条目。
                  </p>
                ) : (
                  <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
                    {previewRun.operations.map((op, i) => {
                      const meta = OP_LABELS[op.op];
                      const kind = op.kind ?? op.beforeKind;
                      return (
                        <div
                          key={`${op.op}-${op.itemId ?? i}`}
                          className="space-y-1.5 rounded-md bg-background p-2.5 ring-1 ring-surface-border"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={meta.variant}>{meta.label}</Badge>
                            {kind && (
                              <Badge variant="outline">
                                {KIND_META[kind]?.label}
                              </Badge>
                            )}
                            <span className="text-label text-foreground">
                              {op.title ??
                                op.beforeTitle ??
                                op.itemId ??
                                '未命名'}
                            </span>
                          </div>
                          {op.reason && (
                            <p className="text-caption text-muted-foreground">
                              {op.reason}
                            </p>
                          )}
                          {op.beforeContent && op.op !== 'create' && (
                            <div className="rounded bg-surface-raised px-2 py-1 text-micro text-muted-foreground">
                              原内容：{op.beforeContent.slice(0, 180)}
                              {op.beforeContent.length > 180 ? '…' : ''}
                            </div>
                          )}
                          {op.content && (
                            <div className="rounded bg-surface-selected px-2 py-1 text-micro text-foreground">
                              新内容：{op.content.slice(0, 220)}
                              {op.content.length > 220 ? '…' : ''}
                            </div>
                          )}
                          {op.evidence?.[0] && (
                            <div className="text-micro text-muted-foreground">
                              原文依据：「{op.evidence[0].quote.slice(0, 120)}」
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            )}

            <section className="space-y-2">
              <div className="text-label text-foreground">最近整理记录</div>
              {!status || status.runs.length === 0 ? (
                <p className="text-caption text-muted-foreground">
                  暂无整理历史。点击上方「预览整理」即可随时试跑。
                </p>
              ) : (
                <div className="divide-y divide-surface-border overflow-hidden rounded-lg ring-1 ring-surface-border">
                  {status.runs.slice(0, 8).map((run) => (
                    <div
                      key={run.id}
                      className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={STATUS_LABELS[run.status].variant}>
                            {STATUS_LABELS[run.status].label}
                          </Badge>
                          <span className="text-micro text-muted-foreground tabular-nums">
                            {formatTime(run.startedAt)}
                          </span>
                          {run.stats && (
                            <span className="text-micro text-muted-foreground tabular-nums">
                              +{run.stats.created + run.stats.proposed} / 改
                              {run.stats.updated} / 替{run.stats.superseded} /
                              删{run.stats.forgotten}
                            </span>
                          )}
                          {run.undoState === 'undone' && (
                            <Badge variant="outline">已撤回</Badge>
                          )}
                          {run.undoState === 'conflict' && (
                            <Badge variant="outline">后续已手改</Badge>
                          )}
                        </div>
                        {run.summary && (
                          <p className="text-caption text-muted-foreground">
                            {run.summary}
                          </p>
                        )}
                      </div>
                      {run.undoState === 'available' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => void handleUndo(run)}
                          disabled={undoingId !== null}
                        >
                          {undoingId === run.id ? (
                            <Loader2 className="animate-spin" />
                          ) : (
                            <RotateCcw />
                          )}
                          撤回
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
