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
  readBackgroundTaskSubagentOutput,
  recordBackgroundTaskEvent,
  requestBackgroundTaskLiveOutput,
} from '../src/background-tasks.js';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import { startTaskOutputIpcWatcher } from '../container/agent-runner/src/task-output-ipc.js';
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
  it.each(['mcp_task', 'mcp_tool'])(
    'replaces the default %s title with a later description',
    (taskType) => {
      const task = { taskId: 'background-1', taskType, isBackground: true };
      const start = recordBackgroundTaskEvent(JID, {
        ...task,
        eventType: 'task_start',
      });
      expect(start.tasks[0].title).toBe('后台 MCP 任务');
      const progress = recordBackgroundTaskEvent(JID, {
        ...task,
        eventType: 'task_progress',
        taskDescription: '整理资料',
      });
      expect(progress.tasks[0].title).toBe('整理资料');
    },
  );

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
      liveSource: 'file',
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

  it('ignores foreground local_bash / local_agent task_started and bare content_block_start task_start', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor(
      (output) => {
        if (output.streamEvent) events.push(output.streamEvent);
      },
      () => {},
    );

    // Foreground Bash promoted to SDK task after threshold (is_backgrounded: false)
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'fg_bash_1',
      tool_use_id: 'toolu_fg_bash_1',
      task_type: 'local_bash',
      description: 'Rebuild compose on NAS',
      is_backgrounded: false,
    });
    const fgStart = events.find(
      (e) => e.eventType === 'task_start' && e.taskId === 'toolu_fg_bash_1',
    );
    expect(fgStart?.isBackground).toBe(false);
    expect(fgStart?.sdkTaskId).toBe('fg_bash_1');

    // Recording a foreground task_start must NOT add it to the background task list
    const rFg = recordBackgroundTaskEvent(JID, fgStart!, 1000);
    expect(rFg.changed).toBe(false);
    expect(listSessionBackgroundTasks(JID)).toEqual([]);

    // Bare content_block_start task_start (no taskType, no isBackground) is also ignored
    const rBare = recordBackgroundTaskEvent(
      JID,
      { eventType: 'task_start', taskId: 'toolu_agent_fg' },
      1100,
    );
    expect(rBare.changed).toBe(false);
    expect(listSessionBackgroundTasks(JID)).toEqual([]);

    // Once that foreground Bash actually moves to background via task_updated, it enters the list
    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_updated',
      task_id: 'fg_bash_1',
      patch: { is_backgrounded: true },
    });
    const bgMoved = events.find(
      (e) =>
        e.eventType === 'task_updated' &&
        e.taskId === 'toolu_fg_bash_1' &&
        e.isBackground === true,
    );
    expect(bgMoved?.sdkTaskId).toBe('fg_bash_1');
    const rMoved = recordBackgroundTaskEvent(JID, bgMoved!, 2000);
    expect(rMoved.changed).toBe(true);
    expect(rMoved.tasks[0]).toMatchObject({
      id: 'toolu_fg_bash_1',
      taskType: 'local_bash',
      status: 'running',
      hasLiveOutput: true,
    });
  });

  it('extracts timeout-moved Bash, manually-backgrounded Bash, and Monitor launch banners', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor(
      (output) => {
        if (output.streamEvent) events.push(output.streamEvent);
      },
      () => {},
    );

    processor.processAssistantMessage({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: 'msg_multi',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_timeout',
            name: 'Bash',
            input: { command: 'docker compose up --build' },
          },
          {
            type: 'tool_use',
            id: 'toolu_manual',
            name: 'Bash',
            input: { command: 'npm run dev' },
          },
          {
            type: 'tool_use',
            id: 'toolu_mon',
            name: 'Monitor',
            input: { command: 'tail -f app.log' },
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
            tool_use_id: 'toolu_timeout',
            content:
              'some stdout line\nCommand did not complete within its 120s timeout and was moved to the background (ID: btimeout1). Output is being written to: /tmp/tasks/btimeout1.output',
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_manual',
            content:
              'Command was manually backgrounded by user with ID: bmanual2. Output is being written to: /tmp/tasks/bmanual2.output',
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_mon',
            content: 'Monitor started (task mon99, expires in 30m)',
          },
        ],
      },
    });

    const timeoutEv = events.find(
      (e) => e.eventType === 'task_updated' && e.taskId === 'toolu_timeout',
    );
    expect(timeoutEv).toMatchObject({
      sdkTaskId: 'btimeout1',
      taskType: 'local_bash',
      outputFile: '/tmp/tasks/btimeout1.output',
      isBackground: true,
    });
    const manualEv = events.find(
      (e) => e.eventType === 'task_updated' && e.taskId === 'toolu_manual',
    );
    expect(manualEv).toMatchObject({
      sdkTaskId: 'bmanual2',
      taskType: 'local_bash',
      outputFile: '/tmp/tasks/bmanual2.output',
      isBackground: true,
    });
    const monEv = events.find(
      (e) => e.eventType === 'task_updated' && e.taskId === 'toolu_mon',
    );
    expect(monEv).toMatchObject({
      sdkTaskId: 'mon99',
      taskType: 'monitor',
      isBackground: true,
    });
    expect((monEv?.toolInput as { command?: string })?.command).toBe(
      'tail -f app.log',
    );
  });

  it('correlates resumed subagent messages via agent_id and retains bounded subagent traces silently', () => {
    const events: StreamEvent[] = [];
    const processor = new StreamEventProcessor(
      (output) => {
        if (output.streamEvent) events.push(output.streamEvent);
      },
      () => {},
    );

    processor.processSystemMessage({
      type: 'system',
      subtype: 'task_started',
      task_id: 'agent_sdk_1',
      tool_use_id: 'toolu_agent_1',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      description: 'Inspect routing pipeline',
      is_backgrounded: true,
    });
    // Resumed subagent message carries a different parent_tool_use_id, but same agent_id
    processor.processSubAgentMessage({
      type: 'assistant',
      parent_tool_use_id: 'toolu_resume_call_2',
      agent_id: 'agent_sdk_1',
      message: {
        id: 'm_sub_1',
        content: [
          { type: 'thinking', thinking: 'Checking routes...' },
          {
            type: 'tool_use',
            id: 'sub_t1',
            name: 'Read',
            input: { file_path: 'src/web.ts' },
          },
          { type: 'text', text: 'Found route handler in src/web.ts.' },
        ],
      },
    });

    for (const ev of events) {
      const res = recordBackgroundTaskEvent(JID, ev, 2000);
      if (
        ev.eventType === 'text_delta' ||
        ev.eventType === 'thinking_delta' ||
        ev.eventType === 'tool_use_start'
      ) {
        // Subagent delta updates never fan out extra background_tasks_updated broadcasts
        expect(res.changed).toBe(false);
      }
    }

    // Complete the subagent with final taskResult
    recordBackgroundTaskEvent(
      JID,
      {
        eventType: 'task_notification',
        taskId: 'toolu_agent_1',
        sdkTaskId: 'agent_sdk_1',
        taskStatus: 'completed',
        taskSummary: 'Explored routing pipeline',
        taskResult: 'Full report: src/web.ts handles background task events.',
        isBackground: true,
      },
      5000,
    );

    const tasks = listSessionBackgroundTasks(JID);
    expect(tasks[0]).toMatchObject({
      id: 'toolu_agent_1',
      taskType: 'local_agent',
      subagentType: 'Explore',
      status: 'completed',
      hasSubagentTrace: true,
    });

    const subOutput = readBackgroundTaskSubagentOutput(JID, 'toolu_agent_1');
    expect(subOutput?.subagentTrace?.thinkingTail).toContain(
      'Checking routes...',
    );
    expect(subOutput?.subagentTrace?.textTail).toContain(
      'Found route handler in src/web.ts.',
    );
    expect(subOutput?.subagentTrace?.recentTools[0]?.text).toContain('Read');
    expect(subOutput?.subagentTrace?.activeTools).toEqual([]);
    expect(subOutput?.subagentTrace?.finalResult).toContain('Full report:');
  });

  it('serves live shell output via Runner task-output IPC backed by SDK getTaskOutput', async () => {
    const ipcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-task-out-ipc-'));
    tmpDirs.push(ipcDir);

    const calls: string[] = [];
    const watcher = startTaskOutputIpcWatcher(
      ipcDir,
      {
        getTaskOutput: async (taskId: string) => {
          calls.push(taskId);
          if (taskId === 'bin_task') {
            return { output: 'A\0B', total_bytes: 3, truncated: false };
          }
          return {
            output: 'step 1 done\nstep 2 running...\n',
            total_bytes: 16_384,
            truncated: true,
          };
        },
      },
      () => {},
    );

    try {
      const live = await requestBackgroundTaskLiveOutput(
        ipcDir,
        'b85polnoj',
        2000,
      );
      expect(calls).toContain('b85polnoj');
      expect(live).toEqual({
        text: 'step 1 done\nstep 2 running...\n',
        truncated: true,
        totalBytes: 16_384,
        liveSource: 'sdk_control',
      });

      const bin = await requestBackgroundTaskLiveOutput(
        ipcDir,
        'bin_task',
        2000,
      );
      expect(bin).toEqual({
        text: '',
        truncated: false,
        totalBytes: 3,
        binary: true,
        liveSource: 'sdk_control',
      });

      // Invalid taskId rejected without touching IPC
      const bad = await requestBackgroundTaskLiveOutput(
        ipcDir,
        '../etc/passwd',
        500,
      );
      expect(bad).toBeNull();
    } finally {
      watcher.close();
    }
  });
});
