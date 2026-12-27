import { compareByLastActivity, type GroupEntry } from '../utils/group-utils';

/** Default number of visible unarchived workspaces per multi-workspace agent before folding. */
export const AGENT_GROUP_TOP_N = 5;

/** Maximum number of workspaces surfaced in the top attention section. */
export const ATTENTION_MAX_ITEMS = 5;

export type WorkspaceFilterMode = 'all' | 'active';

export interface WorkspaceFilterState {
  query: string;
  mode: WorkspaceFilterMode;
}

export const DEFAULT_WORKSPACE_FILTER: WorkspaceFilterState = {
  query: '',
  mode: 'all',
};

export function isWorkspaceFilterActive(
  filter?: WorkspaceFilterState | null,
): boolean {
  if (!filter) return false;
  return filter.query.trim().length > 0 || filter.mode === 'active';
}

/**
 * Progressive disclosure for the sidebar filter bar: stay completely hidden
 * (zero noise) when the workspace count is small and nothing needs attention,
 * unless the user explicitly toggles it open or an active filter is set.
 */
export function shouldShowSidebarFilterBar(input: {
  totalWorkspaces: number;
  hasAttention: boolean;
  filter: WorkspaceFilterState;
  manualOpen?: boolean;
}): boolean {
  return (
    input.totalWorkspaces > AGENT_GROUP_TOP_N ||
    input.hasAttention ||
    input.manualOpen === true ||
    isWorkspaceFilterActive(input.filter)
  );
}

export function matchesWorkspaceFilter(
  group: GroupEntry,
  options: {
    displayName: string;
    agentName?: string;
    filter?: WorkspaceFilterState | null;
    isRunning: boolean;
    unread: number;
  },
): boolean {
  const filter = options.filter;
  if (!filter) return true;
  if (filter.mode === 'active' && !options.isRunning && options.unread <= 0) {
    return false;
  }
  const needle = filter.query.trim().toLocaleLowerCase();
  if (!needle) return true;
  const haystacks = [
    options.displayName,
    group.name,
    group.folder,
    options.agentName ?? '',
  ];
  return haystacks.some((value) => value.toLocaleLowerCase().includes(needle));
}

export interface AgentGroupSliceResult {
  visible: GroupEntry[];
  /** Number of currently folded workspaces (> 0 only when collapsed). */
  hiddenCount: number;
  /** Number of workspaces that can be folded away when collapsed (> 0 enables the toggle). */
  collapsibleCount: number;
}

/**
 * Partition an agent section's unarchived workspaces into the Top-N visible
 * subset and the folded remainder.
 *
 * Priority items (current workspace, pinned, running, or unread) are always
 * kept visible; remaining slots up to `topN` are filled by most recent activity
 * (`lastMessageTime || added_at`). Preserves incoming list order so clicking
 * visible rows never jumps them around.
 */
export function sliceAgentGroupWorkspaces(
  workspaces: GroupEntry[],
  options: {
    currentGroupJid: string | null;
    isRunning: (jid: string) => boolean;
    getUnread: (jid: string) => number;
    showAll: boolean;
    isFiltering: boolean;
    topN?: number;
  },
): AgentGroupSliceResult {
  const topN = options.topN ?? AGENT_GROUP_TOP_N;
  if (options.isFiltering || workspaces.length <= topN) {
    return { visible: workspaces, hiddenCount: 0, collapsibleCount: 0 };
  }

  const visibleIds = new Set<string>();
  const rest: GroupEntry[] = [];

  for (const workspace of workspaces) {
    const isPriority =
      workspace.jid === options.currentGroupJid ||
      Boolean(workspace.pinned_at) ||
      options.isRunning(workspace.jid) ||
      options.getUnread(workspace.jid) > 0;
    if (isPriority) {
      visibleIds.add(workspace.jid);
    } else {
      rest.push(workspace);
    }
  }

  const backfillNeeded = Math.max(0, topN - visibleIds.size);
  if (backfillNeeded > 0 && rest.length > 0) {
    const byRecency = [...rest].sort(compareByLastActivity);
    for (const workspace of byRecency.slice(0, backfillNeeded)) {
      visibleIds.add(workspace.jid);
    }
  }

  const collapsedVisible = workspaces.filter((workspace) =>
    visibleIds.has(workspace.jid),
  );
  const collapsibleCount = workspaces.length - collapsedVisible.length;
  if (collapsibleCount <= 0) {
    return { visible: workspaces, hiddenCount: 0, collapsibleCount: 0 };
  }

  if (options.showAll) {
    return {
      visible: workspaces,
      hiddenCount: 0,
      collapsibleCount,
    };
  }

  return {
    visible: collapsedVisible,
    hiddenCount: collapsibleCount,
    collapsibleCount,
  };
}

export interface AttentionWorkspaceCandidate {
  group: GroupEntry;
  displayName: string;
  agentName?: string;
  isHome: boolean;
  isRunning: boolean;
  unread: number;
  isArchived: boolean;
}

export interface AttentionWorkspaceResult {
  items: AttentionWorkspaceCandidate[];
  totalCount: number;
}

/**
 * Collect workspaces that need attention (unread replies or actively running),
 * prioritizing unread strictly ahead of running-only, then newest activity.
 */
export function collectAttentionWorkspaces(
  candidates: AttentionWorkspaceCandidate[],
  options?: { maxItems?: number },
): AttentionWorkspaceResult {
  const maxItems = options?.maxItems ?? ATTENTION_MAX_ITEMS;
  const active = candidates.filter((item) => item.isRunning || item.unread > 0);
  if (active.length === 0) {
    return { items: [], totalCount: 0 };
  }
  const sorted = [...active].sort((a, b) => {
    const unreadDiff = Number(b.unread > 0) - Number(a.unread > 0);
    if (unreadDiff !== 0) return unreadDiff;
    return compareByLastActivity(a.group, b.group);
  });
  return {
    items: sorted.slice(0, maxItems),
    totalCount: sorted.length,
  };
}

export type WorkspaceAutoIconKind = 'multi' | 'code' | 'topic' | 'folder';

/**
 * Automatic workspace icon classification when no custom emoji is set,
 * distinguishing multi-task delegation workspaces, local code repositories,
 * and topic-channel workspaces from plain folders.
 */
export function resolveWorkspaceIconKind(
  group: Pick<
    GroupEntry,
    'work_mode' | 'custom_cwd' | 'conversation_nav_mode' | 'conversation_source'
  >,
): WorkspaceAutoIconKind {
  if (group.work_mode === 'multi') return 'multi';
  if (group.custom_cwd?.trim()) return 'code';
  if (
    group.conversation_nav_mode === 'vertical_threads' ||
    group.conversation_source === 'native_thread' ||
    group.conversation_source === 'feishu_thread'
  ) {
    return 'topic';
  }
  return 'folder';
}
