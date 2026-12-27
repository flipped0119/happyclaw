import { describe, expect, test } from 'vitest';
import {
  BACKGROUND_DOCK_AUTO_EXPAND_MAX,
  backgroundDockBucket,
  createDockExpandState,
  defaultDockExpanded,
  formatQuietDuration,
  isDockExpanded,
  reconcileDockExpandState,
  sanitizeTerminalOutput,
  sdkKindLabel,
  selectDockBackgroundItems,
  selectPanelBackgroundSections,
  summarizeBackgroundItems,
} from './background-work';
import type { SessionBackgroundTask } from '../stores/background-tasks';
import type { WorkItemView } from '../work-items';

function workItem(
  seq: number,
  overrides: Partial<WorkItemView> = {},
): WorkItemView {
  return {
    id: `wi-${seq}`,
    seq,
    workspaceJid: 'web:alpha',
    workspaceFolder: 'alpha',
    workspaceName: 'Alpha',
    channelJid: 'web:alpha#agent:main',
    channelName: null,
    agentId: `worker-${seq}`,
    title: `任务 ${seq}`,
    sourceMessageId: `delegate:${seq}`,
    sourceRouteJid: 'web:alpha#agent:main',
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
    createdAt: `2026-11-01T01:0${seq}:00.000Z`,
    updatedAt: `2026-11-01T02:0${seq}:00.000Z`,
    endedAt: null,
    ...overrides,
  } as WorkItemView;
}

function sdkTask(
  id: string,
  overrides: Partial<SessionBackgroundTask> = {},
): SessionBackgroundTask {
  return {
    id,
    taskType: 'local_bash',
    title: `命令 ${id}`,
    status: 'running',
    startedAt: 1_000,
    updatedAt: 2_000,
    hasOutputFile: true,
    ...overrides,
  };
}

test.each(['mcp_task', 'mcp_server_call'])(
  'labels %s as an MCP task',
  (taskType) => {
    expect(sdkKindLabel(taskType)).toBe('MCP 任务');
  },
);

describe('background work dock auto-expand threshold (<=2 expanded, >=3 collapsed)', () => {
  test('defaultDockExpanded enforces <=2 expanded and >=3 collapsed', () => {
    expect(BACKGROUND_DOCK_AUTO_EXPAND_MAX).toBe(2);
    expect(defaultDockExpanded(0)).toBe(false);
    expect(defaultDockExpanded(1)).toBe(true);
    expect(defaultDockExpanded(2)).toBe(true);
    expect(defaultDockExpanded(3)).toBe(false);
    expect(defaultDockExpanded(7)).toBe(false);
  });

  test('manual toggle persists within a bucket and resets on boundary crossings', () => {
    // Starts with 2 items (compact -> expanded by default)
    let state = createDockExpandState(2);
    expect(isDockExpanded(state, 2)).toBe(true);

    // User collapses while at 2 items
    state = { bucket: backgroundDockBucket(2), manualOverride: false };
    expect(isDockExpanded(state, 2)).toBe(false);
    expect(isDockExpanded(state, 1)).toBe(false);

    // 3rd item arrives -> crosses compact -> many -> override clears -> collapsed
    state = reconcileDockExpandState(state, 3);
    expect(state.manualOverride).toBeNull();
    expect(isDockExpanded(state, 3)).toBe(false);

    // User expands at 3 items; 4th..7th item arrives -> stays expanded while inspecting
    state = { bucket: backgroundDockBucket(3), manualOverride: true };
    expect(isDockExpanded(state, 4)).toBe(true);
    expect(isDockExpanded(state, 7)).toBe(true);

    // Tasks finish down to 2 items -> crosses many -> compact -> override clears -> expanded
    state = reconcileDockExpandState(state, 2);
    expect(state.manualOverride).toBeNull();
    expect(isDockExpanded(state, 2)).toBe(true);

    // All tasks finish -> empty -> false
    state = reconcileDockExpandState(state, 0);
    expect(isDockExpanded(state, 0)).toBe(false);
  });
});

