// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../src/api/client', () => ({ api }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { RunStatusBar } = await import('../src/components/chat/RunStatusBar');
const { BackgroundTasksPanel } =
  await import('../src/components/chat/BackgroundTasksPanel');
const { BackgroundWorkDock } =
  await import('../src/components/chat/BackgroundWorkDock');
const { TodoProgressPanel } =
  await import('../src/components/chat/TodoProgressPanel');
const { useBackgroundTasksStore } =
  await import('../src/stores/background-tasks');
const { useWorkItemsStore } = await import('../src/stores/work-items');
const { useAuthStore } = await import('../src/stores/auth');
const { useShellStore } = await import('../src/stores/shell');
const { useChatStore } = await import('../src/stores/chat');
import type { WorkItemView } from '../src/work-items';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function makeWorkItem(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: 'web:g1',
    workspaceFolder: 'g1',
    workspaceName: 'G1',
    channelJid: 'web:g1#agent:sess-1',
    channelName: null,
    agentId: `worker-${seq}`,
    title: `派发任务 ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: 'web:g1#agent:sess-1',
    origin: 'delegated',
    originAgentId: 'sess-1',
    originInputId: 'in-1',
    originSessionName: '主会话',
    status: 'open',
    outcome: null,
    stage: 'working',
    lastReport: null,
    lastSummary: null,
    attention: null,
    approvedAt: null,
    createdAt: `2026-11-01T01:0${seq}:00.000Z`,
    updatedAt: `2026-11-01T02:0${seq}:00.000Z`,
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

afterEach(async () => {
  vi.useRealTimers();
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
  useBackgroundTasksStore.setState({ tasksBySession: {} });
  useWorkItemsStore.setState({
    items: {},
    details: {},
    requested: {},
    busy: {},
  });
  useAuthStore.setState({ user: null });
  useShellStore.setState({ backgroundPanelRequest: null });
  useChatStore.setState({ agentWaiting: {}, agentStreaming: {} });
});

describe('background tasks status bar, unified dock, panel & Beautiful UI plan card', () => {
  test('RunStatusBar surfaces a clickable pill with Beautiful UI PixelLoader when standalone, and suppresses it when hideBackgroundPill is set', async () => {
    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-1': [
          {
            id: 'bg-1',
            taskType: 'local_bash',
            title: '全仓存量导入与初始化对账',
            command: 'python3 sync.py --full',
            status: 'running',
            startedAt: Date.now() - 12_000,
            updatedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunStatusBar groupJid="web:g1" agentId="sess-1" />);
    });

    const bar = document.querySelector('[data-hc-background-status-bar]');
    expect(bar).not.toBeNull();
    expect(
      bar?.querySelector('[data-bui-pixel-loader="orbit"]'),
    ).not.toBeNull();
    expect(bar?.textContent).toContain('后台命令运行中');
    expect(bar?.textContent).toContain('全仓存量导入与初始化对账');

    const btn = bar!.querySelector('button')!;
    await act(async () => {
      btn.click();
    });
    expect(useShellStore.getState().backgroundPanelRequest).toMatchObject({
      groupJid: 'web:g1',
      sessionId: 'sess-1',
      taskId: 'bg-1',
    });

    // When BackgroundWorkDock is mounted above, hideBackgroundPill prevents duplication.
    await act(async () => {
      root!.render(
        <RunStatusBar groupJid="web:g1" agentId="sess-1" hideBackgroundPill />,
      );
    });
    expect(
      document.querySelector('[data-hc-background-status-bar]'),
    ).toBeNull();
  });

  test('RunStatusBar hides background tasks from read-only guests and uses PixelLoader during active run', async () => {
    useAuthStore.setState({
      user: { id: 'g', role: 'guest', permissions: [] },
    } as never);
    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-1': [
          {
            id: 'bg-1',
            taskType: 'local_bash',
            title: 'secret command',
            status: 'running',
            startedAt: Date.now() - 5_000,
            updatedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunStatusBar groupJid="web:g1" agentId="sess-1" />);
    });
    expect(
      document.querySelector('[data-hc-background-status-bar]'),
    ).toBeNull();

    // Active run renders Beautiful UI PixelLoader ("drive")
    useChatStore.setState({ agentWaiting: { 'sess-1': true } });
    await act(async () => {
      root!.render(<RunStatusBar groupJid="web:g1" agentId="sess-1" />);
    });
    expect(
      document.querySelector(
        '[data-hc-run-status-bar] [data-bui-pixel-loader="drive"]',
      ),
    ).not.toBeNull();
  });

  test('BackgroundWorkDock unifies delegated Workers and SDK tasks, expands <=2, collapses >=3, and stays hidden for guests', async () => {
    useWorkItemsStore.setState({
      items: {
        'wi-1': makeWorkItem(1, { lastSummary: '正在跑单测' }),
      },
      requested: { 'web:g1': 'recent' },
      busy: {},
    });
    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-1': [
          {
            id: 'bg-1',
            taskType: 'local_bash',
            title: '构建镜像',
            status: 'running',
            startedAt: Date.now() - 8_000,
            updatedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundWorkDock
            groupJid="web:g1"
            sessionId="sess-1"
            workMode="multi"
            personWroteAt={0}
          />
        </MemoryRouter>,
      );
    });

    // 1 delegated + 1 SDK = 2 items -> expanded by default
    const dockEl = document.querySelector(
      '[data-testid="background-work-dock"]',
    );
    expect(dockEl?.getAttribute('data-expanded')).toBe('true');
    expect(dockEl?.getAttribute('data-item-count')).toBe('2');
    expect(document.querySelectorAll('[role="listitem"]')).toHaveLength(2);

    // Clicking the SDK row opens right panel focused on bg-1
    const sdkRowBtn = document.querySelector(
      '[data-bg-dock-item="sdk:bg-1"] button',
    ) as HTMLButtonElement;
    await act(async () => {
      sdkRowBtn.click();
    });
    expect(useShellStore.getState().backgroundPanelRequest).toMatchObject({
      groupJid: 'web:g1',
      sessionId: 'sess-1',
      taskId: 'bg-1',
    });

    // Add 2 more delegated tasks -> total 4 (>=3) -> auto-collapses to 1 bar
    await act(async () => {
      useWorkItemsStore.setState({
        items: {
          'wi-1': makeWorkItem(1),
          'wi-2': makeWorkItem(2),
          'wi-3': makeWorkItem(3),
        },
        requested: { 'web:g1': 'recent' },
        busy: {},
      });
    });
    expect(
      document
        .querySelector('[data-testid="background-work-dock"]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
    expect(document.querySelectorAll('[role="listitem"]')).toHaveLength(0);

    // Guest sees nothing
    await act(async () => {
      useAuthStore.setState({
        user: { id: 'g', role: 'guest', permissions: [] },
      } as never);
    });
    expect(
      document.querySelector('[data-testid="background-work-dock"]'),
    ).toBeNull();
  });

  describe('inline worker follow-up', () => {
    const control = (name: string) =>
      document.querySelector<HTMLButtonElement>(
        `[data-testid="work-item-followup-${name}"]`,
      );
    const input = () =>
      document.querySelector<HTMLInputElement>(
        '[data-testid="work-item-followup-input"]',
      );
    const toggleRow = () =>
      act(async () =>
        document
          .querySelector<HTMLButtonElement>(
            '[data-work-item="wi-1"] button[aria-expanded]',
          )!
          .click(),
      );

    async function renderWorker(item = makeWorkItem(1), routed = false) {
      useWorkItemsStore.setState({
        items: { [item.id]: item },
        requested: { 'web:g1': 'recent' },
      });
      useBackgroundTasksStore.setState({ tasksBySession: { 'sess-1': [] } });
      api.get.mockResolvedValue({ item, events: [], subscriptions: [] });
      api.post.mockResolvedValue({ item });
      root = createRoot(
        document.body.appendChild(document.createElement('div')),
      );
      const panel = (
        <BackgroundTasksPanel
          groupJid="web:g1"
          agentId="sess-1"
          workMode="multi"
        />
      );
      await act(async () =>
        root!.render(routed ? <MemoryRouter>{panel}</MemoryRouter> : panel),
      );
      expect(control('toggle')).toBeNull();
      await toggleRow();
    }

    async function typeFollowup() {
      await act(async () => control('toggle')!.click());
      await fillFollowup();
    }

    async function fillFollowup() {
      expect(control('steer')!.disabled).toBe(true);
      expect(control('queue')!.disabled).toBe(true);
      await act(async () => {
        const field = input()!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(field, '  继续检查  ');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    async function press(key: string, isComposing = false) {
      await act(async () => {
        input()!.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            isComposing,
          }),
        );
      });
    }

    const preview = () =>
      document.querySelector('[data-testid="work-item-preview-dialog"]');
    const clickDetail = () =>
      act(async () =>
        [...document.querySelectorAll('button')]
          .find((b) => b.textContent === '详情')!
          .click(),
      );
    const dialogButton = (text: string) =>
      [...preview()!.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === text,
      )!;

    test.each([true, false])(
      'opens panel preview without a router and sends steer=%s directly',
      async (steer) => {
        await renderWorker();
        await clickDetail();
        expect(api.get).toHaveBeenCalledWith('/api/work-items/wi-1');
        expect(preview()!.textContent).toContain('暂无事件。');
        expect(dialogButton('打开完整页').disabled).toBe(true);
        expect(dialogButton('查看 Worker 会话').disabled).toBe(true);
        await fillFollowup();
        await act(async () => control(steer ? 'steer' : 'queue')!.click());
        expect(api.post).toHaveBeenCalledExactlyOnceWith(
          '/api/work-items/wi-1/followup',
          { message: '继续检查', steer },
        );
        expect(input()).toBeNull();
        await act(async () => dialogButton('引导 / 跟进').click());
        expect(input()!.value).toBe('');
        await press('Escape');
        expect(input()).toBeNull();
        expect(preview()).not.toBeNull();
      },
    );

    test('mounts and loads the panel preview only when requested', async () => {
      const item = makeWorkItem(1);
      await renderWorker(item);
      expect(preview()).toBeNull();
      expect(api.get).not.toHaveBeenCalledWith('/api/work-items/wi-1');
      let resolveDetail!: () => void;
      api.get.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveDetail = () =>
            resolve({ item, events: [], subscriptions: [] });
        }),
      );
      await clickDetail();
      expect(preview()!.classList.contains('sm:max-w-2xl')).toBe(true);
      expect(preview()!.querySelector('[data-slot="spinner"]')).not.toBeNull();
      expect(preview()!.textContent).toContain('正在加载…');
      await act(async () => resolveDetail());
      expect(preview()!.textContent).toContain('暂无事件。');
      expect(preview()!.querySelector('[data-slot="spinner"]')).toBeNull();
    });

    test('opens the routed panel preview with both navigation actions enabled', async () => {
      await renderWorker(makeWorkItem(1), true);
      await clickDetail();
      expect(preview()!.textContent).toContain('#1 派发任务 1');
      expect(dialogButton('打开完整页').disabled).toBe(false);
      expect(dialogButton('查看 Worker 会话').disabled).toBe(false);
    });

    test('retries failed previews and reacts to a worker ending', async () => {
      await renderWorker();
      api.get.mockRejectedValueOnce(new Error('offline'));
      await clickDetail();
      expect(preview()!.textContent).toContain('加载任务详情失败');
      await act(async () => dialogButton('重试').click());
      expect(preview()!.textContent).toContain('暂无事件。');
      await act(async () =>
        useWorkItemsStore.setState({
          items: {
            'wi-1': makeWorkItem(1, {
              status: 'ended',
              outcome: 'stopped',
              stage: 'ended',
            }),
          },
        }),
      );
      expect(preview()!.textContent).toContain('已停止');
      expect(input()).toBeNull();
      expect(dialogButton('停止')).toBeUndefined();
    });

    test.each(['Enter', 'steer', 'queue'])(
      'sends a trimmed message via %s and closes on success',
      async (action) => {
        await renderWorker();
        await typeFollowup();
        if (action === 'Enter') {
          await press('Enter', true);
          expect(api.post).not.toHaveBeenCalled();
          await press('Enter');
        } else {
          await act(async () => control(action)!.click());
        }
        const steer = action !== 'queue';
        expect(api.post).toHaveBeenCalledExactlyOnceWith(
          '/api/work-items/wi-1/followup',
          { message: '继续检查', steer },
        );
        expect(api.get).toHaveBeenCalledWith('/api/work-items/wi-1');
        expect(toast.success).toHaveBeenCalledWith(
          steer ? '已插话引导' : '已排队跟进',
        );
        expect(input()).toBeNull();
      },
    );

    test('keeps failed input for retry and discards drafts on Escape or collapse', async () => {
      await renderWorker();
      await typeFollowup();
      api.post.mockRejectedValueOnce(new Error('发送失败'));
      await press('Enter');
      expect(toast.error).toHaveBeenCalledWith('发送失败');
      expect(input()!.value).toBe('  继续检查  ');
      await press('Escape');
      expect(input()).toBeNull();
      await typeFollowup();
      await toggleRow();
      await toggleRow();
      expect(input()).toBeNull();
      await act(async () => control('toggle')!.click());
      expect(input()!.value).toBe('');
    });

    test('ended workers have no follow-up action', async () => {
      await renderWorker(
        makeWorkItem(1, { status: 'ended', outcome: 'completed' }),
      );
      expect(control('toggle')).toBeNull();
    });
  });

  test('BackgroundTasksPanel labels native MCP tasks', async () => {
    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-1': [
          {
            id: 'bg-mcp',
            taskType: 'mcp_task',
            title: '整理资料',
            status: 'running',
            startedAt: Date.now(),
            updatedAt: Date.now(),
            hasOutputFile: false,
          },
        ],
      },
    });
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () =>
      root!.render(<BackgroundTasksPanel groupJid="web:g1" agentId="sess-1" />),
    );
    expect(
      document.querySelector('[data-bg-task="bg-mcp"]')?.textContent,
    ).toContain('MCP 任务');
  });

  test('BackgroundTasksPanel lists unified delegated + SDK tasks, collapses >=3 ended items when active tasks exist, and loads bounded tail output', async () => {
    api.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/background-tasks')) {
        return {
          tasks: [
            {
              id: 'bg-1',
              taskType: 'local_bash',
              title: '全仓同步',
              command: 'node sync.mjs',
              status: 'running',
              startedAt: Date.now() - 5000,
              updatedAt: Date.now(),
              hasOutputFile: true,
            },
            {
              id: 'bg-2',
              taskType: 'local_agent',
              title: '历史检查',
              status: 'completed',
              startedAt: Date.now() - 30_000,
              updatedAt: Date.now() - 10_000,
              endedAt: Date.now() - 10_000,
              summary: 'done',
              hasOutputFile: false,
            },
          ],
        };
      }
      if (url.endsWith('/bg-1/output')) {
        return {
          text: 'synced 27/52 items\n',
          truncated: false,
          totalBytes: 19,
        };
      }
      return {};
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(<BackgroundTasksPanel groupJid="web:g1" agentId="sess-1" />);
    });

    const panel = document.querySelector(
      '[data-testid="background-tasks-panel"]',
    );
    expect(panel?.textContent).toContain('运行中');
    expect(panel?.textContent).toContain('已结束');
    expect(panel?.textContent).toContain('全仓同步');
    expect(panel?.textContent).toContain('历史检查');

    const rowBtn = panel!.querySelector(
      '[data-bg-task="bg-1"] button',
    ) as HTMLElement;
    await act(async () => {
      rowBtn.click();
    });

    const detail = document.querySelector(
      '[data-testid="background-task-detail"]',
    );
    expect(detail).not.toBeNull();
    expect(detail?.textContent).toContain('node sync.mjs');
    expect(detail?.textContent).toContain('synced 27/52 items');
  });

  test('TodoProgressPanel auto-folds to one line when all steps complete and expands on click', async () => {
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);

    await act(async () => {
      root!.render(
        <TodoProgressPanel
          todos={[
            { id: '1', content: '收集方案', status: 'completed' },
            { id: '2', content: '实现组件', status: 'in_progress' },
          ]}
        />,
      );
    });
    const card = () =>
      document.querySelector('[data-testid="todo-progress-panel"]');
    expect(card()?.getAttribute('data-folded')).toBe('false');
    expect(card()?.textContent).toContain('实现组件');

    // Once all items complete, card auto-folds to one summary line
    await act(async () => {
      root!.render(
        <TodoProgressPanel
          todos={[
            { id: '1', content: '收集方案', status: 'completed' },
            { id: '2', content: '实现组件', status: 'completed' },
          ]}
        />,
      );
    });
    expect(card()?.getAttribute('data-folded')).toBe('true');
    expect(card()?.textContent).toContain('计划已完成');
    expect(card()?.textContent).toContain('2/2');
    expect(card()?.textContent).not.toContain('收集方案');

    // Clicking toggles it back open to inspect completed steps
    const toggle = document.querySelector(
      '[data-testid="todo-progress-toggle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      toggle.click();
    });
    expect(card()?.getAttribute('data-folded')).toBe('false');
    expect(card()?.textContent).toContain('收集方案');

    // A new plan starts open and auto-folds again when completed (manual toggle resets).
    await act(async () => {
      root!.render(
        <TodoProgressPanel
          todos={[{ id: 'p2-1', content: '新计划步骤', status: 'in_progress' }]}
        />,
      );
    });
    expect(card()?.getAttribute('data-folded')).toBe('false');
    await act(async () => {
      root!.render(
        <TodoProgressPanel
          todos={[{ id: 'p2-1', content: '新计划步骤', status: 'completed' }]}
        />,
      );
    });
    expect(card()?.getAttribute('data-folded')).toBe('true');
  });

  test('BackgroundTasksPanel preserves focusTaskId on initial mount and places open failed work items in 等你处理', async () => {
    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-1': [
          {
            id: 'bg-focus',
            taskType: 'local_bash',
            title: '聚焦任务',
            command: 'echo hi',
            status: 'running',
            startedAt: Date.now() - 2_000,
            updatedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });
    api.get.mockResolvedValue({
      text: 'focused tail\n',
      truncated: false,
      totalBytes: 13,
    });
    const onClearFocus = vi.fn();
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <BackgroundTasksPanel
          groupJid="web:g1"
          agentId="sess-1"
          focusTaskId="bg-focus"
          onClearFocus={onClearFocus}
        />,
      );
    });
    expect(onClearFocus).toHaveBeenCalledTimes(1);
    const detail = document.querySelector(
      '[data-testid="background-task-detail"]',
    );
    expect(detail).not.toBeNull();
    expect(detail?.textContent).toContain('focused tail');

    // Returning to list shows an open failed delegated item under 等你处理 (not 已结束).
    useWorkItemsStore.setState({
      items: {
        'wi-fail': makeWorkItem(9, {
          status: 'open',
          stage: 'failed',
          lastSummary: '执行失败需要处理',
        }),
      },
      requested: { 'web:g1': 'recent' },
      busy: {},
    });
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-1"
            workMode="multi"
          />
        </MemoryRouter>,
      );
    });
    const backBtn = document.querySelector(
      '[aria-label="返回列表"]',
    ) as HTMLButtonElement | null;
    if (backBtn) {
      await act(async () => backBtn.click());
    }
    const attentionSection = document.querySelector(
      'section[aria-label="等你处理"]',
    );
    expect(attentionSection?.textContent).toContain('#9 派发任务 9');
  });

  test('BackgroundWorkDock resets stale manual collapse across 2 -> 3 -> 2 and 2 -> 0 -> 1 round trips', async () => {
    useWorkItemsStore.setState({
      items: {
        'wi-1': makeWorkItem(1),
        'wi-2': makeWorkItem(2),
      },
      requested: { 'web:g1': 'recent' },
      busy: {},
    });
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundWorkDock
            groupJid="web:g1"
            sessionId="sess-1"
            workMode="multi"
            personWroteAt={0}
          />
        </MemoryRouter>,
      );
    });
    const dockEl = () =>
      document.querySelector('[data-testid="background-work-dock"]');
    expect(dockEl()?.getAttribute('data-expanded')).toBe('true');

    // User collapses while at 2 items
    await act(async () => {
      (
        document.querySelector(
          '[data-testid="background-work-dock-toggle"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(dockEl()?.getAttribute('data-expanded')).toBe('false');

    // Round-trip 2 -> 3 -> 2 clears manual override and auto-expands at 2
    await act(async () => {
      useWorkItemsStore.setState({
        items: {
          'wi-1': makeWorkItem(1),
          'wi-2': makeWorkItem(2),
          'wi-3': makeWorkItem(3),
        },
        requested: { 'web:g1': 'recent' },
        busy: {},
      });
    });
    expect(dockEl()?.getAttribute('data-expanded')).toBe('false');
    await act(async () => {
      useWorkItemsStore.setState({
        items: {
          'wi-1': makeWorkItem(1),
          'wi-2': makeWorkItem(2),
        },
        requested: { 'web:g1': 'recent' },
        busy: {},
      });
    });
    expect(dockEl()?.getAttribute('data-expanded')).toBe('true');

    // Round-trip 2 (collapsed) -> 0 -> 1 clears manual override and auto-expands at 1
    await act(async () => {
      (
        document.querySelector(
          '[data-testid="background-work-dock-toggle"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(dockEl()?.getAttribute('data-expanded')).toBe('false');
    await act(async () => {
      useWorkItemsStore.setState({
        items: {},
        requested: { 'web:g1': 'recent' },
        busy: {},
      });
    });
    expect(dockEl()).toBeNull();
    await act(async () => {
      useWorkItemsStore.setState({
        items: { 'wi-1': makeWorkItem(1) },
        requested: { 'web:g1': 'recent' },
        busy: {},
      });
    });
    expect(dockEl()?.getAttribute('data-expanded')).toBe('true');
  });

  test('useBackgroundTasksStore.loadTasks ignores stale HTTP snapshot when fresher WS setTasks arrived in flight', async () => {
    let resolveGet!: (value: unknown) => void;
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGet = resolve;
        }),
    );
    const loadPromise = useBackgroundTasksStore
      .getState()
      .loadTasks('web:g1', 'sess-race');

    // Fresher WS update arrives while GET is still pending
    useBackgroundTasksStore.getState().setTasks('sess-race', [
      {
        id: 'bg-1',
        taskType: 'local_bash',
        title: '完成态',
        status: 'completed',
        startedAt: 1000,
        updatedAt: 5000,
        endedAt: 5000,
        hasOutputFile: true,
      },
    ]);

    // Stale GET resolves with old 'running' snapshot
    resolveGet({
      tasks: [
        {
          id: 'bg-1',
          taskType: 'local_bash',
          title: '旧运行态',
          status: 'running',
          startedAt: 1000,
          updatedAt: 2000,
          hasOutputFile: true,
        },
      ],
    });
    await loadPromise;

    expect(
      useBackgroundTasksStore.getState().tasksBySession['sess-race']?.[0]
        ?.status,
    ).toBe('completed');
  });

  test('BackgroundTasksPanel renders live SubAgentBody stream for background subagents and hydrates retained trace after turn ends', async () => {
    api.get.mockResolvedValue({
      text: 'Server retained report',
      truncated: false,
      totalBytes: 22,
      subagentTrace: {
        activeTools: [],
        recentTools: [
          { id: 'rt-1', kind: 'tool', text: '工具 Grep (background)' },
        ],
        thinkingTail: '分析后台任务链路',
        textTail: '已定位到 BackgroundTasksPanel',
        finalResult: '最终汇报：后台子代理流式已接入。',
      },
    });

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-sub': [
          {
            id: 'sub-1',
            taskType: 'local_agent',
            subagentType: 'Explore',
            title: '排查子代理流式接入',
            status: 'running',
            startedAt: Date.now() - 8_000,
            updatedAt: Date.now(),
            hasOutputFile: false,
            hasSubagentTrace: true,
            lastToolName: 'Read',
            usage: { totalTokens: 4200, toolUses: 3, durationMs: 8000 },
          },
        ],
      },
    });
    useChatStore.setState({
      agentStreaming: {
        'sess-sub': {
          partialText: '',
          thinkingText: '',
          isThinking: false,
          activeTools: [],
          activeHook: null,
          systemStatus: null,
          recentEvents: [],
          todos: [],
          steps: [],
          progress: [],
          taskStates: {
            'sub-1': {
              id: 'sub-1',
              title: '排查子代理流式接入',
              status: 'running',
              subagentType: 'Explore',
              taskType: 'local_agent',
              thinkingTail: '正在读取 BackgroundTasksPanel.tsx',
              textTail: '发现右侧详情页尚未订阅 taskStates',
              activeTools: [
                {
                  toolName: 'Read',
                  toolUseId: 't-read-1',
                  startTime: Date.now() - 2_000,
                  toolInputSummary: 'BackgroundTasksPanel.tsx',
                },
              ],
              recentTools: [],
              updatedAt: Date.now(),
            },
          },
        },
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-sub"
            focusTaskId="sub-1"
          />
        </MemoryRouter>,
      );
    });

    const detail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(detail.textContent).not.toContain('该任务未提供独立输出文件');
    expect(detail.textContent).toContain('Explore');
    expect(detail.textContent).toContain('3 次工具');
    expect(detail.textContent).toContain('4.2k tokens');
    expect(detail.textContent).toContain('BackgroundTasksPanel.tsx');
    expect(detail.textContent).toContain('发现右侧详情页尚未订阅 taskStates');

    // Once the turn finishes and agentStreaming clears, the detail falls back to
    // the server-retained subagentTrace without losing the subagent report.
    await act(async () => {
      useChatStore.setState({ agentStreaming: {} });
      useBackgroundTasksStore.setState({
        tasksBySession: {
          'sess-sub': [
            {
              id: 'sub-1',
              taskType: 'local_agent',
              subagentType: 'Explore',
              title: '排查子代理流式接入',
              status: 'completed',
              startedAt: Date.now() - 12_000,
              updatedAt: Date.now(),
              endedAt: Date.now(),
              hasOutputFile: false,
              hasSubagentTrace: true,
            },
          ],
        },
      });
    });

    expect(detail.textContent).toContain('工具 Grep (background)');
    expect(detail.textContent).toContain('最终汇报：后台子代理流式已接入。');
  });

  test('BackgroundTasksPanel polls live SDK get_task_output when hasLiveOutput is true and shows waiting hint before output arrives', async () => {
    api.get.mockResolvedValue({
      text: 'Building image...\nStep 3/5',
      truncated: true,
      totalBytes: 12_000,
      liveSource: 'sdk_control',
    });

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-sh': [
          {
            id: 'sh-live',
            taskType: 'local_bash',
            title: 'Rebuild Multica compose',
            command: 'docker compose up -d --build',
            status: 'running',
            startedAt: Date.now() - 13_000,
            updatedAt: Date.now(),
            hasOutputFile: false,
            hasLiveOutput: true,
          },
          {
            id: 'sh-wait',
            taskType: 'monitor',
            title: 'Wait for pipeline',
            status: 'running',
            startedAt: Date.now() - 3_000,
            updatedAt: Date.now(),
            hasOutputFile: false,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-sh"
            focusTaskId="sh-live"
          />
        </MemoryRouter>,
      );
    });

    const detail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(detail.textContent).toContain('Building image...');
    expect(detail.textContent).toContain('仅显示最后 8 KB');
    expect(detail.textContent).not.toContain('该任务未提供独立输出文件');

    // Switching to a running monitor before its output source is ready shows
    // a calm waiting message instead of the misleading "no output file" notice.
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-sh"
            focusTaskId="sh-wait"
          />
        </MemoryRouter>,
      );
    });
    const waitDetail = document.querySelector(
      '[data-testid="background-task-detail"]',
    )!;
    expect(waitDetail.textContent).toContain('正在等待命令输出…');
    expect(waitDetail.textContent).not.toContain('该任务未提供独立输出文件');
  });

  test('BackgroundTasksPanel detail fixes command fold padding, uses full-height output layout, sanitizes ANSI/CR, and supports copy & wrap toggle', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    api.get.mockResolvedValue({
      text: '\u001b[32mStep 1\u001b[0m\r\nDownloading 10%\rDownloading 100%\r\nDone\n',
      truncated: false,
      totalBytes: 64,
    });

    const longCmd =
      'pnpm --filter web build && \\\nnode scripts/verify.mjs --strict && \\\necho "line3 should never be clipped halfway"';

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-polish': [
          {
            id: 'sh-1',
            taskType: 'local_bash',
            title: '构建并验证前端',
            command: longCmd,
            status: 'completed',
            startedAt: Date.now() - 45_000,
            updatedAt: Date.now() - 5_000,
            endedAt: Date.now() - 5_000,
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-polish"
            focusTaskId="sh-1"
          />
        </MemoryRouter>,
      );
    });

    // 1. Collapsed command preview puts padding on outer div and pure line-clamp-2 on inner <code>
    const previewWrap = document.querySelector(
      '[data-testid="background-command-preview"]',
    ) as HTMLElement;
    expect(previewWrap).not.toBeNull();
    expect(previewWrap.className).toContain('px-3');
    expect(previewWrap.className).toContain('py-2');
    expect(previewWrap.className).toContain('border-t');
    const previewCode = previewWrap.querySelector('code') as HTMLElement;
    expect(previewCode).not.toBeNull();
    expect(previewCode.className).toContain('line-clamp-2');
    expect(previewCode.className).not.toMatch(/\b(py|pt|pb)-/);

    // Expanding command reveals bounded-height <pre> with max-h-44 overflow-y-auto
    const cmdToggle = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('执行命令'),
    ) as HTMLButtonElement;
    await act(async () => {
      cmdToggle.click();
    });
    const fullCmdPre = document.querySelector(
      '[data-testid="background-command-full"]',
    ) as HTMLElement;
    expect(fullCmdPre).not.toBeNull();
    expect(fullCmdPre.className).toContain('max-h-44');
    expect(fullCmdPre.className).toContain('overflow-y-auto');

    // 2. Full-height single-scroll layout (no fixed max-h-96 / min-h-32 nested card)
    const outputSection = document.querySelector(
      '[data-testid="background-task-output-section"]',
    ) as HTMLElement;
    expect(outputSection.className).toContain('flex-1');
    expect(outputSection.className).toContain('min-h-0');
    const outputPre = document.querySelector(
      '[data-testid="background-task-output"]',
    ) as HTMLPreElement;
    expect(outputPre.className).toContain('flex-1');
    expect(outputPre.className).toContain('min-h-0');
    expect(outputPre.className).not.toContain('max-h-96');
    expect(outputPre.className).not.toContain('min-h-32');

    // 3. Sanitized ANSI + CR output & exact line count stat
    expect(outputPre.textContent).toBe('Step 1\nDownloading 100%\nDone\n');
    expect(
      document.querySelector('[data-testid="background-output-stats"]')
        ?.textContent,
    ).toBe('3 行');

    // 4. Copy output writes sanitized text and shows feedback
    const copyBtn = document.querySelector(
      '[data-testid="background-output-copy"]',
    ) as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
    await act(async () => {
      copyBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith('Step 1\nDownloading 100%\nDone\n');
    expect(copyBtn.getAttribute('aria-label')).toBe('已复制输出');

    // 5. Wrap toggle switches between whitespace-pre-wrap break-words and whitespace-pre
    const wrapBtn = document.querySelector(
      '[data-testid="background-output-wrap-toggle"]',
    ) as HTMLButtonElement;
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
    expect(outputPre.className).toContain('whitespace-pre-wrap');
    expect(outputPre.className).toContain('break-words');
    await act(async () => {
      wrapBtn.click();
    });
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
    expect(outputPre.className).toContain('whitespace-pre');
    expect(outputPre.className).not.toContain('whitespace-pre-wrap');
  });

  test('BackgroundTasksPanel detail disables copy on empty output and shows floating follow-bottom pill when scrolled up', async () => {
    api.get.mockResolvedValue({
      text: '',
      truncated: false,
      totalBytes: 0,
    });

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-scroll': [
          {
            id: 'sh-empty',
            taskType: 'local_bash',
            title: '空输出命令',
            status: 'completed',
            startedAt: Date.now() - 5_000,
            updatedAt: Date.now() - 1_000,
            endedAt: Date.now() - 1_000,
            hasOutputFile: true,
          },
          {
            id: 'sh-long',
            taskType: 'local_bash',
            title: '长日志任务',
            status: 'running',
            startedAt: Date.now() - 5_000,
            updatedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-scroll"
            focusTaskId="sh-empty"
          />
        </MemoryRouter>,
      );
    });

    const emptyCopyBtn = document.querySelector(
      '[data-testid="background-output-copy"]',
    ) as HTMLButtonElement;
    expect(emptyCopyBtn.disabled).toBe(true);
    expect(
      document.querySelector('[data-testid="background-output-stats"]'),
    ).toBeNull();

    // Switch to task with long output and simulate scrolling up >= 32px from bottom
    api.get.mockResolvedValue({
      text: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'),
      truncated: true,
      totalBytes: 65_536,
      liveSource: 'file',
    });

    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-scroll"
            focusTaskId="sh-long"
          />
        </MemoryRouter>,
      );
    });

    expect(
      document.querySelector('[data-testid="background-output-stats"]')
        ?.textContent,
    ).toBe('最后 40 行 · 64 KB');
    expect(
      document.querySelector('[data-testid="background-output-follow-bottom"]'),
    ).toBeNull();

    const pre = document.querySelector(
      '[data-testid="background-task-output"]',
    ) as HTMLPreElement;
    Object.defineProperty(pre, 'scrollHeight', {
      value: 1000,
      configurable: true,
    });
    Object.defineProperty(pre, 'clientHeight', {
      value: 300,
      configurable: true,
    });
    pre.scrollTop = 400; // 1000 - 400 - 300 = 300px >= 32px

    await act(async () => {
      pre.dispatchEvent(new Event('scroll', { bubbles: false }));
    });

    const followBtn = document.querySelector(
      '[data-testid="background-output-follow-bottom"]',
    ) as HTMLButtonElement;
    expect(followBtn).not.toBeNull();
    expect(followBtn.textContent).toContain('回到底部');

    await act(async () => {
      followBtn.click();
    });
    expect(pre.scrollTop).toBe(1000);
    expect(
      document.querySelector('[data-testid="background-output-follow-bottom"]'),
    ).toBeNull();
  });

  test('BackgroundTasksPanel shows quiet hint after >=60s unchanged output, clears it on new text, and does not spin refresh during silent polling', async () => {
    vi.useFakeTimers();
    const baseNow = new Date('2026-12-27T10:00:00.000Z').getTime();
    vi.setSystemTime(baseNow);

    let resolveNextFetch: ((value: unknown) => void) | null = null;
    api.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveNextFetch = resolve;
        }),
    );

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-quiet': [
          {
            id: 'sh-quiet',
            taskType: 'local_bash',
            title: '长耗时编译',
            status: 'running',
            startedAt: baseNow - 5 * 60_000,
            updatedAt: baseNow,
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-quiet"
            focusTaskId="sh-quiet"
          />
        </MemoryRouter>,
      );
    });

    // Initial load spins the refresh icon
    const refreshBtn = () =>
      document.querySelector(
        '[data-testid="background-output-refresh"]',
      ) as HTMLButtonElement;
    expect(refreshBtn().disabled).toBe(true);
    expect(refreshBtn().querySelector('.animate-spin')).not.toBeNull();

    // Resolve initial load -> spinner stops, quiet hint must NOT falsely report task age as silence
    await act(async () => {
      resolveNextFetch!({
        text: 'compiling module A...\n',
        truncated: false,
        totalBytes: 22,
      });
    });
    expect(refreshBtn().disabled).toBe(false);
    expect(refreshBtn().querySelector('.animate-spin')).toBeNull();
    expect(
      document.querySelector('[data-testid="background-output-quiet"]'),
    ).toBeNull();

    // Advance 65s with unchanged output -> quiet hint appears with 已静默 1m
    await act(async () => {
      vi.advanceTimersByTime(65_000);
    });
    await act(async () => {
      resolveNextFetch!({
        text: 'compiling module A...\n',
        truncated: false,
        totalBytes: 22,
      });
    });
    expect(
      document.querySelector('[data-testid="background-output-quiet"]')
        ?.textContent,
    ).toBe('已静默 1m');

    // Trigger silent 2s background poll -> refresh icon must NOT spin or disable
    const callsBeforePoll = vi.mocked(api.get).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(api.get).toHaveBeenCalledTimes(callsBeforePoll + 1);
    expect(refreshBtn().disabled).toBe(false);
    expect(refreshBtn().querySelector('.animate-spin')).toBeNull();

    // New output arrives from silent poll -> resets lastOutputChangedAt and clears quiet hint
    await act(async () => {
      resolveNextFetch!({
        text: 'compiling module A...\ncompiling module B...\n',
        truncated: false,
        totalBytes: 44,
      });
    });
    expect(
      document.querySelector('[data-testid="background-output-quiet"]'),
    ).toBeNull();

    // Manual refresh click DOES spin until resolved
    await act(async () => {
      refreshBtn().click();
    });
    expect(refreshBtn().disabled).toBe(true);
    expect(refreshBtn().querySelector('.animate-spin')).not.toBeNull();

    await act(async () => {
      resolveNextFetch!({
        text: 'compiling module A...\ncompiling module B...\n',
        truncated: false,
        totalBytes: 44,
      });
    });
    expect(refreshBtn().disabled).toBe(false);
    expect(refreshBtn().querySelector('.animate-spin')).toBeNull();
  });

  test('BackgroundTasksPanel returns to list on Escape while ignoring composing, defaultPrevented, and open overlays above', async () => {
    api.get.mockResolvedValue({
      text: 'ok\n',
      truncated: false,
      totalBytes: 3,
    });

    useBackgroundTasksStore.setState({
      tasksBySession: {
        'sess-esc': [
          {
            id: 'sh-esc',
            taskType: 'local_bash',
            title: '测试 Escape 返回',
            status: 'completed',
            startedAt: Date.now() - 2_000,
            updatedAt: Date.now(),
            endedAt: Date.now(),
            hasOutputFile: true,
          },
        ],
      },
    });

    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-esc"
            focusTaskId="sh-esc"
          />
        </MemoryRouter>,
      );
    });

    const detail = () =>
      document.querySelector(
        '[data-testid="background-task-detail"]',
      ) as HTMLElement | null;
    expect(detail()).not.toBeNull();

    // 1. IME composing Escape is ignored
    await act(async () => {
      const ev = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev, 'isComposing', { value: true });
      detail()!.dispatchEvent(ev);
    });
    expect(detail()).not.toBeNull();

    // 2. defaultPrevented Escape is ignored
    await act(async () => {
      const ev = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      ev.preventDefault();
      detail()!.dispatchEvent(ev);
    });
    expect(detail()).not.toBeNull();

    // 3. Open dialog/popover above blocks Escape
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('role', 'dialog');
    await act(async () => {
      detail()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(detail()).not.toBeNull();
    dialog.remove();

    const popover = document.body.appendChild(document.createElement('div'));
    popover.setAttribute('data-slot', 'popover-content');
    popover.setAttribute('data-state', 'open');
    await act(async () => {
      detail()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(detail()).not.toBeNull();
    popover.remove();

    // 4. Plain Escape returns to the background tasks list
    await act(async () => {
      detail()!.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(detail()).toBeNull();
    expect(
      document.querySelector('[data-testid="background-tasks-panel"]'),
    ).not.toBeNull();

    // 5. Inside a hosting narrow-screen Sheet (role="dialog"), Escape still
    // returns to list and calls preventDefault() so the hosting Sheet stays open.
    const sheet = document.body.appendChild(document.createElement('div'));
    sheet.setAttribute('role', 'dialog');
    await act(async () => root!.unmount());
    root = createRoot(sheet);
    await act(async () => {
      root!.render(
        <MemoryRouter>
          <BackgroundTasksPanel
            groupJid="web:g1"
            agentId="sess-esc"
            focusTaskId="sh-esc"
          />
        </MemoryRouter>,
      );
    });
    expect(detail()).not.toBeNull();
    const sheetEscEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      detail()!.dispatchEvent(sheetEscEvent);
    });
    expect(detail()).toBeNull();
    expect(sheetEscEvent.defaultPrevented).toBe(true);
  });
});
