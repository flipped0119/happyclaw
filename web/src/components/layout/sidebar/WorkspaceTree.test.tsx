// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { GroupEntry } from '../../../utils/group-utils';
import type { AgentWorkspaceSection } from '../../../utils/agent-product';

const { emulatePointer } = await import('../../ui/overlay-test-utils');
const { api } = await import('../../../api/client');
const { WorkspaceTree } = await import('./WorkspaceTree');
const { useAuthStore } = await import('../../../stores/auth');
const { useChatStore } = await import('../../../stores/chat');
const { useGroupsStore } = await import('../../../stores/groups');
const {
  readSidebarWorkspacePrefs,
  setWorkspaceArchived,
  setWorkspaceCustomIcon,
} = await import('../../../lib/sidebar-workspace-prefs');
const { workspaceFoldStorageKey } =
  await import('../../../lib/sidebar-workspace-fold');
const { buildCommandGroups } = await import('../../../lib/command-items');

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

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
    can_modify: true,
    ...overrides,
  };
}

const homeGroup: GroupEntry = {
  jid: 'web:main',
  name: 'Main',
  folder: 'main',
  added_at: '2026-12-01T00:00:00.000Z',
  lastMessageTime: '2026-12-27T00:00:00.000Z',
  interaction_mode: 'assistant',
  is_my_home: true,
  can_modify: true,
};

const primarySection: AgentWorkspaceSection = {
  id: 'agent-main',
  name: 'HappyClaw',
  isDefault: true,
  items: [homeGroup],
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  emulatePointer('desktop');
  localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', username: 'owner', role: 'admin' },
    appearance: null,
  } as never);
  useChatStore.setState({ groups: {}, unreadReplies: {} } as never);
  useGroupsStore.setState({
    groups: {},
    runnerStates: {},
    runnerStatesSynced: true,
  } as never);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
  document.body.innerHTML = '';
  localStorage.clear();
  vi.restoreAllMocks();
});

async function renderTree(
  props: Partial<Parameters<typeof WorkspaceTree>[0]> = {},
) {
  const onSelect = props.onSelect ?? vi.fn();
  await act(async () => {
    root!.render(
      <WorkspaceTree
        variant="sidebar"
        primary={primarySection}
        custom={[]}
        currentGroupJid="web:main"
        onSelect={onSelect}
        onClearHistory={vi.fn()}
        {...props}
      />,
    );
  });
  return { onSelect };
}