describe('unified background work selection & fail-visible sorting', () => {
  test('sorts attention -> failed -> running -> completed/stopped across delegated and SDK tasks', () => {
    const items = selectDockBackgroundItems({
      workItems: [
        workItem(1, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T05:00:00.000Z',
        }),
        workItem(2, { status: 'open', stage: 'working' }),
        workItem(3, {
          status: 'ended',
          stage: 'ended',
          outcome: 'failed',
          endedAt: '2026-11-01T05:01:00.000Z',
        }),
        workItem(4, {
          status: 'open',
          stage: 'answer',
          attention: '需要确认方案',
        }),
      ],
      sdkTasks: [
        sdkTask('bash-run', { status: 'running', startedAt: 5_000 }),
        sdkTask('bash-done', {
          status: 'completed',
          endedAt: Date.parse('2026-11-01T05:02:00.000Z'),
        }),
        sdkTask('bash-fail', {
          status: 'failed',
          endedAt: Date.parse('2026-11-01T05:02:00.000Z'),
        }),
      ],
      sessionId: 'main',
      personWroteAt: Date.parse('2026-11-01T04:00:00.000Z'),
      includeDelegated: true,
    });

    // Completed SDK task stays in sidebar panel only, not dock
    expect(items.map((i) => `${i.key}:${i.status}`)).toEqual([
      'work:wi-4:attention',
      'sdk:bash-fail:failed',
      'work:wi-3:failed',
      'sdk:bash-run:running',
      'work:wi-2:running',
      'work:wi-1:completed',
    ]);

    expect(summarizeBackgroundItems(items)).toEqual({
      total: 6,
      attention: 1,
      running: 2,
      failed: 2,
      completed: 1,
      stopped: 0,
    });
  });

  test('clears ended delegated and failed SDK items once person writes again', () => {
    const items = selectDockBackgroundItems({
      workItems: [
        workItem(1, { status: 'open', stage: 'working' }),
        workItem(2, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T05:00:00.000Z',
        }),
      ],
      sdkTasks: [
        sdkTask('bash-fail', {
          status: 'failed',
          endedAt: Date.parse('2026-11-01T05:00:00.000Z'),
        }),
      ],
      sessionId: 'main',
      personWroteAt: Date.parse('2026-11-01T06:00:00.000Z'),
      includeDelegated: true,
    });
    expect(items.map((i) => i.key)).toEqual(['work:wi-1']);
  });

  test('selectPanelBackgroundSections keeps ended SDK & delegated tasks grouped cleanly', () => {
    const sections = selectPanelBackgroundSections({
      workItems: [
        workItem(1, { stage: 'approval', attention: '等待批准' }),
        workItem(2, { stage: 'working' }),
        workItem(3, {
          status: 'ended',
          stage: 'ended',
          outcome: 'completed',
          endedAt: '2026-11-01T05:00:00.000Z',
        }),
      ],
      sdkTasks: [
        sdkTask('b1', { status: 'running' }),
        sdkTask('b2', { status: 'completed', endedAt: 9_000 }),
      ],
      sessionId: 'main',
      includeDelegated: true,
    });

    expect(sections.attention.map((i) => i.key)).toEqual(['work:wi-1']);
    expect(sections.running.map((i) => i.key)).toEqual(['sdk:b1', 'work:wi-2']);
    expect(sections.ended.map((i) => i.key)).toEqual(['work:wi-3', 'sdk:b2']);
  });
});

describe('sanitizeTerminalOutput and formatQuietDuration', () => {
  test('strips ANSI CSI colors, cursor/erase codes, and OSC sequences', () => {
    const raw =
      '\u001b]0;build-task\u0007' +
      '\u001b[1;32m✓ PASS\u001b[0m src/app.test.ts\u001b[K\n' +
      '\u001b]8;;https://example.com\u001b\\report\u001b]8;;\u001b\\ \u001b[38;5;208mwarn\u001b[0m\n';
    expect(sanitizeTerminalOutput(raw)).toEqual({
      text: '✓ PASS src/app.test.ts\nreport warn\n',
      lineCount: 2,
    });
  });

  test('normalizes CRLF and collapses bare CR progress-bar overwrites to the final segment', () => {
    const raw =
      'Step 1/3\r\n' +
      'Downloading 10%\rDownloading 50%\rDownloading 100%\r\n' +
      '\u001b[36mBuilding 25%\u001b[0m\r\u001b[36mBuilding 80%\u001b[0m\r';
    expect(sanitizeTerminalOutput(raw)).toEqual({
      text: 'Step 1/3\nDownloading 100%\nBuilding 80%',
      lineCount: 3,
    });
  });

  test('computes accurate lineCount for empty, ANSI-only, single-line, and trailing-newline outputs', () => {
    expect(sanitizeTerminalOutput('')).toEqual({ text: '', lineCount: 0 });
    expect(sanitizeTerminalOutput('\u001b[32m\u001b[0m')).toEqual({
      text: '',
      lineCount: 0,
    });
    expect(sanitizeTerminalOutput('\r\r')).toEqual({ text: '', lineCount: 0 });
    expect(sanitizeTerminalOutput('single line')).toEqual({
      text: 'single line',
      lineCount: 1,
    });
    expect(sanitizeTerminalOutput('single line\n')).toEqual({
      text: 'single line\n',
      lineCount: 1,
    });
    expect(sanitizeTerminalOutput('a\nb\nc\n')).toEqual({
      text: 'a\nb\nc\n',
      lineCount: 3,
    });
    expect(sanitizeTerminalOutput('a\nb\n\n')).toEqual({
      text: 'a\nb\n\n',
      lineCount: 3,
    });
  });

  test('formatQuietDuration stays silent below 60s and formats minutes, hours, and days', () => {
    expect(formatQuietDuration(0)).toBeNull();
    expect(formatQuietDuration(59_999)).toBeNull();
    expect(formatQuietDuration(60_000)).toBe('已静默 1m');
    expect(formatQuietDuration(5 * 60_000 + 40_000)).toBe('已静默 5m');
    expect(formatQuietDuration(2 * 3600_000)).toBe('已静默 2h');
    expect(formatQuietDuration(48 * 3600_000)).toBe('已静默 2d');
  });
});
