import { describe, expect, test } from 'vitest';
import type { GroupEntry } from '../utils/group-utils';
import {
  AGENT_GROUP_TOP_N,
  ATTENTION_MAX_ITEMS,
  collectAttentionWorkspaces,
  isWorkspaceFilterActive,
  matchesWorkspaceFilter,
  resolveWorkspaceIconKind,
  shouldShowSidebarFilterBar,
  sliceAgentGroupWorkspaces,
  type AttentionWorkspaceCandidate,
} from './sidebar-workspace-logic';

function makeGroup(
  id: number,
  overrides: Partial<GroupEntry> = {},
): GroupEntry {
  const day = String(Math.min(28, Math.max(1, id))).padStart(2, '0');
  return {
    jid: `web:repo-${id}`,
    name: `Repo ${id}`,
    folder: `repo-${id}`,
    added_at: `2026-12-${day}T00:00:00.000Z`,
    lastMessageTime: `2026-12-${day}T12:00:00.000Z`,
    interaction_mode: 'assistant',
    ...overrides,
  };
}

describe('sliceAgentGroupWorkspaces (Top-N folding)', () => {
  test('does not fold when unarchived workspace count is <= Top-N', () => {
    const workspaces = [5, 4, 3, 2, 1].map((n) => makeGroup(n));
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: null,
      isRunning: () => false,
      getUnread: () => 0,
      showAll: false,
      isFiltering: false,
    });
    expect(result.visible.map((w) => w.jid)).toEqual(
      workspaces.map((w) => w.jid),
    );
    expect(result.hiddenCount).toBe(0);
    expect(result.collapsibleCount).toBe(0);
  });

  test('shows top 5 by recent activity and folds the remainder', () => {
    // 10 workspaces ordered newest (10) -> oldest (1)
    const workspaces = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => makeGroup(n));
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: null,
      isRunning: () => false,
      getUnread: () => 0,
      showAll: false,
      isFiltering: false,
    });
    expect(result.visible).toHaveLength(AGENT_GROUP_TOP_N);
    expect(result.visible.map((w) => w.jid)).toEqual([
      'web:repo-10',
      'web:repo-9',
      'web:repo-8',
      'web:repo-7',
      'web:repo-6',
    ]);
    expect(result.hiddenCount).toBe(5);
    expect(result.collapsibleCount).toBe(5);
  });

  test('prioritizes current, pinned, running, and unread, then backfills by recency to 5', () => {
    const workspaces = [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) =>
      makeGroup(n, n === 2 ? { pinned_at: '2026-12-20T00:00:00Z' } : {}),
    );
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: 'web:repo-1',
      isRunning: (jid) => jid === 'web:repo-3',
      getUnread: (jid) => (jid === 'web:repo-4' ? 2 : 0),
      showAll: false,
      isFiltering: false,
    });
    // 4 priority items (repo-1 current, repo-2 pinned, repo-3 running, repo-4 unread)
    // + 1 newest remaining (repo-10) = 5 total.
    expect(result.visible.map((w) => w.jid)).toEqual([
      'web:repo-10',
      'web:repo-4',
      'web:repo-3',
      'web:repo-2',
      'web:repo-1',
    ]);
    expect(result.hiddenCount).toBe(5);
    expect(result.collapsibleCount).toBe(5);
  });

  test('keeps all priority workspaces even when priority count exceeds 5', () => {
    const workspaces = [8, 7, 6, 5, 4, 3, 2, 1].map((n) =>
      makeGroup(n, n <= 6 ? { pinned_at: '2026-12-20T00:00:00Z' } : {}),
    );
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: null,
      isRunning: () => false,
      getUnread: () => 0,
      showAll: false,
      isFiltering: false,
    });
    // 6 pinned items stay visible; 2 non-pinned items fold away.
    expect(result.visible).toHaveLength(6);
    expect(result.hiddenCount).toBe(2);
    expect(result.collapsibleCount).toBe(2);
  });

  test('returns all workspaces with collapsibleCount > 0 when showAll is true', () => {
    const workspaces = [8, 7, 6, 5, 4, 3, 2, 1].map((n) => makeGroup(n));
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: null,
      isRunning: () => false,
      getUnread: () => 0,
      showAll: true,
      isFiltering: false,
    });
    expect(result.visible).toHaveLength(8);
    expect(result.hiddenCount).toBe(0);
    expect(result.collapsibleCount).toBe(3);
  });

  test('bypasses folding completely while filtering', () => {
    const workspaces = [8, 7, 6, 5, 4, 3, 2, 1].map((n) => makeGroup(n));
    const result = sliceAgentGroupWorkspaces(workspaces, {
      currentGroupJid: null,
      isRunning: () => false,
      getUnread: () => 0,
      showAll: false,
      isFiltering: true,
    });
    expect(result.visible).toHaveLength(8);
    expect(result.hiddenCount).toBe(0);
    expect(result.collapsibleCount).toBe(0);
  });
});

