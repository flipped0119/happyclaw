import { describe, expect, test, vi } from 'vitest';

vi.mock('../api/client', () => ({ api: { get: vi.fn() } }));

const { isSessionRunning, isWorkspaceRunning, useGroupsStore } =
  await import('./groups');

describe('a workspace at work', () => {
  test('is one with any of its sessions running', () => {
    const states = {
      'web:alpha#agent:s1': 'running' as const,
      'web:alphabet#agent:s2': 'running' as const,
    };
    expect(isWorkspaceRunning(states, 'web:alpha')).toBe(true);
    expect(isWorkspaceRunning(states, 'web:beta')).toBe(false);
    // A workspace JID is no session's: its own state counts for nothing.
    expect(isWorkspaceRunning({ 'web:beta': 'running' }, 'web:beta')).toBe(
      false,
    );
  });

  test('a runner reporting what it already said changes nothing', () => {
    const { setRunnerState } = useGroupsStore.getState();
    setRunnerState('web:alpha#agent:s1', 'running');
    const before = useGroupsStore.getState().runnerStates;
    setRunnerState('web:alpha#agent:s1', 'running');
    expect(useGroupsStore.getState().runnerStates).toBe(before);
    setRunnerState('web:alpha#agent:s1', 'idle');
    expect(useGroupsStore.getState().runnerStates).toEqual({});
    setRunnerState('web:alpha#agent:s1', 'idle');
    expect(useGroupsStore.getState().runnerStates).toEqual({});
  });

  test('replaceRunnerStates authoritatively prunes stale spinners and marks synced', () => {
    useGroupsStore.setState({ runnerStates: {}, runnerStatesSynced: false });
    const { setRunnerState, replaceRunnerStates } = useGroupsStore.getState();
    setRunnerState('web:alpha#agent:s1', 'running');
    setRunnerState('web:beta#agent:s2', 'running');

    // Reconnect snapshot says only beta#agent:s2 is still running: alpha must clear.
    replaceRunnerStates(['web:beta#agent:s2']);
    expect(useGroupsStore.getState().runnerStatesSynced).toBe(true);
    expect(useGroupsStore.getState().runnerStates).toEqual({
      'web:beta#agent:s2': 'running',
    });
    expect(
      isWorkspaceRunning(useGroupsStore.getState().runnerStates, 'web:alpha'),
    ).toBe(false);
    expect(
      isWorkspaceRunning(useGroupsStore.getState().runnerStates, 'web:beta'),
    ).toBe(true);

    // Repeating the same snapshot keeps referential identity.
    const stable = useGroupsStore.getState().runnerStates;
    replaceRunnerStates(['web:beta#agent:s2']);
    expect(useGroupsStore.getState().runnerStates).toBe(stable);
  });

  test('isSessionRunning trusts synced logical-run state over stale warm-runner SQLite status', () => {
    // Before WS snapshot sync: falls back to agentStatus.
    expect(isSessionRunning({}, false, 'web:alpha', 's1', 'running')).toBe(
      true,
    );
    // After WS snapshot sync: a warm-idle runner whose SQLite status is still
    // 'running' does NOT show a zombie spinner when no query is in flight.
    expect(isSessionRunning({}, true, 'web:alpha', 's1', 'running')).toBe(
      false,
    );
    expect(
      isSessionRunning(
        { 'web:alpha#agent:s1': 'running' },
        true,
        'web:alpha',
        's1',
        'idle',
      ),
    ).toBe(true);
  });
});
