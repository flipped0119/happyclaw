// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { WORK_EVENT_LABELS, WORK_REPORT_LABELS } from '../../lib/team-mode';
import { afterEach, describe, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ api }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { DelegatedTaskCards } = await import('./DelegatedTaskCards');
const { useWorkItemsStore } = await import('../../stores/work-items');
const { useBackgroundTasksStore } =
  await import('../../stores/background-tasks');
const { useConfirmStore } = await import('../../stores/confirm');
const { useAuthStore } = await import('../../stores/auth');
import type { WorkItemView } from '../../work-items';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const WS = 'web:alpha';

function item(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: WS,
    workspaceFolder: 'alpha',
    workspaceName: 'Alpha',
    channelJid: `${WS}#agent:main`,
    channelName: null,
    agentId: `worker-${seq}`,
    title: `任务 ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: `${WS}#agent:main`,
    origin: 'delegated',
    originAgentId: 'main',
    originInputId: 'in-1',
    originSessionName: '主会话',
    status: 'open',
    outcome: null,
    stage: 'working',
    lastReport: null,
    lastSummary: null,
    attention: null,
    approvedAt: null,
    createdAt: '2026-11-01T01:00:00.000Z',
    updatedAt: '2026-11-01T02:00:00.000Z',
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

const ended = (
  seq: number,
  outcome: WorkItemView['outcome'],
  endedAt = '2026-11-01T05:00:00.000Z',
) =>
  item(seq, {
    status: 'ended',
    stage: 'ended',
    outcome,
    endedAt,
    updatedAt: endedAt,
  });

let root: Root | null = null;

function CurrentPath() {
  return <output>{useLocation().pathname}</output>;
}

async function render(items: WorkItemView[], personWroteAt = 0) {
  useWorkItemsStore.setState({
    items: Object.fromEntries(items.map((entry) => [entry.id, entry])),
    requested: { [WS]: 'recent' },
    busy: {},
    details: {},
  });
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <CurrentPath />
        <DelegatedTaskCards
          groupJid={WS}
          sessionId="main"
          personWroteAt={personWroteAt}
        />
      </MemoryRouter>,
    );
  });
}

const dock = () =>
  document.querySelector('[data-testid="background-work-dock"]');
const toggleBtn = () =>
  document.querySelector(
    '[data-testid="background-work-dock-toggle"]',
  ) as HTMLButtonElement | null;
const rows = () => [...document.querySelectorAll('[role="listitem"]')];
const button = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll('button')].find(
    (entry) => entry.textContent?.trim() === text,
  ) as HTMLButtonElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
  useBackgroundTasksStore.setState({ tasksBySession: {} });
  useAuthStore.setState({ user: null });
});

