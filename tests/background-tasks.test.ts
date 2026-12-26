import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  _resetBackgroundTasksForTests,
  clearSessionBackgroundTasks,
  hasSessionBackgroundTask,
  listSessionBackgroundTasks,
  markSessionBackgroundTasksEndedOnRunnerExit,
  readBackgroundTaskOutputTail,
  recordBackgroundTaskEvent,
} from '../src/background-tasks.js';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import {
  progressToolStep,
  startToolStep,
  stepList,
} from '../src/stream-steps.js';
import type { StreamEvent } from '../src/stream-event.types.js';

const JID = 'web:ws-1#agent:sess-1';
const tmpDirs: string[] = [];

function makeTempFile(name: string, content: Buffer | string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bg-tasks-'));
  tmpDirs.push(dir);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

afterEach(() => {
  _resetBackgroundTasksForTests();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('background task registry', () => {
  it('tracks detached local_bash lifecycle and never leaks outputFile path', () => {
    const outPath = makeTempFile('bg.output', 'line 1\nline 2\n');

    const r1 = recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_start',
        taskId: 'toolu_bash_1',
        taskType: 'local_bash',
        taskDescription: '全仓存量导入',
        toolInput: { command: 'npm run sync -- --all' },
        outputFile: outPath,
        isBackground: true,
      },
      1000,
    );
    expect(r1.changed).toBe(true);
    expect(r1.tasks).toHaveLength(1);
    expect(r1.tasks[0]).toMatchObject({
      id: 'toolu_bash_1',
      taskType: 'local_bash',
      title: '全仓存量导入',
      command: 'npm run sync -- --all',
      status: 'running',
      startedAt: 1000,
      hasOutputFile: true,
    });
    expect('outputFile' in r1.tasks[0]).toBe(false);
    expect(hasSessionBackgroundTask(JID, 'toolu_bash_1')).toBe(true);

    const tail = readBackgroundTaskOutputTail(JID, 'toolu_bash_1');
    expect(tail).toEqual({
      text: 'line 1\nline 2\n',
      truncated: false,
      totalBytes: 14,
    });

    const r2 = recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_notification',
        taskId: 'toolu_bash_1',
        taskStatus: 'completed',
        taskSummary: 'imported 52 issues',
      },
      5000,
    );
    expect(r2.changed).toBe(true);
    expect(r2.tasks[0]).toMatchObject({
      id: 'toolu_bash_1',
      status: 'completed',
      command: 'npm run sync -- --all',
      summary: 'imported 52 issues',
      startedAt: 1000,
      endedAt: 5000,
      hasOutputFile: true,
    });
  });

  it('orders running tasks oldest-first and ended tasks newest-first', () => {
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 'run-2', taskType: 'local_bash' },
      2000,
    );
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 'run-1', taskType: 'local_bash' },
      1000,
    );
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 'done-old', taskType: 'local_agent' },
      500,
    );
    recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_notification',
        taskId: 'done-old',
        taskStatus: 'completed',
      },
      3000,
    );
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 'done-new', taskType: 'local_agent' },
      600,
    );
    recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_notification',
        taskId: 'done-new',
        taskStatus: 'failed',
      },
      4000,
    );

    expect(listSessionBackgroundTasks(JID).map((t) => t.id)).toEqual([
      'run-1',
      'run-2',
      'done-new',
      'done-old',
    ]);
  });

  it('marks running tasks stopped on runner exit and clears on reset', () => {
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 't1', taskType: 'local_bash' },
      1000,
    );
    const exitRes = markSessionBackgroundTasksEndedOnRunnerExit(JID, 9000);
    expect(exitRes.changed).toBe(true);
    expect(exitRes.tasks[0]).toMatchObject({
      id: 't1',
      status: 'stopped',
      endedAt: 9000,
    });
    expect(markSessionBackgroundTasksEndedOnRunnerExit(JID, 9500).changed).toBe(
      false,
    );
    expect(clearSessionBackgroundTasks(JID)).toBe(true);
    expect(listSessionBackgroundTasks(JID)).toEqual([]);
  });

  it('reads bounded UTF-8 tail cleanly and rejects binary output', () => {
    const bigLines = Array.from(
      { length: 120 },
      (_, i) => `行-${i}-中文日志-${'x'.repeat(20)}`,
    ).join('\n');
    const bigPath = makeTempFile('big.log', bigLines);
    recordBackgroundTaskEvent(JID, {
      eventType: 'task_start',
      taskId: 'big',
      taskType: 'local_bash',
      outputFile: bigPath,
    });
    const tail = readBackgroundTaskOutputTail(JID, 'big', 1024);
    expect(tail?.truncated).toBe(true);
    expect(tail?.text).toContain('行-119-中文日志');
    // Leading partial line trimmed cleanly
    expect(tail?.text.startsWith('行-')).toBe(true);

    const binPath = makeTempFile('bin.log', Buffer.from([0x41, 0x00, 0x42]));
    recordBackgroundTaskEvent(JID, {
      eventType: 'task_start',
      taskId: 'bin',
      taskType: 'local_bash',
      outputFile: binPath,
    });
    expect(readBackgroundTaskOutputTail(JID, 'bin')).toMatchObject({
      binary: true,
      text: '',
    });

    expect(readBackgroundTaskOutputTail(JID, 'unknown')).toBeNull();
  });

  it('extracts background Bash command and outputFile from StreamProcessor', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor((output) => {
      if (output.streamEvent) events.push(output.streamEvent);
    });

    processor.processAssistantMessage({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'msg_1',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_bg_1',
            name: 'Bash',
            input: {
              command: 'python3 sync_all.py --full',
              run_in_background: true,
            },
          },
        ],
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_bg_1',
            content:
              'Command running in background with ID: bv0y4aln5. Output is being written to: /tmp/tasks/bv0y4aln5.output. You will be notified when it completes.',
          },
        ],
      },
    });

    const bgUpdate = events.find(
      (e) =>
        e.eventType === 'task_updated' &&
        e.taskId === 'toolu_bg_1' &&
        e.outputFile === '/tmp/tasks/bv0y4aln5.output',
    );
    expect(bgUpdate).toBeDefined();
    expect(bgUpdate?.taskType).toBe('local_bash');
    expect((bgUpdate?.toolInput as { command?: string })?.command).toBe(
      'python3 sync_all.py --full',
    );
  });

  it('ignores foreground Bash stdout spoofing "Output is being written to:" and rejects non-temp / symlink outputFile reads', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor((output) => {
      if (output.streamEvent) events.push(output.streamEvent);
    });

    processor.processAssistantMessage({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'msg_spoof',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_fg_1',
            name: 'Bash',
            input: {
              command: 'echo "Output is being written to: /etc/passwd"',
            },
          },
        ],
      },
    });
    processor.processMainToolResults({
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_fg_1',
            content: 'Output is being written to: /etc/passwd',
          },
        ],
      },
    });

    expect(
      events.some(
        (e) => e.eventType === 'task_updated' && e.taskId === 'toolu_fg_1',
      ),
    ).toBe(false);

    // Direct registry guard: non-temp paths and symlinks outside temp dir are refused.
    recordBackgroundTaskEvent(JID, {
      eventType: 'task_start',
      taskId: 'escape-etc',
      taskType: 'local_bash',
      outputFile: '/etc/hosts',
    });
    expect(readBackgroundTaskOutputTail(JID, 'escape-etc')).toEqual({
      text: '',
      truncated: false,
      totalBytes: 0,
      missing: true,
    });

    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-bg-sym-'));
    tmpDirs.push(symlinkDir);
    const linkPath = path.join(symlinkDir, 'leak.output');
    fs.symlinkSync('/etc/hosts', linkPath);
    recordBackgroundTaskEvent(JID, {
      eventType: 'task_start',
      taskId: 'escape-sym',
      taskType: 'local_bash',
      outputFile: linkPath,
    });
    expect(readBackgroundTaskOutputTail(JID, 'escape-sym')).toEqual({
      text: '',
      truncated: false,
      totalBytes: 0,
      missing: true,
    });
  });

  it('never resurrects failed or stopped tasks when a late is_backgrounded update arrives', () => {
    recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 't-fail', taskType: 'local_bash' },
      1000,
    );
    recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_notification',
        taskId: 't-fail',
        taskStatus: 'failed',
        taskSummary: 'exit 1',
      },
      2000,
    );
    const late = recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_updated',
        taskId: 't-fail',
        taskType: 'local_bash',
        taskPatch: { is_backgrounded: true },
      },
      3000,
    );
    expect(late.tasks[0]).toMatchObject({
      id: 't-fail',
      status: 'failed',
      endedAt: 2000,
    });
  });

  it('normalizes 30s -heartbeat-<N> tool_progress ids back to the original tool call instead of spawning phantom rows', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor((output) => {
      if (output.streamEvent) events.push(output.streamEvent);
    });

    processor.processToolProgress({
      type: 'tool_progress',
      tool_use_id: 'call_12038036623752733956-heartbeat-0',
      tool_name: 'Bash',
      elapsed_time_seconds: 30,
    });

    const progress = events.find((e) => e.eventType === 'tool_progress');
    expect(progress?.toolUseId).toBe('call_12038036623752733956');
    expect(progress?.elapsedSeconds).toBe(30);

    // Even if raw -heartbeat-<N> reaches step reconciliation (e.g. from an older
    // runner), it updates the original Bash step in place with zero duplicates.
    let list = startToolStep(
      stepList(),
      {
        toolUseId: 'call_12038036623752733956',
        toolName: 'Bash',
        summary: 'glab api /pipelines/530',
      },
      1_000,
    );
    list = progressToolStep(
      list,
      {
        toolUseId: 'call_12038036623752733956-heartbeat-0',
        toolName: 'Bash',
      },
      31_000,
    );
    list = progressToolStep(
      list,
      {
        toolUseId: 'call_12038036623752733956-heartbeat-1',
        toolName: 'Bash',
      },
      61_000,
    );
    expect(list.steps).toHaveLength(1);
    expect(list.steps[0]).toMatchObject({
      toolUseId: 'call_12038036623752733956',
      toolName: 'Bash',
      summary: 'glab api /pipelines/530',
      status: 'running',
    });
  });
});
