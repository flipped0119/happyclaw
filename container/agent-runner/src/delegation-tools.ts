/**
 * Agent tools for multi-task mode (多任务模式).
 *
 * A conversation of a multi-task workspace hands a sizeable task to a worker
 * session (`work_delegate`), lists what it handed over (`work_delegations`),
 * stops one (`work_stop`) or passes the user's answer on (`work_followup`).
 * The worker's reports come back to it as `<work_report>` inputs.
 *
 * Requests go through the work item IPC like the team tools. The host takes
 * the caller from the IPC directory and rechecks every rule; the schemas
 * only catch obvious mistakes before anything is sent.
 */

import { tool } from '@anthropic-ai/claude-agent-sdk';
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { strict } from './automation-tools.js';
import { workSender, type WorkIpcCall } from './work-tools.js';
import {
  buildDelegatedDigest,
  clipWorkExcerpt,
  DELEGATE_CONTEXT_CHAR_LIMIT,
  DELEGATE_FILES_LIMIT,
  DELEGATE_FOLLOWUP_CHAR_LIMIT,
  DELEGATE_MODEL_CHAR_LIMIT,
  DELEGATE_TASK_CHAR_LIMIT,
  DELEGATION_DETAIL_MESSAGE_LIMIT,
  deriveWorkEvidenceStatus,
  WORK_DIGEST_BUCKET_ORDER,
  WORK_TITLE_CHAR_LIMIT,
  type DelegatedWorkDetail,
  type DelegatedWorkSummary,
  type WorkDelegateResult,
  type WorkDigestBucket,
  type WorkEventKind,
  type WorkStage,
} from './work-items.js';

/** Delegating creates a work item and a worker session. */
const DELEGATE_TIMEOUT_MS = 60_000;

const STAGE_LABELS: Record<WorkStage, string> = {
  answer: '等用户回答',
  blocked: '受阻',
  failed: '失败',
  approval: '等批准',
  working: '进行中',
  idle: '空闲',
  ended: '已结束',
};

const OUTCOME_LABELS: Record<string, string> = {
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
  dropped: '已放弃',
};

const BUCKET_LABELS: Record<WorkDigestBucket, string> = {
  needs_you: '等你处理（blocked）',
  running: '运行中（running）',
  ready: '已完成（ready）',
  problem: '异常（failed / stopped）',
};

const BUCKET_COUNT_LABELS: Record<WorkDigestBucket, string> = {
  needs_you: '等你处理',
  running: '运行中',
  ready: '已完成',
  problem: '异常',
};

const EVENT_LABELS: Record<WorkEventKind, string> = {
  input: '输入',
  report: '回报',
  resume: '重开',
  stop: '停止',
  ack: '确认',
  reply: '回复',
  handback: '交回',
  approve: '批准',
};

function statusLabel(item: DelegatedWorkSummary): string {
  if (item.status === 'ended' && item.outcome) {
    return OUTCOME_LABELS[item.outcome] ?? STAGE_LABELS.ended;
  }
  return STAGE_LABELS[item.stage] ?? item.stage;
}

function evidenceTag(item: DelegatedWorkSummary): string | null {
  const status =
    item.evidenceStatus ??
    deriveWorkEvidenceStatus({
      origin: 'delegated',
      status: item.status,
      outcome: item.outcome,
      lastReport: item.lastReport,
      lastEvidence: item.lastEvidence ?? null,
    });
  if (status === 'present') return '已附验证';
  if (status === 'missing') return '缺少验证证据';
  return null;
}

function describeDelegation(item: DelegatedWorkSummary): string {
  const parts = [
    `#${item.seq} ${item.title}`,
    `id: ${item.workItemId}`,
    statusLabel(item),
  ];
  const evidence = evidenceTag(item);
  if (evidence) parts.push(`[${evidence}]`);
  if (item.model || item.effort) {
    const spec = [item.model, item.effort ? `effort=${item.effort}` : null]
      .filter(Boolean)
      .join(' / ');
    parts.push(`模型: ${spec}`);
  }
  if (item.originSessionName) parts.push(`来源会话: ${item.originSessionName}`);
  if (item.lastReport) parts.push(`最近回报: ${item.lastReport}`);
  if (item.artifacts && item.artifacts.length > 0) {
    const shown = item.artifacts.slice(0, 4).join(', ');
    const more =
      item.artifacts.length > 4 ? ` 等 ${item.artifacts.length} 项` : '';
    parts.push(`产物: ${shown}${more}`);
  }
  const summary = item.lastSummary ?? item.attention;
  if (summary) {
    parts.push(`摘要: ${clipWorkExcerpt(summary, 220).replace(/\n+/g, ' ')}`);
  }
  return `- ${parts.join(' · ')}`;
}

