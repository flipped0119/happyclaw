import { getConversationHistoryMessagesPage } from './db.js';
import { escapeXml } from './message-prompt.js';

/**
 * Layered budget for bounded conversation history reinjection when starting a
 * fresh Claude SDK session (model/provider switch, capability reset, recovery).
 *
 * Layer 1 (`maxMessageChars`): caps each individual message (preserving head
 * and tail) so one giant pasted log or assistant output cannot consume the
 * entire reinjection window.
 *
 * Layer 2 (`maxTotalChars`): bounds the combined rendered history block,
 * dropping oldest turns at turn boundaries while keeping the most recent turns
 * intact and prepending a concise omission notice.
 */
export interface ReplayBudget {
  /** Max characters kept per individual message (capped at HARD_MAX_MESSAGE_CHARS). */
  maxMessageChars: number;
  /** Max total characters for rendered history lines (capped at HARD_MAX_TOTAL_CHARS). */
  maxTotalChars: number;
}

/** Per-message character cap so a single huge turn never dominates reinjection. */
export const HARD_MAX_MESSAGE_CHARS = 8_000;

/**
 * Hard total character cap for rendered history entries (~48K chars): stays
 * strictly below ~25% of a 200K-token context window even for worst-case CJK
 * (~1 token/char) while comfortably holding dozens of normal turns.
 */
export const HARD_MAX_TOTAL_CHARS = 48_000;

export const DEFAULT_REPLAY_BUDGET: Readonly<ReplayBudget> = {
  maxMessageChars: HARD_MAX_MESSAGE_CHARS,
  maxTotalChars: HARD_MAX_TOTAL_CHARS,
};

const LONE_SURROGATE_RE =
  /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/g;

/**
 * Cap a single message's content to at most `maxChars` characters, preserving
 * head (75%) and tail (25%) with an explicit omission marker when truncated.
 */
export function truncateHistoryMessageContent(
  content: string,
  maxChars: number,
): string {
  const safeMax = Math.max(1, Math.floor(maxChars));
  if (content.length <= safeMax) return content;
  if (safeMax <= 64) {
    return content.slice(0, Math.max(1, safeMax - 1)) + '…';
  }
  const makeMarker = (omitted: number) => `\n…[omitted ${omitted} chars]…\n`;
  let contentBudget = Math.max(16, safeMax - makeMarker(content.length).length);
  let headChars = Math.floor(contentBudget * 0.75);
  let tailChars = contentBudget - headChars;
  let omitted = Math.max(1, content.length - headChars - tailChars);
  let marker = makeMarker(omitted);
  if (headChars + marker.length + tailChars > safeMax) {
    contentBudget = Math.max(1, safeMax - marker.length);
    headChars = Math.floor(contentBudget * 0.75);
    tailChars = contentBudget - headChars;
    omitted = Math.max(1, content.length - headChars - tailChars);
    marker = makeMarker(omitted);
    while (headChars + marker.length + tailChars > safeMax && headChars > 1) {
      headChars -= 1;
      omitted = Math.max(1, content.length - headChars - tailChars);
      marker = makeMarker(omitted);
    }
  }
  const tail = tailChars > 0 ? content.slice(content.length - tailChars) : '';
  return `${content.slice(0, headChars)}${marker}${tail}`;
}

function sanitizeHistoryText(text: string): string {
  // Strip lone (unpaired) surrogates while preserving valid surrogate pairs
  // such as emoji. Must stay byte-for-byte aligned with the matching regex in
  // container/agent-runner/src/session-history.ts — both sides feed the same
  // Anthropic API and must produce identical strings.
  const withoutLoneSurrogates = text.replace(LONE_SURROGATE_RE, '');
  // Defense in depth: strip the closing tag we use to fence this block so a
  // user message containing "</system_context>" can't escape early.
  return withoutLoneSurrogates.replace(
    /<\/system_context>/gi,
    '</system_context_>',
  );
}

