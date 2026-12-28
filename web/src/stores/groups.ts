import { create } from 'zustand';
import { api } from '../api/client';
import { extractErrorMessage } from '../utils/error';
import type { GroupInfo } from '../types';
import { normalizeGroupInteractionMode } from '../lib/interaction-mode';
import { isSessionOf, sessionJidOf } from '../lib/session-jid';
import { captureUserScope, registerUserScopedReset } from './user-scope';

export type { GroupInfo };

interface GroupsState {
  groups: Record<string, GroupInfo>;
  adminHostOnlyMode: boolean;
  loading: boolean;
  error: string | null;
  /** Runners with an active logical query, by session runtime JID (idle ones are dropped). */
  runnerStates: Record<string, 'idle' | 'running'>;
  /** True once the server's authoritative active_run_snapshot has been applied. */
  runnerStatesSynced: boolean;
  loadGroups: () => Promise<void>;
  setRunnerState: (chatJid: string, state: 'idle' | 'running') => void;
  replaceRunnerStates: (runningJids: Iterable<string>) => void;
}

/** Whether any session of a workspace has an active logical query running. */
export function isWorkspaceRunning(
  runnerStates: GroupsState['runnerStates'],
  workspaceJid: string,
): boolean {
  return Object.entries(runnerStates).some(
    ([jid, state]) => state === 'running' && isSessionOf(jid, workspaceJid),
  );
}

/**
 * Whether a specific session row is actively running a query. Once the live
 * active_run_snapshot has synced, prefer logical-run state over SQLite
 * `agents.status` (which stays `'running'` for up to IDLE_TIMEOUT while the
 * warm Runner process sits idle between turns).
 */
export function isSessionRunning(
  runnerStates: GroupsState['runnerStates'],
  runnerStatesSynced: boolean,
  workspaceJid: string,
  sessionId: string,
  agentStatus?: string,
): boolean {
  const runtimeJid = sessionJidOf(workspaceJid, sessionId);
  if (runnerStates[runtimeJid] === 'running') return true;
  if (runnerStatesSynced) return false;
  return agentStatus === 'running';
}

export const useGroupsStore = create<GroupsState>((set) => ({
  groups: {},
  adminHostOnlyMode: false,
  loading: false,
  error: null,
  runnerStates: {},
  runnerStatesSynced: false,

  loadGroups: async () => {
    const current = captureUserScope();
    set({ loading: true });
    try {
      const data = await api.get<{
        groups: Record<string, GroupInfo>;
        admin_host_only_mode?: boolean;
      }>('/api/groups');
      if (!current()) return;
      const groups = Object.fromEntries(
        Object.entries(data.groups).map(([jid, group]) => [
          jid,
          normalizeGroupInteractionMode(group),
        ]),
      );
      set({
        groups,
        adminHostOnlyMode: data.admin_host_only_mode === true,
        loading: false,
        error: null,
      });
    } catch (err) {
      if (!current()) return;
      set({
        loading: false,
        error: extractErrorMessage(err),
      });
    }
  },

  setRunnerState: (chatJid: string, state: 'idle' | 'running') => {
    set((s) => {
      // Every session's runner reports here: an unchanged one changes nothing.
      if ((s.runnerStates[chatJid] ?? 'idle') === state) return s;
      if (state === 'idle') {
        const { [chatJid]: _, ...rest } = s.runnerStates;
        return { runnerStates: rest };
      }
      return { runnerStates: { ...s.runnerStates, [chatJid]: state } };
    });
  },

  replaceRunnerStates: (runningJids: Iterable<string>) => {
    set((s) => {
      const next: Record<string, 'idle' | 'running'> = {};
      for (const jid of runningJids) {
        if (jid) next[jid] = 'running';
      }
      const prevKeys = Object.keys(s.runnerStates);
      const nextKeys = Object.keys(next);
      const same =
        s.runnerStatesSynced &&
        prevKeys.length === nextKeys.length &&
        nextKeys.every((k) => s.runnerStates[k] === 'running');
      if (same) return s;
      return { runnerStates: next, runnerStatesSynced: true };
    });
  },
}));

registerUserScopedReset(() => {
  useGroupsStore.setState(useGroupsStore.getInitialState(), true);
});
