import { api } from '../api/client';
import type { Message } from './chat';

const MAX_REFRESH_PAGES = 4;

export function messageSequenceBoundary(
  messages: Message[],
  direction: 'min' | 'max',
): number | undefined {
  let boundary: number | undefined;
  for (const message of messages) {
    const sequence = message.ingest_sequence;
    if (!Number.isSafeInteger(sequence) || sequence === undefined) continue;
    boundary =
      boundary === undefined
        ? sequence
        : direction === 'min'
          ? Math.min(boundary, sequence)
          : Math.max(boundary, sequence);
  }
  return boundary;
}

export interface DeltaMessagesPage {
  messages: Message[];
  hasMoreAfter?: boolean;
}

export async function catchUpAgentMessageDeltas(params: {
  jid: string;
  agentId: string;
  existing: Message[];
  sequenceOf: (messages: Message[]) => number | undefined;
  readPage: (request: Promise<DeltaMessagesPage>) => Promise<DeltaMessagesPage>;
  canRefresh: () => boolean;
  applyPage: (data: DeltaMessagesPage) => void;
  fallbackReload: () => Promise<unknown>;
}): Promise<void> {
  const {
    jid,
    agentId,
    existing,
    sequenceOf,
    readPage,
    canRefresh,
    applyPage,
    fallbackReload,
  } = params;
  let sequence = sequenceOf(existing);
  for (let page = 0; page < MAX_REFRESH_PAGES; page++) {
    const query = new URLSearchParams({ limit: '50', agentId });
    if (sequence !== undefined) {
      query.set('afterSequence', String(sequence));
    } else if (existing.length) {
      query.set('after', existing[existing.length - 1].timestamp);
    }
    const data = await readPage(
      api.get<DeltaMessagesPage>(
        `/api/groups/${encodeURIComponent(jid)}/messages?${query}`,
      ),
    );
    if (!canRefresh()) return;
    applyPage(data);
    if (data.hasMoreAfter !== true || !canRefresh()) return;

    // A concurrent WS announcement may be ahead of unread pages.
    const next = sequenceOf(data.messages);
    if (next === undefined || (sequence !== undefined && next <= sequence)) {
      break;
    }
    sequence = next;
  }
  // Stalled cursor or too far behind. Re-anchor on the newest page.
  await fallbackReload();
}