function formatDelegationDigest(items: DelegatedWorkSummary[]): string {
  if (items.length === 0) return '没有符合条件的后台任务。';
  const normalized = items.map((item) => ({
    ...item,
    status: item.status ?? (item.stage === 'ended' ? 'ended' : 'open'),
    outcome: item.outcome ?? null,
    attention: item.attention ?? null,
  }));
  const digest = buildDelegatedDigest(normalized);
  const countParts = WORK_DIGEST_BUCKET_ORDER.filter(
    (bucket) => digest.counts[bucket] > 0,
  ).map((bucket) => `${digest.counts[bucket]} ${BUCKET_COUNT_LABELS[bucket]}`);
  const lines = [
    `后台任务一屏汇总（共 ${digest.counts.total} 个：${countParts.join(' · ')}）`,
  ];
  for (const bucket of WORK_DIGEST_BUCKET_ORDER) {
    const group = digest.groups[bucket];
    if (group.length === 0) continue;
    lines.push('', `### ${BUCKET_LABELS[bucket]}（${group.length}）`);
    for (const item of group) {
      lines.push(describeDelegation(item));
    }
  }
  lines.push(
    '',
    '提示：按需查看单个任务的完整进展、验证证据、产物与 Worker 最近输出，请调用 work_delegations(item="#编号")。',
  );
  return lines.join('\n');
}

function formatDelegationDetail(detail: DelegatedWorkDetail): string {
  const { item, events, recentMessages } = detail;
  const lines = [
    `#${item.seq} ${item.title}（id: ${item.workItemId}）`,
    `状态: ${statusLabel(item)} · 最近回报: ${item.lastReport ?? '无'} · 派出于 ${item.createdAt}${item.endedAt ? ` · 结束于 ${item.endedAt}` : ''}`,
    `Worker 会话: ${item.workerSessionId}`,
  ];
  if (item.originSessionName) {
    lines.push(`来源会话: ${item.originSessionName}`);
  }
  const evStatus =
    item.evidenceStatus ??
    deriveWorkEvidenceStatus({
      origin: 'delegated',
      status: item.status,
      outcome: item.outcome,
      lastReport: item.lastReport,
      lastEvidence: item.lastEvidence ?? null,
    });
  if (item.lastEvidence) {
    lines.push('', '### 验证证据（已提供）', item.lastEvidence);
  } else if (evStatus === 'missing') {
    lines.push(
      '',
      '### 验证证据（⚠️ 缺失）',
      'Worker 报 ready 时未提供验证证据（执行命令/测试结果或跳过原因）。如需补证，可用 work_followup(item="#编号", reopen=true, message="...") 打回原 Worker。',
    );
  }
  if (item.artifacts && item.artifacts.length > 0) {
    lines.push(
      '',
      '### 产物引用',
      ...item.artifacts.map((artifact) => `- ${artifact}`),
    );
  }
  if (item.lastSummary) {
    lines.push('', '### 最新摘要', item.lastSummary);
  }
  if (item.task) {
    lines.push('', '### 原始任务', clipWorkExcerpt(item.task, 1200));
  }
  if (events.length > 0) {
    const shownEvents = events.slice(-15);
    const heading =
      events.length > shownEvents.length
        ? `### 时间线（最近 ${shownEvents.length} / ${events.length} 条）`
        : `### 时间线（最近 ${shownEvents.length} 条）`;
    lines.push('', heading);
    for (const event of shownEvents) {
      const label = EVENT_LABELS[event.kind] ?? event.kind;
      const stateSuffix = event.state ? `(${event.state})` : '';
      const body = event.text
        ? ` — ${clipWorkExcerpt(event.text, 300).replace(/\n+/g, ' ')}`
        : '';
      lines.push(`- [${event.createdAt}] ${label}${stateSuffix}${body}`);
    }
  }
  if (recentMessages.length > 0) {
    lines.push('', `### Worker 最近输出（${recentMessages.length} 条）`);
    for (const message of recentMessages) {
      const role =
        message.role === 'assistant'
          ? 'Worker'
          : message.role === 'system'
            ? 'System'
            : message.senderName || 'Input';
      lines.push(
        `- [${message.timestamp}] ${role}: ${message.text.replace(/\n+/g, '\n  ')}`,
      );
    }
  }
  return lines.join('\n');
}

