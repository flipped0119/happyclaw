import crypto from 'node:crypto';
import type { RuntimeFleetActivitySource } from './apns-fleet-aggregator.js';
import { getAgent, getRegisteredGroup } from './db.js';
import { listAllRunningBackgroundTasks } from './background-tasks.js';
import { listPeerDrainingSessionIds } from './rollout.js';
import { stripVirtualJidSuffix } from './utils.js';

export interface FleetQueueLike {
  getStatus(): {
    groups: Array<{
      jid: string;
      queryInFlight?: boolean;
      queryStartedAt?: number | null;
    }>;
  };
}

export function createRuntimeFleetActivitySource(deps: {
  queue: FleetQueueLike;
  extractWorkflowPhaseFromSnapshot: (snapshotJid: string) => {
    workflowPhase?: string;
    progress?: { done: number; total: number };
  };
}): RuntimeFleetActivitySource {
  return {
    listRunningSessionsForUser: (userId: string) => {
      const status = deps.queue.getStatus();
      const seenSessionIds = new Set<string>();
      const out: ReturnType<
        RuntimeFleetActivitySource['listRunningSessionsForUser']
      > = [];
      for (const g of status.groups) {
        if (!g.queryInFlight) continue;
        const baseJid = stripVirtualJidSuffix(g.jid);
        const group = getRegisteredGroup(baseJid);
        if (!group || group.created_by !== userId) continue;
        const marker = '#agent:';
        const idx = g.jid.indexOf(marker);
        if (idx === -1) continue;
        const sessionId = g.jid.slice(idx + marker.length);
        const agent = getAgent(sessionId);
        // Work items are already aggregated via deriveWorkStage.
        if (agent?.source_kind === 'work_item') continue;
        seenSessionIds.add(sessionId);
        const startedMs =
          typeof g.queryStartedAt === 'number' ? g.queryStartedAt : NaN;
        const wfInfo = deps.extractWorkflowPhaseFromSnapshot(g.jid);
        out.push({
          id: `sess:${crypto.createHash('sha256').update(`${baseJid}\0${sessionId}`).digest('hex').slice(0, 16)}`,
          workspaceJid: baseJid,
          workspaceName: group.name || group.folder,
          sessionId,
          title: agent?.name || '正在执行任务',
          ...(wfInfo.workflowPhase
            ? { workflowPhase: wfInfo.workflowPhase }
            : {}),
          ...(wfInfo.progress ? { progress: wfInfo.progress } : {}),
          sinceSec: Number.isFinite(startedMs)
            ? Math.floor(startedMs / 1000)
            : undefined,
          isBackground: false,
        });
      }
      // Include running detached background tasks (even after the launching
      // query settled) using a bounded stable ID hash so multiple tasks in one
      // UUID session NEVER collide after sanitizeItem's 64-grapheme ID cap!
      for (const { runtimeJid, task } of listAllRunningBackgroundTasks()) {
        const baseJid = stripVirtualJidSuffix(runtimeJid);
        const group = getRegisteredGroup(baseJid);
        if (!group || group.created_by !== userId) continue;
        const marker = '#agent:';
        const idx = runtimeJid.indexOf(marker);
        if (idx === -1) continue;
        const sessionId = runtimeJid.slice(idx + marker.length);
        const stableIdHash = crypto
          .createHash('sha256')
          .update(`${runtimeJid}\0${task.id}`)
          .digest('hex')
          .slice(0, 16);
        out.push({
          id: `bg:${stableIdHash}`,
          workspaceJid: baseJid,
          workspaceName: group.name || group.folder,
          sessionId,
          title: task.title || '后台任务运行中',
          sinceSec: Number.isFinite(task.startedAt)
            ? Math.floor(task.startedAt / 1000)
            : undefined,
          isBackground: true,
        });
      }
      // During rollout handover, include peer-draining sessions ONLY when the
      // session is actively running (status === 'running', not idle warm runners).
      for (const peerSessionId of listPeerDrainingSessionIds()) {
        if (seenSessionIds.has(peerSessionId)) continue;
        const agent = getAgent(peerSessionId);
        if (
          !agent ||
          agent.source_kind === 'work_item' ||
          agent.status !== 'running'
        ) {
          continue;
        }
        const baseJid = stripVirtualJidSuffix(agent.chat_jid);
        const group = getRegisteredGroup(baseJid);
        if (!group || group.created_by !== userId) continue;
        seenSessionIds.add(peerSessionId);
        out.push({
          id: `sess:${baseJid}:${peerSessionId}`,
          workspaceJid: baseJid,
          workspaceName: group.name || group.folder,
          sessionId: peerSessionId,
          title: agent.name || '正在执行任务',
          isBackground: false,
        });
      }
      return out;
    },
  };
}