describe('WorkspaceTree sidebar polish', () => {
  test('zero-noise progressive disclosure: hides attention, archive, and fold toggle when small and idle', async () => {
    const custom: AgentWorkspaceSection[] = [
      {
        id: 'agent-dev',
        name: '代码研发',
        isDefault: false,
        items: [3, 2, 1].map((n) => makeGroup(n)),
      },
    ];
    await renderTree({ custom });

    expect(container!.querySelector('[data-hc-attention-section]')).toBeNull();
    expect(container!.querySelector('[data-hc-archived-section]')).toBeNull();
    expect(
      container!.querySelector('[data-hc-agent-group-fold-toggle]'),
    ).toBeNull();
    // Sub-workspace tree guide line is present under expanded AgentGroup.
    expect(container!.querySelector('[data-hc-tree-guide]')).not.toBeNull();
  });

  test('folds multi-workspace AgentGroup to Top 5, promotes priority workspaces, and persists expand/collapse', async () => {
    // 8 workspaces ordered newest (8) -> oldest (1)
    const items = [8, 7, 6, 5, 4, 3, 2, 1].map((n) =>
      makeGroup(n, n === 2 ? { pinned_at: '2026-12-20T00:00:00Z' } : {}),
    );
    const custom: AgentWorkspaceSection[] = [
      { id: 'agent-dev', name: '代码研发', isDefault: false, items },
    ];
    // Mark repo-1 as unread so it gets promoted alongside pinned repo-2.
    useChatStore.setState({ unreadReplies: { 'web:repo-1': 2 } } as never);

    await renderTree({ custom, currentGroupJid: 'web:main' });

    const rowsBefore = [
      ...container!.querySelectorAll(
        '[data-hc-agent-group-list="agent-dev"] [data-hc-workspace-row]',
      ),
    ].map((el) => el.getAttribute('data-hc-workspace-row'));
    // 2 priority (repo-2 pinned, repo-1 unread) + 3 newest (repo-8, repo-7, repo-6)
    expect(rowsBefore).toEqual([
      'web:repo-8',
      'web:repo-7',
      'web:repo-6',
      'web:repo-2',
      'web:repo-1',
    ]);

    const foldToggle = container!.querySelector<HTMLButtonElement>(
      '[data-hc-agent-fold-toggle="agent-dev"]',
    )!;
    expect(foldToggle.textContent).toContain('展开其余 3 个工作区');

    // Expand all and verify persistence.
    await act(async () => foldToggle.click());
    const rowsAfter = [
      ...container!.querySelectorAll(
        '[data-hc-agent-group-list="agent-dev"] [data-hc-workspace-row]',
      ),
    ];
    expect(rowsAfter).toHaveLength(8);
    expect(foldToggle.textContent).toContain('收起不活跃工作区');
    expect(
      JSON.parse(localStorage.getItem(workspaceFoldStorageKey('u1')!) || '[]'),
    ).toEqual(['agent-dev']);

    // Collapse again and verify persistence clears.
    await act(async () => foldToggle.click());
    expect(
      container!.querySelectorAll(
        '[data-hc-agent-group-list="agent-dev"] [data-hc-workspace-row]',
      ),
    ).toHaveLength(5);
    expect(
      JSON.parse(localStorage.getItem(workspaceFoldStorageKey('u1')!) || '[]'),
    ).toEqual([]);
  });

  test('renders top dynamic attention section with unread ahead of running, single-signal, max 5', async () => {
    const items = [7, 6, 5, 4, 3, 2, 1].map((n) => makeGroup(n));
    const custom: AgentWorkspaceSection[] = [
      { id: 'agent-dev', name: '代码研发', isDefault: false, items },
    ];
    useGroupsStore.setState({
      runnerStates: {
        'web:repo-7#agent:s1': 'running',
        'web:repo-6#agent:s1': 'running',
        'web:repo-5#agent:s1': 'running',
        'web:repo-4#agent:s1': 'running',
        'web:repo-2#agent:s1': 'running', // also unread -> unread signal wins
      },
      runnerStatesSynced: true,
    } as never);
    useChatStore.setState({
      unreadReplies: {
        'web:repo-2': 4,
        'web:repo-1': 1,
      },
    } as never);

    const { onSelect } = await renderTree({ custom });

    const attention = container!.querySelector('[data-hc-attention-section]')!;
    expect(attention).not.toBeNull();
    const attentionItems = [
      ...attention.querySelectorAll('[data-hc-attention-item]'),
    ];
    expect(attentionItems).toHaveLength(5);
    expect(
      attentionItems.map((el) => el.getAttribute('data-hc-attention-item')),
    ).toEqual([
      'web:repo-2', // unread (newer)
      'web:repo-1', // unread (older)
      'web:repo-7', // running
      'web:repo-6', // running
      'web:repo-5', // running
    ]);

    // Single-signal check: repo-2 is both unread and running -> shows unread badge, no PixelLoader.
    const repo2El = attentionItems[0];
    expect(repo2El.textContent).toContain('4');
    expect(repo2El.querySelector('[data-bui-pixel-loader]')).toBeNull();

    // Running-only item uses BUI PixelLoader.
    const repo7El = attentionItems[2];
    expect(repo7El.querySelector('[data-bui-pixel-loader]')).not.toBeNull();

    // Clicking an attention item selects that workspace directly.
    await act(async () => {
      repo2El.querySelector('button')!.click();
    });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ jid: 'web:repo-2' }),
    );
  });

  test('moves archived workspaces to collapsible bottom section and keeps them reachable in ⌘K', async () => {
    const repo1 = makeGroup(1, { name: 'Alpha' });
    const repo2 = makeGroup(2, { name: 'Beta' });
    const custom: AgentWorkspaceSection[] = [
      {
        id: 'agent-dev',
        name: '代码研发',
        isDefault: false,
        items: [repo2, repo1],
      },
    ];
    setWorkspaceArchived('u1', 'web:repo-1', true);

    const { onSelect } = await renderTree({ custom });

    // Alpha is hidden from main tree and placed in 已归档（1）.
    expect(
      container!.querySelector(
        '[data-hc-agent-group-list="agent-dev"] [data-hc-workspace-row="web:repo-1"]',
      ),
    ).toBeNull();
    const archivedToggle = container!.querySelector<HTMLButtonElement>(
      '[data-hc-archived-toggle]',
    )!;
    expect(archivedToggle.textContent).toContain('已归档（1）');

    // Expand archived section and open Alpha.
    await act(async () => archivedToggle.click());
    const archivedRow = container!.querySelector(
      '[data-hc-archived-workspaces] [data-hc-workspace-row="web:repo-1"]',
    )!;
    expect(archivedRow).not.toBeNull();
    await act(async () => {
      archivedRow.querySelector<HTMLButtonElement>('button[aria-label]') ===
      null
        ? archivedRow.querySelector('button')!.click()
        : archivedRow.querySelectorAll('button')[0].click();
    });
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ jid: 'web:repo-1' }),
    );

    // ⌘K Command Palette still surfaces the archived workspace.
    const commandGroups = buildCommandGroups({
      navItems: [],
      settingsSections: [],
      groups: {
        'web:main': homeGroup,
        'web:repo-1': repo1,
        'web:repo-2': repo2,
      },
      agents: {},
      canViewMonitor: false,
      canManageUsers: false,
      theme: 'light',
      colorScheme: 'default',
    });
    const workspaceCommands =
      commandGroups.find((g) => g.heading === '工作区')?.items ?? [];
    expect(
      workspaceCommands.some((item) => item.id === 'workspace:web:repo-1'),
    ).toBe(true);
  });

  test('filter temporarily expands collapsed groups and archived matches, then restores state on clear', async () => {
    const items = [7, 6, 5, 4, 3, 2, 1].map((n) =>
      makeGroup(n, { name: n === 1 ? 'Legacy Archived API' : `Service ${n}` }),
    );
    const custom: AgentWorkspaceSection[] = [
      { id: 'agent-dev', name: '代码研发', isDefault: false, items },
    ];
    // Collapse agent-dev and archive repo-1.
    localStorage.setItem(
      'happyclaw:collapsed-agent-sections',
      JSON.stringify(['agent-dev']),
    );
    setWorkspaceArchived('u1', 'web:repo-1', true);

    await renderTree({
      custom,
      filter: { query: '', mode: 'all' },
    });
    // Initially collapsed: no agent-dev list rows visible, archived list collapsed.
    expect(
      container!.querySelector('[data-hc-agent-group-list="agent-dev"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-hc-archived-workspaces]'),
    ).toBeNull();

    // Activate keyword filter matching both an active and an archived workspace.
    await renderTree({
      custom,
      filter: { query: 'Service', mode: 'all' },
    });
    // All 6 matching active workspaces appear without Top-N folding.
    expect(
      container!.querySelectorAll(
        '[data-hc-agent-group-list="agent-dev"] [data-hc-workspace-row]',
      ),
    ).toHaveLength(6);

    // Filter matching archived workspace temporarily expands 已归档.
    await renderTree({
      custom,
      filter: { query: 'Legacy', mode: 'all' },
    });
    expect(
      container!.querySelector(
        '[data-hc-archived-workspaces] [data-hc-workspace-row="web:repo-1"]',
      ),
    ).not.toBeNull();

    // Clearing filter restores both collapsed states.
    await renderTree({
      custom,
      filter: { query: '', mode: 'all' },
    });
    expect(
      container!.querySelector('[data-hc-agent-group-list="agent-dev"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-hc-archived-workspaces]'),
    ).toBeNull();
  });

  test('auto-selects workspace glyph by type and customizes via EmojiPicker popover (persisted via PATCH)', async () => {
    const multiGroup = makeGroup(1, { name: 'Multi', work_mode: 'multi' });
    const codeGroup = makeGroup(2, {
      name: 'Code',
      custom_cwd: '/Users/dev/app',
    });
    const plainGroup = makeGroup(3, { name: 'Plain', icon_emoji: null });
    const custom: AgentWorkspaceSection[] = [
      {
        id: 'agent-dev',
        name: '代码研发',
        isDefault: false,
        items: [multiGroup, codeGroup, plainGroup],
      },
    ];
    useChatStore.setState({
      groups: {
        'web:repo-1': multiGroup,
        'web:repo-2': codeGroup,
        'web:repo-3': plainGroup,
      },
    } as never);
    const patchSpy = vi
      .spyOn(api, 'patch')
      .mockImplementation(async (_url, body) => ({
        success: true,
        icon_emoji:
          (body as { icon_emoji?: string | null })?.icon_emoji ?? null,
      }));

    await renderTree({ custom });

    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-1"] [data-workspace-glyph="multi"]',
      ),
    ).not.toBeNull();
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-2"] [data-workspace-glyph="code"]',
      ),
    ).not.toBeNull();
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-3"] [data-workspace-glyph="folder"]',
      ),
    ).not.toBeNull();

    // Open ⋯ menu on Plain and click 设置图标 -> EmojiPicker popover opens.
    const menuTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Plain的更多操作"]',
    )!;
    await act(async () => {
      menuTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const setIconItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === '设置图标')!;
    await act(async () => setIconItem.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // EmojiPicker rendered inside Popover.
    const emojiInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="自定义 emoji"]',
    )!;
    expect(emojiInput).not.toBeNull();

    // Pick a preset emoji button from EmojiPicker grid -> persists to server and clears legacy localStorage.
    const catButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === '🐱')!;
    await act(async () => catButton.click());
    await act(async () => {
      await Promise.resolve();
    });

    expect(patchSpy).toHaveBeenCalledWith('/api/groups/web%3Arepo-3', {
      icon_emoji: '🐱',
    });
    expect(useChatStore.getState().groups['web:repo-3']?.icon_emoji).toBe('🐱');
    expect(
      readSidebarWorkspacePrefs('u1').customIcons['web:repo-3'],
    ).toBeUndefined();
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-3"] [data-workspace-glyph="emoji"]',
      )?.textContent,
    ).toBe('🐱');

    // Reopen popover (re-query trigger since RowMenu replaced its lazy stub on first mount)
    // and click 恢复默认 button to restore automatic glyph.
    const mountedTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Plain的更多操作"]',
    )!;
    await act(async () => {
      mountedTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const setIconAgain = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === '设置图标')!;
    await act(async () => setIconAgain.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const resetButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === '恢复默认')!;
    expect(resetButton).not.toBeNull();
    await act(async () => resetButton.click());
    await act(async () => {
      await Promise.resolve();
    });

    expect(patchSpy).toHaveBeenLastCalledWith('/api/groups/web%3Arepo-3', {
      icon_emoji: null,
    });
    expect(useChatStore.getState().groups['web:repo-3']?.icon_emoji).toBeNull();
    expect(
      readSidebarWorkspacePrefs('u1').customIcons['web:repo-3'],
    ).toBeUndefined();
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-3"] [data-workspace-glyph="folder"]',
      ),
    ).not.toBeNull();
  });

  test('prefers server group.icon_emoji over legacy localStorage and clears both on reset', async () => {
    const serverIconGroup = makeGroup(1, {
      name: 'Server Icon',
      icon_emoji: '🚀',
    });
    const legacyFallbackGroup = makeGroup(2, {
      name: 'Legacy Local',
      icon_emoji: null,
    });
    const custom: AgentWorkspaceSection[] = [
      {
        id: 'agent-dev',
        name: '代码研发',
        isDefault: false,
        items: [serverIconGroup, legacyFallbackGroup],
      },
    ];
    // Pre-seed stale legacy localStorage icons for both workspaces.
    setWorkspaceCustomIcon('u1', 'web:repo-1', '🔥');
    setWorkspaceCustomIcon('u1', 'web:repo-2', '🌟');
    useChatStore.setState({
      groups: {
        'web:repo-1': serverIconGroup,
        'web:repo-2': legacyFallbackGroup,
      },
      unreadReplies: { 'web:repo-1': 2 },
    } as never);
    const patchSpy = vi
      .spyOn(api, 'patch')
      .mockResolvedValue({ success: true, icon_emoji: null });

    await renderTree({ custom });

    // Server icon_emoji ('🚀') overrides legacy localStorage ('🔥') in both main row and AttentionRow.
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-1"] [data-workspace-glyph="emoji"]',
      )?.textContent,
    ).toBe('🚀');
    expect(
      container!.querySelector(
        '[data-hc-attention-item="web:repo-1"] [data-workspace-glyph="emoji"]',
      )?.textContent,
    ).toBe('🚀');

    // Unset server icon falls back to legacy localStorage ('🌟').
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-2"] [data-workspace-glyph="emoji"]',
      )?.textContent,
    ).toBe('🌟');

    // Resetting Legacy Local clears BOTH server (null) and localStorage so it does not fall back to '🌟'.
    const menuTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Legacy Local的更多操作"]',
    )!;
    await act(async () => {
      menuTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const setIconItem = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === '设置图标')!;
    await act(async () => setIconItem.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const resetButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === '恢复默认')!;
    expect(resetButton).not.toBeNull();
    await act(async () => resetButton.click());
    await act(async () => {
      await Promise.resolve();
    });

    expect(patchSpy).toHaveBeenCalledWith('/api/groups/web%3Arepo-2', {
      icon_emoji: null,
    });
    expect(useChatStore.getState().groups['web:repo-2']?.icon_emoji).toBeNull();
    expect(
      readSidebarWorkspacePrefs('u1').customIcons['web:repo-2'],
    ).toBeUndefined();
    expect(
      container!.querySelector(
        '[data-hc-workspace-row="web:repo-2"] [data-workspace-glyph="folder"]',
      ),
    ).not.toBeNull();

    // Failed PATCH rolls back optimistic store update and restores legacy localStorage icon.
    setWorkspaceCustomIcon('u1', 'web:repo-2', '🔥');
    let rejectPatch!: (err: Error) => void;
    patchSpy.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPatch = reject;
        }),
    );
    const mountedTrigger = container!.querySelector<HTMLButtonElement>(
      'button[aria-label="Legacy Local的更多操作"]',
    )!;
    await act(async () => {
      mountedTrigger.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
    });
    const setIconAgain = [
      ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((el) => el.textContent?.trim() === '设置图标')!;
    await act(async () => setIconAgain.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const catButton = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) => btn.textContent?.trim() === '🐱')!;
    await act(async () => catButton.click());
    // Optimistically updated before PATCH settles.
    expect(useChatStore.getState().groups['web:repo-2']?.icon_emoji).toBe('🐱');
    expect(
      readSidebarWorkspacePrefs('u1').customIcons['web:repo-2'],
    ).toBeUndefined();

    // Reject PATCH -> rolls back store to null and restores legacy localStorage ('🔥').
    await act(async () => {
      rejectPatch(new Error('network down'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useChatStore.getState().groups['web:repo-2']?.icon_emoji).toBeNull();
    expect(readSidebarWorkspacePrefs('u1').customIcons['web:repo-2']).toBe(
      '🔥',
    );
  });

  test('active-only filter hides idle workspaces and offers 重置筛选 when empty', async () => {
    const custom: AgentWorkspaceSection[] = [
      {
        id: 'agent-dev',
        name: '代码研发',
        isDefault: false,
        items: [
          makeGroup(1, { name: 'Idle One' }),
          makeGroup(2, { name: 'Busy Two' }),
        ],
      },
    ];
    useGroupsStore.setState({
      runnerStates: { 'web:repo-2#agent:s1': 'running' },
      runnerStatesSynced: true,
    } as never);

    const onResetFilter = vi.fn();
    await renderTree({
      custom,
      filter: { query: '', mode: 'active' },
      onResetFilter,
    });

    // Only Busy Two matches active mode; attention section stays hidden during filtering.
    expect(container!.querySelector('[data-hc-attention-section]')).toBeNull();
    expect(
      container!.querySelector('[data-hc-workspace-row="web:repo-2"]'),
    ).not.toBeNull();
    expect(
      container!.querySelector('[data-hc-workspace-row="web:repo-1"]'),
    ).toBeNull();

    // Unmatched query renders empty state + reset trigger.
    await renderTree({
      custom,
      filter: { query: 'nonexistent-xyz', mode: 'all' },
      onResetFilter,
    });
    const empty = container!.querySelector('[data-hc-filter-empty]')!;
    expect(empty).not.toBeNull();
    expect(empty.textContent).toContain('没有匹配的工作区');
    await act(async () => empty.querySelector('button')!.click());
    expect(onResetFilter).toHaveBeenCalledTimes(1);
  });
});