const itemSchema = z.string().trim().min(1).describe('任务编号（如 #3）或 id');

/**
 * The delegating session's tools. `currentInputTurnId` is read when the
 * request is written, as the automation tools do: the host admits a
 * delegation only from the owner's own turn, judged by the input it names.
 */
export function createDelegationTools(
  call: WorkIpcCall,
  currentInputTurnId: () => string | null | undefined,
): SdkMcpToolDefinition<any>[] {
  const send = workSender(call, (type) =>
    type === 'work_delegations'
      ? '等待宿主响应超时，请稍后再试。'
      : `等待宿主确认超时：${type} 可能已经生效。先用 work_delegations 核实，不要直接重试。`,
  );

  return [
    tool(
      'work_delegate',
      `把一件大任务交给后台 Worker：它在自己的会话里独立完成，你这一轮随即结束，可以接着回应用户。
- 适合派出：预计耗时长、步骤多、批量处理，或需要长时间运行的任务（跑完整测试、批量改写、长时间调研或监控）。
- 不要派出：一轮之内能完成的事；需要和用户边聊边改的事；用户说「就在这里做」「你直接做」时。
- Worker 看不到这段对话：task 写成自足的说明（目标、约束、要交回的结果），需要的背景放进 context，相关文件放进 files。它与你共用工作目录。
- model、effort 一般不填，Worker 沿用你当前的模型。只有用户指定，或任务明显更适合另一个模型（如批量机械改写用更快的、难题用更强的）时才填；只能选你当前连接里的模型，不确定有哪些时先不填，宿主拒绝时会列出可选模型。
- 派出后简短告诉用户已交给后台，然后结束这一轮。结果会作为 <work_report> 输入自动回到本会话，不要等待或轮询。
宿主拒绝时按返回的说明处理。`,
      strict({
        title: z
          .string()
          .trim()
          .min(1)
          .max(WORK_TITLE_CHAR_LIMIT)
          .describe(
            `简短标题，给用户和任务列表看，最多 ${WORK_TITLE_CHAR_LIMIT} 字`,
          ),
        task: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_TASK_CHAR_LIMIT)
          .describe(
            `交给 Worker 的完整说明：要做什么、约束、完成标准和要交回的结果，最多 ${DELEGATE_TASK_CHAR_LIMIT} 字`,
          ),
        context: z
          .string()
          .trim()
          .max(DELEGATE_CONTEXT_CHAR_LIMIT)
          .optional()
          .describe(
            `Worker 需要的对话背景：用户的偏好、已经确认的决定、相关结论，最多 ${DELEGATE_CONTEXT_CHAR_LIMIT} 字`,
          ),
        files: z
          .array(z.string().trim().min(1))
          .max(DELEGATE_FILES_LIMIT)
          .optional()
          .describe(
            `Worker 需要阅读或可以修改的文件，相对工作目录的路径，最多 ${DELEGATE_FILES_LIMIT} 个`,
          ),
        model: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_MODEL_CHAR_LIMIT)
          .optional()
          .describe(
            'Worker 使用的模型 id，只能是当前会话连接里的模型；不填则沿用当前会话的模型',
          ),
        effort: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_MODEL_CHAR_LIMIT)
          .optional()
          .describe(
            'Worker 的推理档位（如 low、medium、high）；不填用模型默认',
          ),
      }),
      async ({ title, task, context, files, model, effort }) =>
        send<WorkDelegateResult>(
          'work_delegate',
          {
            title,
            task,
            ...(context ? { context } : {}),
            ...(files?.length ? { files } : {}),
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
            inputTurnId: currentInputTurnId() || null,
          },
          ({
            seq,
            workItemId,
            model: resolvedModel,
            effort: resolvedEffort,
          }) => {
            const shownModel = resolvedModel ?? model;
            const shownEffort = resolvedEffort ?? effort;
            const modelNote = [
              shownModel ? `模型 ${shownModel}` : null,
              shownEffort ? `档位 ${shownEffort}` : null,
            ]
              .filter(Boolean)
              .join('，');
            return `已派出 #${seq}「${title}」（id: ${workItemId}${modelNote ? `，${modelNote}` : ''}）。结果会作为 <work_report> 输入自动回到本会话，不要等待或轮询。简短告诉用户已交给后台，然后结束本轮。`;
          },
          DELEGATE_TIMEOUT_MS,
        ),
    ),

    tool(
      'work_delegations',
      `按需查看后台任务状态或单个任务详情（引用式上下文 + 动作分组汇总）：
- 不传 item：返回一屏汇总，按「等你处理 / 运行中 / 已完成 / 异常」分组列出任务编号、标题、验证证据状态、产物路径与精简摘要（默认包含最近已结束任务，可传 includeEnded=false 仅看未结束任务；传 scope="workspace" 可汇总整个工作区的后台委派）。
- 传入 item（如 "#3" 或 id）：按需拉取该任务的完整进展、验证证据、产物引用、时间线与 Worker 最近输出，不污染主对话历史。
派出后不要用它轮询。`,
      strict({
        item: itemSchema
          .optional()
          .describe(
            '可选：任务编号（如 #3）或 id；提供时返回该任务的详细进展、验证证据、产物与 Worker 最近输出',
          ),
        includeEnded: z
          .boolean()
          .optional()
          .describe(
            '列表模式是否包含最近已结束任务（ready/failed/stopped），默认 true；仅看进行中时传 false',
          ),
        scope: z
          .enum(['session', 'workspace'])
          .optional()
          .describe(
            '列表模式范围：默认 session（仅本会话派出）；传 workspace 查看整个工作区派出的后台任务（仅主人轮次）',
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(DELEGATION_DETAIL_MESSAGE_LIMIT)
          .optional()
          .describe(
            `详情模式为拉取的 Worker 最近输出条数（1-${DELEGATION_DETAIL_MESSAGE_LIMIT}，默认 10）；列表模式为最多包含的已结束任务数（1-20，默认 10）`,
          ),
      }),
      async ({ item, includeEnded, scope, limit }) => {
        if (item) {
          return send<DelegatedWorkDetail>(
            'work_delegations',
            {
              item,
              ...(limit !== undefined ? { limit } : {}),
              inputTurnId: currentInputTurnId() || null,
            },
            formatDelegationDetail,
          );
        }
        return send<DelegatedWorkSummary[]>(
          'work_delegations',
          {
            includeEnded: includeEnded ?? true,
            ...(scope ? { scope } : {}),
            ...(limit !== undefined ? { limit } : {}),
            inputTurnId: currentInputTurnId() || null,
          },
          formatDelegationDigest,
        );
      },
    ),

    tool(
      'work_stop',
      '停止本会话派出的一个后台任务，只在用户要求停止时使用。停止后这个任务不会再有回报；直接告诉用户已停止。',
      strict({ item: itemSchema }),
      async ({ item }) =>
        send(
          'work_stop',
          { item, inputTurnId: currentInputTurnId() || null },
          () => `已停止 ${item}，它不会再有回报。告诉用户已停止。`,
        ),
    ),

    tool(
      'work_followup',
      '把用户的回答、更正、补充要求或补证打回发给后台任务，作为 Worker 的下一条输入。Worker 报告 blocked 等回答时用它转达；默认排在 Worker 当前这一轮之后；改了范围或方向、Worker 不应再按旧要求做下去时设 steer=true，中断它当前这一轮让它立即读到；当 ready 回报缺少验证证据或需要返工时，可设 reopen=true 重新打开原任务并打回给同一个 Worker（已停止的任务不能重开）。',
      strict({
        item: itemSchema,
        message: z
          .string()
          .trim()
          .min(1)
          .max(DELEGATE_FOLLOWUP_CHAR_LIMIT)
          .describe(
            `转给 Worker 的内容，写成自足的一段话，最多 ${DELEGATE_FOLLOWUP_CHAR_LIMIT} 字`,
          ),
        steer: z
          .boolean()
          .optional()
          .describe(
            '中断 Worker 当前这一轮、让它立即处理这条内容；默认 false，排在当前这一轮之后',
          ),
        reopen: z
          .boolean()
          .optional()
          .describe(
            '对已报 ready 但缺少验证证据或需返工的任务设为 true，重新打开该任务交回原 Worker；默认 false',
          ),
      }),
      async ({ item, message, steer, reopen }) =>
        send(
          'work_followup',
          {
            item,
            message,
            ...(steer ? { steer: true } : {}),
            ...(reopen ? { reopen: true } : {}),
            inputTurnId: currentInputTurnId() || null,
          },
          () =>
            reopen
              ? `已重新打开 ${item} 并将跟进要求转给原 Worker。它的新回报会作为 <work_report> 输入回到本会话。`
              : steer
                ? `已转给 ${item} 的 Worker，并中断了它当前这一轮，它会立即处理。它的回报会作为 <work_report> 输入回到本会话。`
                : `已转给 ${item} 的 Worker。它的回报会作为 <work_report> 输入回到本会话。`,
        ),
    ),
  ];
}