describe('collectAttentionWorkspaces (top attention section)', () => {
  function candidate(
    id: number,
    opts: Partial<AttentionWorkspaceCandidate> = {},
  ): AttentionWorkspaceCandidate {
    const group = makeGroup(id);
    return {
      group,
      displayName: group.name,
      isHome: false,
      isRunning: false,
      unread: 0,
      isArchived: false,
      ...opts,
    };
  }

  test('returns empty when no workspace is running or has unread replies', () => {
    const result = collectAttentionWorkspaces([candidate(1), candidate(2)]);
    expect(result).toEqual({ items: [], totalCount: 0 });
  });

  test('ranks unread strictly ahead of running-only, then newest activity, capped at 5', () => {
    const result = collectAttentionWorkspaces([
      candidate(10, { isRunning: true }), // newest running
      candidate(9, { isRunning: true }),
      candidate(8, { isRunning: true }),
      candidate(7, { isRunning: true }),
      candidate(2, { unread: 1 }), // older unread
      candidate(5, { unread: 3 }), // newer unread
      candidate(1, { isRunning: true }),
    ]);

    expect(result.totalCount).toBe(7);
    expect(result.items).toHaveLength(ATTENTION_MAX_ITEMS);
    expect(result.items.map((item) => item.group.jid)).toEqual([
      'web:repo-5', // unread (newer)
      'web:repo-2', // unread (older)
      'web:repo-10', // running (newest)
      'web:repo-9', // running
      'web:repo-8', // running
    ]);
  });
});

describe('filtering & progressive disclosure helpers', () => {
  test('matchesWorkspaceFilter checks mode and keyword across name/folder/agent', () => {
    const group = makeGroup(1, { name: 'Alpha API', folder: 'alpha-svc' });
    expect(
      matchesWorkspaceFilter(group, {
        displayName: 'Alpha API',
        agentName: '代码研发',
        filter: { query: 'svc', mode: 'all' },
        isRunning: false,
        unread: 0,
      }),
    ).toBe(true);
    expect(
      matchesWorkspaceFilter(group, {
        displayName: 'Alpha API',
        agentName: '代码研发',
        filter: { query: '研发', mode: 'all' },
        isRunning: false,
        unread: 0,
      }),
    ).toBe(true);
    expect(
      matchesWorkspaceFilter(group, {
        displayName: 'Alpha API',
        filter: { query: '', mode: 'active' },
        isRunning: false,
        unread: 0,
      }),
    ).toBe(false);
    expect(
      matchesWorkspaceFilter(group, {
        displayName: 'Alpha API',
        filter: { query: 'alpha', mode: 'active' },
        isRunning: true,
        unread: 0,
      }),
    ).toBe(true);
  });

  test('shouldShowSidebarFilterBar enforces zero-noise progressive disclosure', () => {
    expect(isWorkspaceFilterActive({ query: '  ', mode: 'all' })).toBe(false);
    expect(isWorkspaceFilterActive({ query: 'x', mode: 'all' })).toBe(true);
    expect(isWorkspaceFilterActive({ query: '', mode: 'active' })).toBe(true);

    // Small workspace count + idle + no active filter -> hidden (zero noise).
    expect(
      shouldShowSidebarFilterBar({
        totalWorkspaces: 4,
        hasAttention: false,
        filter: { query: '', mode: 'all' },
      }),
    ).toBe(false);

    // Appears automatically when > 5 workspaces, or when something needs attention.
    expect(
      shouldShowSidebarFilterBar({
        totalWorkspaces: 6,
        hasAttention: false,
        filter: { query: '', mode: 'all' },
      }),
    ).toBe(true);
    expect(
      shouldShowSidebarFilterBar({
        totalWorkspaces: 2,
        hasAttention: true,
        filter: { query: '', mode: 'all' },
      }),
    ).toBe(true);
    expect(
      shouldShowSidebarFilterBar({
        totalWorkspaces: 2,
        hasAttention: false,
        filter: { query: '', mode: 'all' },
        manualOpen: true,
      }),
    ).toBe(true);
  });
});

describe('resolveWorkspaceIconKind', () => {
  test('distinguishes multi-task, code cwd, topic threads, and plain folders', () => {
    expect(
      resolveWorkspaceIconKind({
        work_mode: 'multi',
        custom_cwd: '/Users/dev/repo',
      }),
    ).toBe('multi');
    expect(
      resolveWorkspaceIconKind({
        work_mode: 'single',
        custom_cwd: '/Users/dev/repo',
      }),
    ).toBe('code');
    expect(
      resolveWorkspaceIconKind({
        conversation_nav_mode: 'vertical_threads',
      }),
    ).toBe('topic');
    expect(
      resolveWorkspaceIconKind({
        conversation_source: 'feishu_thread',
      }),
    ).toBe('topic');
    expect(resolveWorkspaceIconKind({})).toBe('folder');
  });
});
