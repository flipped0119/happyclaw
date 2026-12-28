import { create } from 'zustand';
import { api } from '../api/client';
import { captureUserScope, registerUserScopedReset } from './user-scope';

export type SessionBackgroundTaskStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface BackgroundTaskSubagentTool {
  toolUseId: string;
  toolName: string;
  skillName?: string;
  toolInputSummary?: string;
  elapsedSeconds?: number;
}

export interface BackgroundTaskSubagentTrace {
  activeTools: BackgroundTaskSubagentTool[];
  recentTools: Array<{ id: string; text: string; kind: 'tool' | 'skill' }>;
  thinkingTail: string;
  textTail: string;
  finalResult?: string;
}

export interface SessionBackgroundTask {
  id: string;
  taskType: string;
  subagentType?: string;
  title: string;
  command?: string;
  status: SessionBackgroundTaskStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  summary?: string;
  hasOutputFile: boolean;
  hasLiveOutput?: boolean;
  hasSubagentTrace?: boolean;
  lastToolName?: string;
  usage?: {
    totalTokens: number;
    toolUses: number;
    durationMs: number;
  };
}

export interface BackgroundTaskOutputTail {
  text: string;
  truncated: boolean;
  totalBytes: number;
  missing?: boolean;
  binary?: boolean;
  waiting?: boolean;
  liveSource?: 'file' | 'sdk_control';
  subagentTrace?: BackgroundTaskSubagentTrace;
}

export const EMPTY_BACKGROUND_TASKS: SessionBackgroundTask[] = [];

interface BackgroundTasksState {
  tasksBySession: Record<string, SessionBackgroundTask[]>;
  versionBySession: Record<string, number>;
  setTasks: (agentId: string, tasks: SessionBackgroundTask[]) => void;
  loadTasks: (groupJid: string, agentId: string) => Promise<void>;
  clearSession: (agentId: string) => void;
}

export const useBackgroundTasksStore = create<BackgroundTasksState>(
  (set, get) => ({
    tasksBySession: {},
    versionBySession: {},

    setTasks: (agentId, tasks) =>
      set((state) => ({
        tasksBySession: {
          ...state.tasksBySession,
          [agentId]: tasks,
        },
        versionBySession: {
          ...state.versionBySession,
          [agentId]: (state.versionBySession[agentId] ?? 0) + 1,
        },
      })),

    loadTasks: async (groupJid, agentId) => {
      const current = captureUserScope();
      const startVersion = get().versionBySession[agentId] ?? 0;
      try {
        const data = await api.get<{ tasks?: SessionBackgroundTask[] }>(
          `/api/groups/${encodeURIComponent(groupJid)}/agents/${encodeURIComponent(agentId)}/background-tasks`,
        );
        if (!current() || !Array.isArray(data?.tasks)) return;
        // Skip writing stale HTTP snapshots if a fresher WS update or clear
        // arrived while the GET was in flight.
        if ((get().versionBySession[agentId] ?? 0) !== startVersion) return;
        set((state) => {
          if ((state.versionBySession[agentId] ?? 0) !== startVersion) {
            return state;
          }
          return {
            tasksBySession: {
              ...state.tasksBySession,
              [agentId]: data.tasks!,
            },
            versionBySession: {
              ...state.versionBySession,
              [agentId]: startVersion + 1,
            },
          };
        });
      } catch {
        // Guest / transient network errors stay silent; WS pushes reconcile on connect.
      }
    },

    clearSession: (agentId) =>
      set((state) => {
        if (!(agentId in state.tasksBySession)) return state;
        const next = { ...state.tasksBySession };
        delete next[agentId];
        return {
          tasksBySession: next,
          versionBySession: {
            ...state.versionBySession,
            [agentId]: (state.versionBySession[agentId] ?? 0) + 1,
          },
        };
      }),
  }),
);

registerUserScopedReset(() => {
  useBackgroundTasksStore.setState(
    useBackgroundTasksStore.getInitialState(),
    true,
  );
});

export async function fetchBackgroundTaskOutputTail(
  groupJid: string,
  agentId: string,
  taskId: string,
): Promise<BackgroundTaskOutputTail> {
  return api.get<BackgroundTaskOutputTail>(
    `/api/groups/${encodeURIComponent(groupJid)}/agents/${encodeURIComponent(agentId)}/background-tasks/${encodeURIComponent(taskId)}/output`,
  );
}