function renderHistoryMessageLine(
  message: {
    id: string;
    content: string;
    sender_name: string;
    is_from_me: boolean;
  },
  maxMessageChars: number,
): string {
  const role = message.is_from_me ? 'assistant' : 'user';
  const sender = message.is_from_me ? 'HappyClaw' : message.sender_name;
  const truncated = truncateHistoryMessageContent(
    message.content,
    maxMessageChars,
  );
  const cleaned = sanitizeHistoryText(truncated);
  return (
    `<history_message id="${escapeXml(message.id)}" role="${role}"` +
    ` sender="${escapeXml(sender)}">${escapeXml(cleaned)}</history_message>`
  );
}

function formatOmissionNotice(
  droppedMessages: number,
  droppedTurns: number,
): string {
  return droppedTurns > 0
    ? `[已省略更早的 ${droppedMessages} 条历史消息（${droppedTurns} 轮对话），以控制上下文预算。]`
    : `[已省略更早的 ${droppedMessages} 条历史消息，以控制上下文预算。]`;
}

/**
 * Fit the single newest message into `maxLineChars` when even one message alone
 * exceeds the remaining total budget (for example due to heavy XML escaping or
 * a very small custom budget).
 */
function fitSingleMessageLine(
  message: {
    id: string;
    content: string;
    sender_name: string;
    is_from_me: boolean;
  },
  maxMessageChars: number,
  maxLineChars: number,
): string {
  const wrapperOverhead = renderHistoryMessageLine(
    { ...message, content: '' },
    maxMessageChars,
  ).length;
  let contentCap = Math.min(
    maxMessageChars,
    Math.max(16, maxLineChars - wrapperOverhead),
  );
  let line = renderHistoryMessageLine(message, contentCap);
  // XML escaping can expand characters up to 6x; shrink geometrically until it fits.
  while (line.length > maxLineChars && contentCap > 16) {
    const ratio =
      (maxLineChars - wrapperOverhead) /
      Math.max(1, line.length - wrapperOverhead);
    const nextCap = Math.max(
      16,
      Math.min(
        contentCap - 1,
        Math.floor(contentCap * Math.max(0.25, ratio * 0.9)),
      ),
    );
    if (nextCap === contentCap) break;
    contentCap = nextCap;
    line = renderHistoryMessageLine(message, contentCap);
  }
  return line;
}

/**
 * Build a `<system_context>` block of recent persisted HappyClaw chat history
 * to prepend to a prompt when the underlying Claude SDK session is fresh
 * (recovery after a crash, or after switching provider/model so the old
 * thinking-block-bearing session was cleared). Without this the new model sees
 * an empty conversation and loses context the user already established.
 *
 * Shared by the orchestration layer (index.ts: recovery + agent fresh-session)
 * and the container/host runner (proactive provider switch that clears the
 * session). Keeping a single implementation ensures the injected framing — and
 * the lone-surrogate / closing-tag sanitisation — stays byte-for-byte
 * consistent across every path that feeds the same Anthropic API.
 */