describe('delegated task dock (Beautiful UI TaskRows + <=2 expanded / >=3 collapsed)', () => {
  test('previews fresh detail newest first and navigates only on explicit request', async () => {
    const summary = '完整摘要'.repeat(80);
    const task = item(1, { lastSummary: summary });
    api.get.mockResolvedValue({
      item: task,
      events: [
        {
          id: 1,
          kind: 'input',
          triggerMessageId: task.sourceMessageId,
          createdAt: task.createdAt,
          text: '原始要求',
        },
        {
          id: 3,
          kind: 'report',
          state: 'progress',
          createdAt: task.updatedAt,
          text: '最新进展',
        },
        {
          id: 2,
          kind: 'input',
          triggerMessageId: 'followup',
          createdAt: task.createdAt,
          text: '追加说明',
        },
      ],
    });
    await render([item(1)]);
    expect(
      document.querySelector('[data-testid="work-item-preview-dialog"]'),
    ).toBeNull();
    expect(api.get).not.toHaveBeenCalledWith('/api/work-items/wi-1');
    await act(async () => button('详情')!.click());
    const dialog = document.querySelector(
      '[data-testid="work-item-preview-dialog"]',
    )!;
    expect(api.get).toHaveBeenCalledExactlyOnceWith('/api/work-items/wi-1');
    expect(dialog.classList.contains('sm:max-w-2xl')).toBe(true);
    expect(dialog.textContent).toContain(summary);
    expect(dialog.textContent).toContain('时间线');
    const entries = [...dialog.querySelectorAll('li')];
    expect(
      entries.map((entry) => entry.querySelector('p')?.textContent),
    ).toEqual(['最新进展', '追加说明', '原始要求']);
    expect(entries[0].textContent).toContain(WORK_EVENT_LABELS.report);
    expect(entries[0].textContent).toContain(WORK_REPORT_LABELS.progress);
    expect(entries[1].textContent).toContain(WORK_EVENT_LABELS.input);
    expect(entries[2].textContent).toContain(WORK_EVENT_LABELS.input);
    expect(dialog.textContent).not.toContain('仅显示最近');
    expect(document.querySelector('output')!.textContent).toBe('/');
    await act(async () => button('打开完整页', dialog)!.click());
    expect(document.querySelector('output')!.textContent).toBe('/work/wi-1');
    expect(dialog.isConnected).toBe(false);
  });

  test('limits the timeline to the latest eight events and points to the full page', async () => {
    const task = item(1);
    const events = [5, 1, 9, 3, 6, 10, 2, 4, 8, 7].map((minute) => ({
      id: 11 - minute,
      kind: 'report',
      state: 'progress',
      createdAt: new Date(
        Date.parse(task.createdAt) + minute * 60000,
      ).toISOString(),
      text: minute === 10 ? '' : `进度 ${minute}`,
    }));
    api.get.mockResolvedValue({ item: task, events });
    await render([task]);
    await act(async () => button('详情')!.click());
    const dialog = document.querySelector(
      '[data-testid="work-item-preview-dialog"]',
    )!;
    const entries = [...dialog.querySelectorAll('li')];
    expect(entries).toHaveLength(8);
    expect(entries[0].querySelector('p')).toBeNull();
    expect(entries[0].textContent).toContain(WORK_EVENT_LABELS.report);
    expect(entries[0].textContent).toContain(WORK_REPORT_LABELS.progress);
    expect(
      entries.slice(1).map((entry) => entry.querySelector('p')?.textContent),
    ).toEqual([9, 8, 7, 6, 5, 4, 3].map((n) => `进度 ${n}`));
    expect(dialog.querySelectorAll('time.tabular-nums')).toHaveLength(8);
    expect(dialog.textContent).toContain(
      '仅显示最近 8 条（共 10 条），更多请打开完整页查看。',
    );
  });

  test.each([true, false])(
    'opens a summary-free row from header or disclosure and sends steer=%s',
    async (steer) => {
      const task = item(1);
      api.post.mockResolvedValue({ item: task });
      api.get.mockResolvedValue({ item: task, events: [] });
      await render([task]);
      const toggle = () =>
        rows()[0].querySelector<HTMLButtonElement>('button[aria-expanded]')!;
      const field = () =>
        document.querySelector<HTMLInputElement>(
          '[data-testid="work-item-followup-input"]',
        );
      await act(async () => button('引导')!.click());
      expect(toggle().getAttribute('aria-expanded')).toBe('true');
      expect(button('任务详情')).toBeUndefined();
      expect(button('查看 Worker 会话')).toBeUndefined();
      const type = async () =>
        act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )!.set!.call(field(), '  检查日志  ');
          field()!.dispatchEvent(new Event('input', { bubbles: true }));
        });
      await type();
      if (!steer) {
        await act(async () => toggle().click());
        await act(async () => toggle().click());
        expect(field()).toBeNull();
        await act(async () => button('引导 / 跟进')!.click());
        expect(field()!.value).toBe('');
        await type();
      }
      await act(async () => button(steer ? '插话引导' : '排队跟进')!.click());
      expect(api.post).toHaveBeenCalledExactlyOnceWith(
        '/api/work-items/wi-1/followup',
        { message: '检查日志', steer },
      );
      expect(field()).toBeNull();
    },
  );

  test('1-2 items expand by default and show fail-visible status order', async () => {
    await render([
      item(1, { lastSummary: '已读完接口定义，正在补示例。' }),
      item(2, { stage: 'answer', attention: '要不要覆盖旧文档？' }),
    ]);
    expect(dock()?.getAttribute('aria-label')).toBe('后台任务');
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(dock()?.textContent).toContain('1 个等你处理');
    expect(dock()?.textContent).toContain('1 个进行中');
    // Attention item sorts before ordinary running item.
    expect(rows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('#2 任务 2等你回答要不要覆盖旧文档？'),
      expect.stringContaining('#1 任务 1已读完接口定义，正在补示例。'),
    ]);
  });

  test('3+ items collapse by default into a single summary bar and expand on click', async () => {
    await render([
      item(1, { lastSummary: '已读完接口定义，正在补示例。' }),
      item(2, {
        stage: 'answer',
        lastReport: 'blocked',
        attention: '要不要覆盖旧文档？',
      }),
      ended(3, 'completed'),
      ended(4, 'failed'),
      ended(5, 'stopped'),
      item(6, { origin: 'team', originAgentId: null }),
      item(7, { originAgentId: 'other' }),
    ]);
    expect(dock()?.getAttribute('data-expanded')).toBe('false');
    expect(dock()?.getAttribute('data-item-count')).toBe('5');
    expect(rows()).toHaveLength(0);
    expect(dock()?.textContent).toContain('1 个等你处理');
    expect(dock()?.textContent).toContain('1 个失败');
    expect(dock()?.textContent).toContain('1 个进行中');

    await act(async () => toggleBtn()!.click());
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(rows()).toHaveLength(5);
    // Priority order: attention (#2) -> failed (#4) -> running (#1) -> ended (#3, #5)
    expect(rows()[0].textContent).toContain('#2 任务 2');
    expect(rows()[1].textContent).toContain('#4 任务 4');
    expect(rows()[2].textContent).toContain('#1 任务 1');
  });

  test('distinguishes a blocked waiting worker from a running one even without stage=answer', async () => {
    await render([
      item(1, { lastSummary: '正在执行检索。' }),
      item(2, { lastReport: 'blocked', attention: '等待确认路径' }),
    ]);
    expect(dock()?.textContent).toContain('1 个等你处理');
    expect(dock()?.textContent).toContain('1 个进行中');
    expect(dock()?.textContent).not.toContain('2 个进行中');
  });

  test('ended tasks go once the person writes again; open ones stay', async () => {
    await render(
      [item(1), ended(2, 'completed', '2026-11-01T05:00:00.000Z')],
      Date.parse('2026-11-01T06:00:00.000Z'),
    );
    expect(dock()?.getAttribute('data-expanded')).toBe('true');
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('#1 任务 1');
  });

  test('nothing renders when the session delegated nothing', async () => {
    await render([item(6, { origin: 'team', originAgentId: null })]);
    expect(dock()).toBeNull();
  });

  test('stopping asks first and posts only once confirmed', async () => {
    api.post.mockResolvedValue({ item: ended(1, 'stopped') });
    api.get.mockResolvedValue({ item: ended(1, 'stopped'), events: [] });
    await render([item(1), ended(2, 'completed')]);
    // Running #1 comes before ended #2.
    expect(button('停止', rows()[1])).toBeUndefined();

    await act(async () => button('停止', rows()[0])!.click());
    expect(useConfirmStore.getState().pending).toMatchObject({
      title: '停止 #1 任务 1？',
      variant: 'danger',
    });
    await act(async () => useConfirmStore.getState().settle(false));
    expect(api.post).not.toHaveBeenCalled();

    await act(async () => button('停止', rows()[0])!.click());
    await act(async () => useConfirmStore.getState().settle(true));
    expect(api.post).toHaveBeenCalledWith('/api/work-items/wi-1/stop');
    expect(dock()?.textContent).toContain('已停止');
  });
});
