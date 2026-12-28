import { afterEach, describe, expect, it } from 'vitest';
import {
  _resetBackgroundTasksForTests,
  hasSessionBackgroundTask,
  listAllRunningBackgroundTasks,
  recordBackgroundTaskEvent,
} from '../src/background-tasks.js';
import { StreamEventProcessor } from '../container/agent-runner/src/stream-processor.js';
import {
  progressToolStep,
  startToolStep,
  stepList,
} from '../src/stream-steps.js';
import type { StreamEvent } from '../src/stream-event.types.js';

const JID = 'web:test-group#agent:sess-1';
const OTHER_JID = 'web:test-group#agent:sess-2';

afterEach(() => {
  _resetBackgroundTasksForTests();
});

describe('fork background task helpers & heartbeat normalization', () => {
  it('exposes hasSessionBackgroundTask and listAllRunningBackgroundTasks across sessions', () => {
    expect(
      recordBackgroundTaskEvent(
        JID,
        {
          eventType: 'task_start',
          taskId: 'toolu_bash_1',
          taskType: 'local_bash',
          isBackground: true,
          backgroundListed: true,
          toolInput: { command: 'npm run build' },
        },
        1000,
      ),
    ).toBe(true);

    expect(
      recordBackgroundTaskEvent(
        OTHER_JID,
        {
          eventType: 'task_start',
          taskId: 'toolu_bash_2',
          taskType: 'local_bash',
          isBackground: true,
          backgroundListed: true,
          toolInput: { command: 'npm test' },
        },
        1100,
      ),
    ).toBe(true);

    expect(hasSessionBackgroundTask(JID, 'toolu_bash_1')).toBe(true);
    expect(hasSessionBackgroundTask(JID, 'missing')).toBe(false);

    const running = listAllRunningBackgroundTasks();
    expect(running).toHaveLength(2);
    expect(running.map((entry) => entry.task.id).sort()).toEqual([
      'toolu_bash_1',
      'toolu_bash_2',
    ]);
    // Public projection never exposes host-only metadata.
    expect('outputFile' in running[0].task).toBe(false);
    expect('sdkTaskId' in running[0].task).toBe(false);

    // Completing one task removes it from the running fleet list.
    expect(
      recordBackgroundTaskEvent(
        JID,
        {
          eventType: 'task_notification',
          taskId: 'toolu_bash_1',
          taskStatus: 'completed',
          isBackground: true,
          backgroundListed: true,
        },
        2000,
      ),
    ).toBe(true);

    expect(listAllRunningBackgroundTasks().map((e) => e.task.id)).toEqual([
      'toolu_bash_2',
    ]);
  });

  it('normalizes 30s -heartbeat-<N> tool_progress ids back to the original tool call instead of spawning phantom rows', () => {
    const emitted: StreamEvent[] = [];
    const processor = new StreamEventProcessor(
      (output) => {
        if (output.streamEvent) emitted.push(output.streamEvent);
      },
      () => {},
    );
    processor.processToolProgress({
      tool_name: 'Bash',
      tool_use_id: 'call_12038036623752733956-heartbeat-0',
      parent_tool_use_id: null,
      elapsed_time_seconds: 30,
    });
    const progress = emitted.find((e) => e.eventType === 'tool_progress');
    expect(progress?.toolUseId).toBe('call_12038036623752733956');
    expect(progress?.elapsedSeconds).toBe(30);

    // Even if raw -heartbeat-<N> reaches step reconciliation (e.g. from an older
    // Runner), it merges into the original tool step instead of creating a new row.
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
