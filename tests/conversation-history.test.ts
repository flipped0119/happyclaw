import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConversationHistoryMessagesPage: vi.fn(),
}));

vi.mock('../src/db.js', () => ({
  getConversationHistoryMessagesPage: mocks.getConversationHistoryMessagesPage,
}));

const {
  buildRecentConversationHistoryContext,
  HARD_MAX_MESSAGE_CHARS,
  HARD_MAX_TOTAL_CHARS,
  truncateHistoryMessageContent,
} = await import('../src/conversation-history.js');

describe('conversation history recovery context', () => {
  beforeEach(() => {
    mocks.getConversationHistoryMessagesPage.mockReset();
  });

  test('returns stable message IDs and tags every recovered turn', () => {
    mocks.getConversationHistoryMessagesPage.mockReturnValue([
      {
        id: 'assistant-1',
        content: '收到',
        sender_name: 'HappyClaw',
        is_from_me: true,
      },
      {
        id: 'user-1',
        content: '原始任务',
        sender_name: 'Alice',
        is_from_me: false,
      },
    ]);

    const result = buildRecentConversationHistoryContext(
      'web:main#agent:agent-1',
      new Set(),
      { intro: '恢复上下文' },
    );

    expect(result?.messageIds).toEqual(['user-1', 'assistant-1']);
    expect(result?.context).toContain(
      '<history_message id="user-1" role="user" sender="Alice">原始任务</history_message>',
    );
    expect(result?.context).toContain(
      '<history_message id="assistant-1" role="assistant" sender="HappyClaw">收到</history_message>',
    );
  });

  test('excludes the pending turn from both context and known IDs', () => {
    mocks.getConversationHistoryMessagesPage.mockReturnValue([
      {
        id: 'pending-1',
        content: '当前消息',
        sender_name: 'Alice',
        is_from_me: false,
      },
      {
        id: 'history-1',
        content: '历史消息',
        sender_name: 'Alice',
        is_from_me: false,
      },
    ]);

    const result = buildRecentConversationHistoryContext(
      'web:main',
      new Set(['pending-1']),
      { intro: '恢复上下文' },
    );

    expect(result?.messageIds).toEqual(['history-1']);
    expect(result?.context).not.toContain('id="pending-1"');
  });

  test('uses the recovery-safe DB page and forwards the full pending-ID exclusion', () => {
    mocks.getConversationHistoryMessagesPage.mockReturnValue([
      {
        id: 'safe-history',
        content: '新的群聊消息',
        sender_name: 'Bob',
        is_from_me: false,
      },
    ]);

    const pending = new Set(
      Array.from({ length: 30 }, (_, index) => `pending-${index}`),
    );
    const result = buildRecentConversationHistoryContext('web:main', pending, {
      intro: '恢复上下文',
    });

    expect(mocks.getConversationHistoryMessagesPage).toHaveBeenCalledWith(
      'web:main',
      pending,
      30,
    );
    expect(result?.messageIds).toEqual(['safe-history']);
    expect(result?.context).toContain('新的群聊消息');
    expect(result?.omittedCount).toBe(0);
  });

  test('caps individual messages at HARD_MAX_MESSAGE_CHARS while preserving head and tail', () => {
    const head = 'HEAD_START_' + 'a'.repeat(5_000);
    const middle = 'm'.repeat(10_000);
    const tail = 'z'.repeat(3_000) + '_TAIL_END';
    const huge = head + middle + tail;

    const truncated = truncateHistoryMessageContent(
      huge,
      HARD_MAX_MESSAGE_CHARS,
    );
    expect(truncated.length).toBeLessThanOrEqual(HARD_MAX_MESSAGE_CHARS);
    expect(truncated).toContain('HEAD_START_');
    expect(truncated).toContain('_TAIL_END');
    expect(truncated).toContain('omitted');

    // Even if a caller asks for a larger limit, HARD_MAX_MESSAGE_CHARS is enforced.
    mocks.getConversationHistoryMessagesPage.mockReturnValue([
      {
        id: 'huge-1',
        content: huge,
        sender_name: 'Alice',
        is_from_me: false,
      },
    ]);
    const result = buildRecentConversationHistoryContext(
      'web:main',
      new Set(),
      {
        intro: '恢复上下文',
        maxMessageLength: 50_000,
      },
    );
    expect(result).not.toBeNull();
    expect(result!.context).toContain('HEAD_START_');
    expect(result!.context).toContain('_TAIL_END');
    expect(result!.context.length).toBeLessThan(HARD_MAX_MESSAGE_CHARS + 500);
  });

  test('drops older turns at turn boundaries under ReplayBudget and prepends omission notice', () => {
    // DB returns newest-first; buildRecentConversationHistoryContext reverses to chronological.
    const dbNewestFirst = [
      {
        id: 'a3',
        content: 'A3:' + 'r'.repeat(180),
        sender_name: 'HappyClaw',
        is_from_me: true,
      },
      {
        id: 'u3',
        content: 'U3:' + 'q'.repeat(180),
        sender_name: 'Alice',
        is_from_me: false,
      },
      {
        id: 'a2',
        content: 'A2:' + 'r'.repeat(180),
        sender_name: 'HappyClaw',
        is_from_me: true,
      },
      {
        id: 'u2',
        content: 'U2:' + 'q'.repeat(180),
        sender_name: 'Alice',
        is_from_me: false,
      },
      {
        id: 'a1',
        content: 'A1:' + 'r'.repeat(180),
        sender_name: 'HappyClaw',
        is_from_me: true,
      },
      {
        id: 'u1',
        content: 'U1:' + 'q'.repeat(180),
        sender_name: 'Alice',
        is_from_me: false,
      },
    ];
    mocks.getConversationHistoryMessagesPage.mockReturnValue(dbNewestFirst);

    // Budget fits turns 2 & 3 (~1100 chars) but not turn 1.
    const result = buildRecentConversationHistoryContext(
      'web:main',
      new Set(),
      {
        intro: '恢复上下文',
        budget: { maxMessageChars: 500, maxTotalChars: 1_250 },
      },
    );

    expect(result).not.toBeNull();
    // Turn 1 (both u1 and a1) dropped together at turn boundary; turns 2 & 3 stay intact.
    expect(result!.messageIds).toEqual(['u2', 'a2', 'u3', 'a3']);
    expect(result!.count).toBe(4);
    expect(result!.omittedCount).toBe(2);
    expect(result!.context).toContain('已省略更早的 2 条历史消息（1 轮对话）');
    expect(result!.context).not.toContain('id="u1"');
    expect(result!.context).not.toContain('id="a1"');
    expect(result!.context).toContain('id="u2"');
    expect(result!.context).toContain('id="a3"');
  });

  test('enforces HARD_MAX_TOTAL_CHARS across many large turns', () => {
    // 20 turns x 6,000 chars = 120,000 chars total, well over HARD_MAX_TOTAL_CHARS (48,000).
    const dbNewestFirst = Array.from({ length: 20 }, (_, i) => {
      const turnIdx = 20 - i;
      return {
        id: `m-${turnIdx}`,
        content: `T${turnIdx}_` + 'x'.repeat(6_000),
        sender_name: turnIdx % 2 === 0 ? 'HappyClaw' : 'Alice',
        is_from_me: turnIdx % 2 === 0,
      };
    });
    mocks.getConversationHistoryMessagesPage.mockReturnValue(dbNewestFirst);

    const result = buildRecentConversationHistoryContext(
      'web:main',
      new Set(),
      {
        intro: '恢复上下文',
        maxTotalChars: 500_000, // Caller cannot bypass hard ceiling.
      },
    );

    expect(result).not.toBeNull();
    expect(result!.omittedCount).toBeGreaterThan(0);
    expect(result!.messageIds.at(-1)).toBe('m-20');
    expect(result!.context).toContain('已省略更早的');
    // Context body + small framing must stay bounded near HARD_MAX_TOTAL_CHARS.
    expect(result!.context.length).toBeLessThanOrEqual(
      HARD_MAX_TOTAL_CHARS + 512,
    );
  });

  test('keeps the newest message fitted when even the latest turn alone exceeds a tight budget', () => {
    mocks.getConversationHistoryMessagesPage.mockReturnValue([
      {
        id: 'a-latest',
        content: 'LATEST_HEAD_' + 'k'.repeat(2_000) + '_LATEST_TAIL',
        sender_name: 'HappyClaw',
        is_from_me: true,
      },
      {
        id: 'u-latest',
        content: 'USER_PROMPT_' + 'u'.repeat(2_000),
        sender_name: 'Alice',
        is_from_me: false,
      },
    ]);

    const result = buildRecentConversationHistoryContext(
      'web:main',
      new Set(),
      {
        intro: '恢复上下文',
        budget: { maxMessageChars: 2_000, maxTotalChars: 300 },
      },
    );

    expect(result).not.toBeNull();
    expect(result!.messageIds).toEqual(['a-latest']);
    expect(result!.count).toBe(1);
    expect(result!.omittedCount).toBe(1);
    expect(result!.context).toContain('LATEST_HEAD_');
    expect(result!.context).toContain('已省略更早的 1 条历史消息');
  });
});