export function buildRecentConversationHistoryContext(
  chatJid: string,
  pendingMessageIds: Set<string>,
  opts: {
    limit?: number;
    maxMessageLength?: number;
    maxTotalChars?: number;
    budget?: Partial<ReplayBudget>;
    intro: string;
  },
): {
  context: string;
  count: number;
  omittedCount: number;
  messageIds: string[];
} | null {
  const recentHistory = getConversationHistoryMessagesPage(
    chatJid,
    pendingMessageIds,
    opts.limit ?? 30,
  );
  const historyMsgs = recentHistory
    .reverse()
    // Defense in depth for mocked/custom DB adapters: production already
    // excludes these IDs in SQL so a large batch cannot consume the window.
    .filter((m) => !pendingMessageIds.has(m.id))
    .filter((m) => m.content.trim().length > 0);

  if (historyMsgs.length === 0) return null;

  const requestedMaxMessage =
    opts.budget?.maxMessageChars ??
    opts.maxMessageLength ??
    DEFAULT_REPLAY_BUDGET.maxMessageChars;
  const maxMessageChars = Math.min(
    Math.max(1, Math.floor(requestedMaxMessage)),
    HARD_MAX_MESSAGE_CHARS,
  );

  const requestedMaxTotal =
    opts.budget?.maxTotalChars ??
    opts.maxTotalChars ??
    DEFAULT_REPLAY_BUDGET.maxTotalChars;
  const maxTotalChars = Math.min(
    Math.max(1, Math.floor(requestedMaxTotal)),
    HARD_MAX_TOTAL_CHARS,
  );

  type RenderedEntry = {
    id: string;
    role: 'user' | 'assistant';
    message: (typeof historyMsgs)[number];
    line: string;
  };

  const rendered: RenderedEntry[] = historyMsgs.map((message) => ({
    id: message.id,
    role: message.is_from_me ? 'assistant' : 'user',
    message,
    line: renderHistoryMessageLine(message, maxMessageChars),
  }));

  // Group chronological entries into turn boundaries: each user message starts
  // a new turn and carries its subsequent assistant replies with it.
  const turns: RenderedEntry[][] = [];
  for (const entry of rendered) {
    if (turns.length === 0 || entry.role === 'user') {
      turns.push([entry]);
    } else {
      turns[turns.length - 1].push(entry);
    }
  }

  const totalRenderedChars =
    rendered.reduce((sum, entry) => sum + entry.line.length, 0) +
    Math.max(0, rendered.length - 1);

  let keptEntries: RenderedEntry[];
  let omittedCount = 0;
  let omittedTurns = 0;

  if (totalRenderedChars <= maxTotalChars) {
    keptEntries = rendered;
  } else {
    const noticeReserve =
      formatOmissionNotice(rendered.length, turns.length).length + 1;
    const availableForLines = Math.max(0, maxTotalChars - noticeReserve);

    const keptTurns: RenderedEntry[][] = [];
    let usedChars = 0;

    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const turnChars =
        turn.reduce((sum, entry) => sum + entry.line.length, 0) +
        Math.max(0, turn.length - 1) +
        (keptTurns.length > 0 ? 1 : 0);

      if (usedChars + turnChars <= availableForLines) {
        keptTurns.unshift(turn);
        usedChars += turnChars;
        continue;
      }

      if (keptTurns.length === 0) {
        // Even the most recent turn alone exceeds the budget: keep a contiguous
        // suffix of its newest messages (and always at least the newest message).
        const keptFromNewest: RenderedEntry[] = [];
        let newestUsed = 0;
        for (let j = turn.length - 1; j >= 0; j--) {
          const entry = turn[j];
          const entryCost =
            entry.line.length + (keptFromNewest.length > 0 ? 1 : 0);
          if (newestUsed + entryCost <= availableForLines) {
            keptFromNewest.unshift(entry);
            newestUsed += entryCost;
          } else if (keptFromNewest.length === 0) {
            const fittedLine = fitSingleMessageLine(
              entry.message,
              maxMessageChars,
              Math.max(64, availableForLines),
            );
            keptFromNewest.unshift({ ...entry, line: fittedLine });
            break;
          } else {
            break;
          }
        }
        keptTurns.unshift(keptFromNewest);
      }
      break;
    }

    keptEntries = keptTurns.flat();
    omittedCount = rendered.length - keptEntries.length;
    omittedTurns = Math.max(0, turns.length - keptTurns.length);
  }

  const bodyLines =
    omittedCount > 0
      ? [
          formatOmissionNotice(omittedCount, omittedTurns),
          ...keptEntries.map((entry) => entry.line),
        ]
      : keptEntries.map((entry) => entry.line);

  return {
    count: keptEntries.length,
    omittedCount,
    messageIds: keptEntries.map((entry) => entry.id),
    context:
      '<system_context>\n' +
      opts.intro +
      '\n重要：这些只是 HappyClaw 持久化的历史聊天记录，用来在新模型/新 session 中恢复上下文。回答当前用户消息时，请优先依据当前消息和当前文件状态；如果历史与当前问题无关，请直接忽略。\n\n' +
      bodyLines.join('\n') +
      '\n</system_context>\n\n',
  };
}
