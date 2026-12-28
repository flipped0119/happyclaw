import {
  Fragment,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  HoldWorkspaceRows,
  WORKSPACE_FOLD_LIMIT,
  isWorkspaceSearchActive,
  matchesWorkspaceSearch,
  toggleAgentGroupExpandedAll,
  useHoldWorkspaceRows,
  useWorkspaceFilter,
  useWorkspaceFolds,
} from '../../../lib/sidebar-workspace-fold';
import { IconButton } from '../../common/IconButton';
import { SearchInput } from '../../common/SearchInput';
import { AnimatePresence, m } from 'motion/react';
import {
  Archive,
  ArchiveRestore,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderPlus,
  GitBranch,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Smile,
  Trash2,
  X,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PixelLoader } from '@/components/ui/bui/PixelLoader';
import { ShimmerText } from '@/components/ui/bui/ShimmerText';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { EmojiAvatar } from '../../common/EmojiAvatar';
import { useAuthStore, type AppearanceConfig } from '../../../stores/auth';
import { useChatStore } from '../../../stores/chat';
import { isWorkspaceRunning, useGroupsStore } from '../../../stores/groups';
import type { GroupEntry } from '../../../utils/group-utils';
import {
  type AgentWorkspaceSection,
  getAgentNavigationTargets,
  getPrimaryAgentWorkspaceRows,
  isAgentSectionCollapsible,
} from '../../../utils/agent-product';
import {
  type AgentDisplayIdentity,
  resolveAgentDisplayIdentity,
} from '../../../utils/agent-identity';
import {
  collectAttentionWorkspaces,
  isWorkspaceFilterActive,
  matchesWorkspaceFilter,
  type AttentionWorkspaceCandidate,
  type WorkspaceFilterState,
} from '../../../lib/sidebar-workspace-logic';
import { useSidebarWorkspacePrefs } from '../../../lib/sidebar-workspace-prefs';
import { useStableCallback } from '../../../hooks/useStableCallback';
import { sidebarRowClass } from './SidebarItem';
import {
  WorkspaceGlyph,
  WorkspaceIconPopover,
  glyphColumnClass,
  useUpdateWorkspaceIcon,
  useWorkspaceEffectiveIcon,
} from './WorkspaceIconPicker';
import { NewSessionDialog } from '../../chat/NewSessionDialog';
import type { NewSessionOptions } from '../../../hooks/useSessionActions';
import { useOpenedOnce } from '../../../lib/preloaded-component';
import { ActionSheet } from '../../common/ActionSheet';
import type { MenuAction } from '../../common/ResponsiveMenu';
import { useIsPhone } from '../phone';

const COLLAPSED_AGENTS_KEY = 'happyclaw:collapsed-agent-sections';

function readCollapsedAgents(): Set<string> {
  try {
    const value = JSON.parse(
      localStorage.getItem(COLLAPSED_AGENTS_KEY) || '[]',
    );
    return new Set(
      Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [],
    );
  } catch {
    return new Set();
  }
}

function persistAgentState(agentId: string, collapsed: boolean) {
  try {
    const ids = readCollapsedAgents();
    if (collapsed) ids.add(agentId);
    else ids.delete(agentId);
    localStorage.setItem(COLLAPSED_AGENTS_KEY, JSON.stringify([...ids]));
  } catch {
    // Private browsing or hardened policies may disable persistent storage.
  }
}

/**
 * The avatar shown for an agent. The primary agent falls back to the main
 * assistant avatar exactly like chat messages do; a custom agent without its
 * own avatar shows its initial so agents stay distinguishable in the tree.
 */
export function sectionIdentity(
  section: AgentWorkspaceSection,
  appearance: AppearanceConfig | null,
  primary: boolean,
): AgentDisplayIdentity {
  const lead =
    section.items.find(
      (item) =>
        item.agent_profile_avatar_url ||
        item.agent_profile_avatar_emoji ||
        item.agent_profile_avatar_color,
    ) ?? section.items[0];
  const identity = resolveAgentDisplayIdentity({
    agentName: section.name,
    avatarUrl: lead?.agent_profile_avatar_url,
    avatarEmoji: lead?.agent_profile_avatar_emoji,
    avatarColor: lead?.agent_profile_avatar_color,
    appearance: primary ? appearance : null,
  });
  const ownAvatar = !!(
    lead?.agent_profile_avatar_url || lead?.agent_profile_avatar_emoji
  );
  return primary || ownAvatar ? identity : { ...identity, imageUrl: undefined };
}

/** Workspaces without an agent profile are grouped under a synthetic id. */
export function profileIdOf(
  section: AgentWorkspaceSection,
): string | undefined {
  return section.id === '__default__' ? undefined : section.id;
}

export type WorkspaceTreeVariant = 'sidebar' | 'mobile';

export interface WorkspaceActions {
  onSelect: (group: GroupEntry) => void;
  onRename?: (jid: string, name: string) => void;
  onClearHistory: (jid: string, name: string) => void;
  onDelete?: (jid: string, name: string) => void;
  onTogglePin?: (jid: string) => void;
  /** Toggle lightweight local archive state for a non-home workspace. */
  onToggleArchive?: (jid: string) => void;
  /** Open the custom workspace icon picker for a workspace. */
  onEditIcon?: (jid: string) => void;
  /**
   * Create a session in the workspace and open it; resolves whether it was
   * created. Options come from the new-session dialog.
   */
  onCreateSession?: (
    group: GroupEntry,
    options?: NewSessionOptions,
  ) => Promise<boolean>;
  /** Open the create-workspace dialog with this agent preselected. */
  onCreateWorkspace?: (agentProfileId: string) => void;
  /** Open the agent's settings. */
  onOpenAgent?: (agentProfileId: string) => void;
}

/** What a workspace row's ⋯ menu acts on. */
export type WorkspaceMenuActions = Omit<WorkspaceActions, 'onSelect'>;

interface WorkspaceTreeProps extends WorkspaceActions {
  variant: WorkspaceTreeVariant;
  matches?: ReturnType<typeof useFilteredWorkspaces>;
  onResetSearch?: () => void;
  primary: AgentWorkspaceSection | null;
  custom: AgentWorkspaceSection[];
  currentGroupJid: string | null;
  /** Session open in the canvas; passed only to the current workspace row. */
  activeSessionId?: string | null;
  /** Desktop only: whether a workspace row shows its nested sessions. */
  isExpanded?: (group: GroupEntry) => boolean;
  onToggleExpanded?: (group: GroupEntry, expanded: boolean) => void;
  renderSessions?: (
    group: GroupEntry,
    isCurrent: boolean,
    activeSessionId: string | null,
    depth: number,
  ) => ReactNode;
  /** Optional filter state from the compact sidebar filter bar. */
  filter?: WorkspaceFilterState;
  /** Reset handler shown when filtering yields zero matches. */
  onResetFilter?: () => void;
  /** False for read-only guests: disables local archive/icon prefs. */
  allowLocalPrefs?: boolean;
}

interface ArchivedWorkspaceEntry {
  group: GroupEntry;
  label?: string;
  agentName?: string;
  agentId?: string;
  identity: AgentDisplayIdentity | null;
}

/**
 * Agent-first workspace navigation: dynamic attention section when active,
 * primary agent's workspaces, each custom agent (with Top-N folding for large
 * groups), and a collapsible archived section when archived workspaces exist.
 */
export const WorkspaceTree = memo(function WorkspaceTree({
  variant,
  primary,
  custom,
  matches,
  onResetSearch,
  currentGroupJid,
  activeSessionId = null,
  isExpanded,
  onToggleExpanded,
  renderSessions,
  filter,
  onResetFilter,
  allowLocalPrefs = true,
  onSelect,
  onRename,
  onClearHistory,
  onDelete,
  onTogglePin,
  onToggleArchive,
  onEditIcon,
  onCreateSession,
  onCreateWorkspace,
  onOpenAgent,
}: WorkspaceTreeProps) {
  const appearance = useAuthStore((s) => s.appearance);
  const username = useAuthStore((s) => s.user?.username);
  const { archivedSet, toggleArchive } = useSidebarWorkspacePrefs();
  const isFiltering = isWorkspaceFilterActive(filter);
  const filterNeedsLiveState = filter?.mode === 'active';

  // Only subscribe to runner/unread maps at the tree level when the "进行中"
  // filter mode is active; otherwise each row / AttentionSection reads its own
  // slice so streaming never re-renders the whole tree.
  const filterRunnerStates = useGroupsStore((s) =>
    filterNeedsLiveState ? s.runnerStates : null,
  );
  const filterUnreadReplies = useChatStore((s) =>
    filterNeedsLiveState ? s.unreadReplies : null,
  );

  const handleToggleArchive = useStableCallback((jid: string) => {
    if (onToggleArchive) {
      onToggleArchive(jid);
    } else if (allowLocalPrefs) {
      toggleArchive(jid);
    }
  });

  // Rows are memoized and receive only primitives plus stable callbacks, so
  // switching session or workspace re-renders the rows whose state changed
  // instead of every row of a long tree.
  const actions = useMemo<WorkspaceActions>(
    () => ({
      onSelect,
      onRename,
      onClearHistory,
      onDelete,
      onTogglePin,
      onToggleArchive:
        allowLocalPrefs || onToggleArchive ? handleToggleArchive : undefined,
      onEditIcon,
      onCreateSession,
      onCreateWorkspace,
      onOpenAgent,
    }),
    [
      onSelect,
      onRename,
      onClearHistory,
      onDelete,
      onTogglePin,
      allowLocalPrefs,
      onToggleArchive,
      handleToggleArchive,
      onEditIcon,
      onCreateSession,
      onCreateWorkspace,
      onOpenAgent,
    ],
  );

  const primaryIdentity = useMemo(
    () => (primary ? sectionIdentity(primary, appearance, true) : null),
    [primary, appearance],
  );
  const customIdentities = useMemo(
    () =>
      new Map(
        custom.map((section) => [
          section.id,
          sectionIdentity(section, appearance, false),
        ]),
      ),
    [custom, appearance],
  );
  const primaryRowsRaw = useMemo(
    () =>
      matches
        ? matches.primaryRows
        : primary
          ? getPrimaryAgentWorkspaceRows(primary)
          : [],
    [matches, primary],
  );
  const customRowsInput = useMemo(
    () =>
      matches
        ? matches.customRows
        : custom.map((section) => ({ section, matchedItems: section.items })),
    [matches, custom],
  );
  const isSearching = !!matches?.isSearching || isFiltering;

  const filterMatcher = useMemo(() => {
    if (!isFiltering || !filter) return null;
    return (group: GroupEntry, displayName: string, agentName?: string) =>
      matchesWorkspaceFilter(group, {
        displayName,
        agentName,
        filter,
        isRunning: filterRunnerStates
          ? isWorkspaceRunning(filterRunnerStates, group.jid)
          : false,
        unread: filterUnreadReplies ? (filterUnreadReplies[group.jid] ?? 0) : 0,
      });
  }, [isFiltering, filter, filterRunnerStates, filterUnreadReplies]);

  // Partition into active (main tree) and archived workspaces, applying any
  // active status/search filter across both.
  const { visiblePrimaryRows, visibleCustomRows, archivedEntries } =
    useMemo(() => {
      const archived: ArchivedWorkspaceEntry[] = [];
      const nextPrimary: GroupEntry[] = [];

      for (const group of primaryRowsRaw) {
        const isHome = !!group.is_my_home;
        const displayName = workspaceDisplayName(group, isHome, username);
        const isArchived = !isHome && archivedSet.has(group.jid);
        if (filterMatcher && !filterMatcher(group, displayName, primary?.name))
          continue;
        if (isArchived) {
          archived.push({
            group,
            agentName: primary?.name,
            identity: null,
          });
        } else {
          nextPrimary.push(group);
        }
      }

      const nextCustom: {
        section: AgentWorkspaceSection;
        matchedItems: GroupEntry[];
      }[] = [];

      for (const { section, matchedItems } of customRowsInput) {
        const identity = customIdentities.get(section.id)!;
        const singleOriginally = section.items.length === 1;
        const activeItems: GroupEntry[] = [];

        for (const group of matchedItems) {
          const isHome = !!group.is_my_home;
          const displayName = singleOriginally ? section.name : group.name;
          const isArchived = !isHome && archivedSet.has(group.jid);
          if (filterMatcher && !filterMatcher(group, displayName, section.name))
            continue;
          if (isArchived) {
            archived.push({
              group,
              label: singleOriginally ? section.name : undefined,
              agentName: section.name,
              agentId: singleOriginally ? profileIdOf(section) : undefined,
              identity: singleOriginally ? identity : null,
            });
          } else {
            activeItems.push(group);
          }
        }

        if (activeItems.length > 0) {
          nextCustom.push({ section, matchedItems: activeItems });
        }
      }

      return {
        visiblePrimaryRows: nextPrimary,
        visibleCustomRows: nextCustom,
        archivedEntries: archived,
      };
    }, [
      primaryRowsRaw,
      primary?.name,
      customRowsInput,
      customIdentities,
      archivedSet,
      username,
      filterMatcher,
    ]);

  const attentionSources = useMemo(() => {
    const entries: {
      group: GroupEntry;
      displayName: string;
      agentName?: string;
      isHome: boolean;
      identity: AgentDisplayIdentity | null;
      isArchived: boolean;
    }[] = [];

    for (const group of primary ? getPrimaryAgentWorkspaceRows(primary) : []) {
      const isHome = !!group.is_my_home;
      entries.push({
        group,
        displayName: workspaceDisplayName(group, isHome, username),
        agentName: primary?.name,
        isHome,
        identity: isHome ? primaryIdentity : null,
        isArchived: !isHome && archivedSet.has(group.jid),
      });
    }

    for (const section of custom) {
      const identity = customIdentities.get(section.id)!;
      const single = section.items.length === 1;
      for (const group of section.items) {
        const isHome = !!group.is_my_home;
        entries.push({
          group,
          displayName: single ? section.name : group.name,
          agentName: section.name,
          isHome,
          identity: single || isHome ? identity : null,
          isArchived: !isHome && archivedSet.has(group.jid),
        });
      }
    }

    return entries;
  }, [
    primary,
    primaryIdentity,
    custom,
    customIdentities,
    archivedSet,
    username,
  ]);

  // A search can unmount any group. Keep the user's choice here and only
  // reveal the active agent when the selection changes in the unfiltered tree.
  const activeAgentId = useMemo(
    () =>
      custom.find((section) =>
        section.items.some((item) => item.jid === currentGroupJid),
      )?.id,
    [custom, currentGroupJid],
  );
  const [collapsedAgents, setCollapsedAgents] = useState(() => {
    const ids = readCollapsedAgents();
    if (activeAgentId) ids.delete(activeAgentId);
    return ids;
  });
  useEffect(() => {
    if (!activeAgentId) return;
    setCollapsedAgents((previous) => {
      if (!previous.has(activeAgentId)) return previous;
      const next = new Set(previous);
      next.delete(activeAgentId);
      return next;
    });
  }, [activeAgentId, currentGroupJid]);

  const toggleAgent = (id: string) => {
    const next = new Set(collapsedAgents);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsedAgents(next);
    persistAgentState(id, next.has(id));
  };

  const { groups, holdRows } = useWorkspaceFolds(
    visibleCustomRows,
    isSearching,
  );
  const nested = !!renderSessions && variant !== 'mobile';
  const rowProps = (group: GroupEntry) => {
    const isActive = currentGroupJid === group.jid;
    return {
      variant,
      isActive,
      expanded: nested && !!isExpanded?.(group),
      activeSessionId: isActive ? activeSessionId : null,
      onToggleExpanded,
      renderSessions,
      actions,
      allowIconPicker: allowLocalPrefs,
    };
  };

  const hasAnyVisible =
    visiblePrimaryRows.length > 0 ||
    visibleCustomRows.length > 0 ||
    archivedEntries.length > 0;

  if (isSearching && !hasAnyVisible) {
    return <WorkspaceFilterEmpty onReset={onResetSearch ?? onResetFilter} />;
  }

  return (
    <div className="flex flex-col gap-3">
      {!isSearching && (
        <AttentionSection
          variant={variant}
          sources={attentionSources}
          currentGroupJid={currentGroupJid}
          onSelect={onSelect}
        />
      )}

      {primary && visiblePrimaryRows.length > 0 && (
        <section aria-labelledby={`${variant}-primary-agent-heading`}>
          <h2
            id={`${variant}-primary-agent-heading`}
            className="px-2 pb-1 text-micro font-medium text-faint-foreground"
          >
            主智能体
          </h2>
          <ul data-hc-primary-agent-workspaces={primary.id}>
            {visiblePrimaryRows.map((group) => (
              <WorkspaceRow
                key={group.jid}
                group={group}
                isHome={!!group.is_my_home}
                identity={group.is_my_home ? primaryIdentity : null}
                {...rowProps(group)}
              />
            ))}
          </ul>
        </section>
      )}

      {visibleCustomRows.length > 0 && (
        <section aria-labelledby={`${variant}-custom-agent-heading`}>
          <h2
            id={`${variant}-custom-agent-heading`}
            className="px-2 pb-1 text-micro font-medium text-faint-foreground"
          >
            自定义智能体
          </h2>
          <ul>
            {groups.map((fold) => {
              const { section } = fold;
              const identity = customIdentities.get(section.id)!;
              const singleWorkspace =
                section.items.length === 1 && fold.visible.length === 1;
              if (singleWorkspace) {
                const group = fold.visible[0];
                return (
                  <WorkspaceRow
                    key={group.jid}
                    group={group}
                    label={section.name}
                    agentId={profileIdOf(section)}
                    isHome={!!group.is_my_home}
                    identity={identity}
                    {...rowProps(group)}
                  />
                );
              }
              return (
                <AgentGroup
                  key={section.id}
                  fold={fold}
                  holdRows={holdRows}
                  identity={identity}
                  variant={variant}
                  currentGroupJid={currentGroupJid}
                  actions={actions}
                  storedExpanded={!collapsedAgents.has(section.id)}
                  onToggle={toggleAgent}
                  forceExpanded={isSearching}
                  renderWorkspace={(group) => (
                    <WorkspaceRow
                      key={group.jid}
                      group={group}
                      isHome={false}
                      identity={null}
                      depth={1}
                      {...rowProps(group)}
                    />
                  )}
                />
              );
            })}
          </ul>
        </section>
      )}

      {archivedEntries.length > 0 && (
        <ArchivedSection
          variant={variant}
          entries={archivedEntries}
          currentGroupJid={currentGroupJid}
          forceExpanded={isSearching}
          renderRow={(entry) => (
            <WorkspaceRow
              key={entry.group.jid}
              group={entry.group}
              label={entry.label}
              agentId={entry.agentId}
              isHome={false}
              isArchived
              identity={entry.identity}
              {...rowProps(entry.group)}
            />
          )}
        />
      )}
    </div>
  );
});

interface AttentionSource {
  group: GroupEntry;
  displayName: string;
  agentName?: string;
  isHome: boolean;
  identity: AgentDisplayIdentity | null;
  isArchived: boolean;
}

/**
 * Dynamic top attention section: surfaces up to 5 running or unread workspaces
 * (unread strictly prioritized over running). Renders nothing when count is 0.
 */
const AttentionSection = memo(function AttentionSection({
  variant,
  sources,
  currentGroupJid,
  onSelect,
}: {
  variant: WorkspaceTreeVariant;
  sources: AttentionSource[];
  currentGroupJid: string | null;
  onSelect: (group: GroupEntry) => void;
}) {
  const runnerStates = useGroupsStore((s) => s.runnerStates);
  const unreadReplies = useChatStore((s) => s.unreadReplies);
  const touch = variant === 'mobile';

  const result = useMemo(() => {
    const candidates: (AttentionWorkspaceCandidate & {
      identity: AgentDisplayIdentity | null;
    })[] = sources.map((source) => ({
      ...source,
      isRunning: isWorkspaceRunning(runnerStates, source.group.jid),
      unread: unreadReplies[source.group.jid] ?? 0,
    }));
    const collected = collectAttentionWorkspaces(candidates);
    return {
      totalCount: collected.totalCount,
      items: collected.items as (AttentionWorkspaceCandidate & {
        identity: AgentDisplayIdentity | null;
      })[],
    };
  }, [sources, runnerStates, unreadReplies]);

  if (result.items.length === 0) return null;

  return (
    <section
      aria-labelledby={`${variant}-attention-heading`}
      data-hc-attention-section
    >
      <div className="flex items-center justify-between px-2 pb-1">
        <h2
          id={`${variant}-attention-heading`}
          className="text-micro font-medium text-faint-foreground"
        >
          进行中 / 待处理
        </h2>
        <Badge
          variant="neutral"
          className="h-4 px-1.5 text-micro tabular-nums"
          aria-label={`${result.totalCount} 个工作区需要关注`}
        >
          {result.totalCount}
        </Badge>
      </div>
      <ul className="rounded-lg bg-surface-raised/80 py-0.5 ring-1 ring-surface-border/70">
        {result.items.map((item) => (
          <AttentionRow
            key={item.group.jid}
            item={item}
            isActive={currentGroupJid === item.group.jid}
            touch={touch}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </section>
  );
});

const AttentionRow = memo(function AttentionRow({
  item,
  isActive,
  touch,
  onSelect,
}: {
  item: AttentionWorkspaceCandidate & {
    identity: AgentDisplayIdentity | null;
  };
  isActive: boolean;
  touch: boolean;
  onSelect: (group: GroupEntry) => void;
}) {
  const customEmoji = useWorkspaceEffectiveIcon(item.group);
  // Single-signal principle: unread takes precedence over running.
  const showUnread = item.unread > 0;
  const showRunning = !showUnread && item.isRunning;

  return (
    <li className="list-none" data-hc-attention-item={item.group.jid}>
      <button
        type="button"
        onClick={() => onSelect(item.group)}
        data-active={isActive || undefined}
        aria-current={isActive ? 'page' : undefined}
        className={cn(
          sidebarRowClass,
          'gap-1 pr-1.5 pl-0.5 text-foreground',
          touch && 'h-11 pl-2 text-body-lg',
        )}
      >
        <span aria-hidden="true" className={glyphColumnClass(touch)}>
          <WorkspaceGlyph
            group={item.group}
            customEmoji={customEmoji}
            identity={item.identity}
            touch={touch}
          />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium">
          <ShimmerText active={showRunning}>{item.displayName}</ShimmerText>
        </span>
        {showUnread ? (
          <Badge
            variant="info"
            dot="primary"
            className="h-4.5 rounded-full px-1.5 tabular-nums"
            aria-label={`${item.unread} 条未读回复`}
          >
            {item.unread > 99 ? '99+' : item.unread}
          </Badge>
        ) : showRunning ? (
          <span
            className="inline-flex shrink-0 items-center px-1"
            role="status"
            aria-label="运行中"
          >
            <PixelLoader variant="drive" className="text-primary-text" />
          </span>
        ) : null}
      </button>
    </li>
  );
});

/** Collapsible bottom section holding locally archived workspaces. */
function ArchivedSection({
  variant,
  entries,
  currentGroupJid,
  forceExpanded,
  renderRow,
}: {
  variant: WorkspaceTreeVariant;
  entries: ArchivedWorkspaceEntry[];
  currentGroupJid: string | null;
  forceExpanded: boolean;
  renderRow: (entry: ArchivedWorkspaceEntry) => ReactNode;
}) {
  const containsActive = entries.some(
    (entry) => entry.group.jid === currentGroupJid,
  );
  const [storedOpen, setStoredOpen] = useState(() => containsActive);
  useEffect(() => {
    if (containsActive) setStoredOpen(true);
  }, [containsActive]);

  const open = forceExpanded || storedOpen;
  const touch = variant === 'mobile';

  return (
    <Collapsible
      open={open}
      onOpenChange={(next) => {
        if (!forceExpanded) setStoredOpen(next);
      }}
      asChild
    >
      <section
        aria-label={`已归档（${entries.length}）`}
        data-hc-archived-section
        className="border-t border-surface-border/70 pt-2"
      >
        <CollapsibleTrigger asChild>
          <button
            type="button"
            data-hc-archived-toggle
            className={cn(
              sidebarRowClass,
              'h-7 gap-1 pr-1.5 pl-0.5 text-caption font-medium text-faint-foreground hover:text-foreground',
              touch && 'h-10 pl-2 text-body',
            )}
          >
            <span aria-hidden="true" className={glyphColumnClass(touch)}>
              <Archive className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1 truncate">
              已归档（{entries.length}）
            </span>
            <ChevronRight
              aria-hidden="true"
              className={cn(
                'size-3.5 shrink-0 text-faint-foreground transition-transform duration-150',
                open && 'rotate-90',
              )}
            />
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul
            data-hc-archived-workspaces
            className="mt-0.5 space-y-px opacity-85"
          >
            {entries.map(renderRow)}
          </ul>
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
}

export function useWorkspaceSearch(
  { primary, custom }: Pick<WorkspaceTreeProps, 'primary' | 'custom'>,
  selectedJid: string | null,
) {
  const userId = useAuthStore((s) => s.user?.id);
  const total = custom.reduce(
    (n, section) => n + section.items.length,
    primary?.items.length ?? 0,
  );
  const filter = useWorkspaceFilter(userId, total);
  const matches = useFilteredWorkspaces(primary, custom, filter.filterQuery);
  // Typing may intentionally hide the current workspace. Only a subsequent
  // navigation (including the command palette) should override the filter.
  const previous = useRef(selectedJid);
  const { resetSearch } = filter;
  useEffect(() => {
    if (previous.current === selectedJid) return;
    previous.current = selectedJid;
    if (!selectedJid || !matches.isSearching) return;
    const selected = (group: GroupEntry) => group.jid === selectedJid;
    if (
      !matches.primaryRows.some(selected) &&
      !matches.customRows.some(({ matchedItems }) =>
        matchedItems.some(selected),
      )
    ) {
      resetSearch();
    }
  }, [selectedJid, matches, resetSearch]);
  return { ...filter, matches, total, userId };
}

type WorkspaceSearch = ReturnType<typeof useWorkspaceSearch>;

export function WorkspaceFilterButton({
  filter,
  className,
}: {
  filter: WorkspaceSearch;
  className?: string;
}) {
  const {
    showSearchBar,
    total,
    filterButtonRef,
    resetSearch,
    setFilterManuallyOpen,
  } = filter;
  if (total > WORKSPACE_FOLD_LIMIT || (total <= 1 && !showSearchBar))
    return null;
  return (
    <IconButton
      ref={filterButtonRef}
      label={showSearchBar ? '关闭筛选' : '筛选工作区'}
      icon={showSearchBar ? <X /> : <SlidersHorizontal />}
      size="icon-xs"
      onClick={showSearchBar ? resetSearch : () => setFilterManuallyOpen(true)}
      className={cn('text-muted-foreground', className)}
    />
  );
}

export function WorkspaceFilterBar({
  filter,
  variant,
}: {
  filter: WorkspaceSearch;
  variant: 'desktop' | 'narrow' | 'phone';
}) {
  if (!filter.showSearchBar || !filter.total) return null;
  const phone = variant === 'phone';
  return (
    <div
      data-hc-phone-workspace-search={phone || undefined}
      className={
        phone
          ? 'flex items-center gap-2 px-4 pt-3 pb-1'
          : variant === 'desktop'
            ? 'shrink-0 px-3 py-1'
            : 'px-4 pb-2'
      }
      onKeyDown={filter.onFilterKeyDown}
    >
      <SearchInput
        key={filter.userId}
        value={filter.filterQuery}
        onChange={filter.setFilterQuery}
        placeholder="筛选工作区…"
        ariaLabel="筛选工作区"
        debounce={0}
        autoFocus={filter.filterManuallyOpen}
        className={cn(
          phone && 'min-w-0 flex-1',
          variant === 'desktop' && '[&_input]:h-8 [&_input]:text-caption',
        )}
      />
      {phone && filter.total <= WORKSPACE_FOLD_LIMIT && (
        <button
          type="button"
          onClick={filter.resetSearch}
          className="flex h-11 shrink-0 cursor-pointer items-center px-1 text-body text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          取消
        </button>
      )}
    </div>
  );
}

function useFilteredWorkspaces(
  primary: AgentWorkspaceSection | null,
  custom: AgentWorkspaceSection[],
  query: string,
) {
  const username = useAuthStore((s) => s.user?.username);
  return useMemo(() => {
    const isSearching = isWorkspaceSearchActive(query);
    const rows = primary ? getPrimaryAgentWorkspaceRows(primary) : [];
    // The primary row is renamed for display. Keep its original name searchable.
    const primaryRows = rows.filter((row, index) => {
      if (!isSearching || !primary) return true;
      const original =
        index === 0 ? getAgentNavigationTargets(primary).directGroup : row;
      return matchesWorkspaceSearch(original ?? row, {
        displayName: workspaceDisplayName(row, !!row.is_my_home, username),
        agentName: primary.name,
        query,
      });
    });
    const customRows = custom
      .map((section) => {
        const matchedItems = isSearching
          ? section.items.filter((group) =>
              matchesWorkspaceSearch(group, {
                displayName:
                  section.items.length === 1 ? section.name : group.name,
                agentName: section.name,
                query,
              }),
            )
          : section.items;
        return { section, matchedItems };
      })
      .filter(({ matchedItems }) => matchedItems.length > 0);
    return { primaryRows, customRows, isSearching };
  }, [primary, custom, query, username]);
}

export function WorkspaceFilterEmpty({ onReset }: { onReset?: () => void }) {
  return (
    <div
      data-hc-filter-empty
      className="px-2 py-6 text-center text-caption text-muted-foreground"
    >
      <p>没有匹配的工作区</p>
      {onReset && (
        <button
          type="button"
          className="mt-1 cursor-pointer text-primary-text hover:underline"
          onClick={onReset}
        >
          重置筛选
        </button>
      )}
    </div>
  );
}

export function AgentFoldToggle({
  userId,
  agentId,
  hiddenCount,
  agentName,
  touch = false,
}: {
  userId?: string;
  agentId: string;
  hiddenCount: number;
  agentName?: string;
  touch?: boolean;
}) {
  const Chevron = hiddenCount ? ChevronDown : ChevronUp;
  return (
    <li className="list-none">
      <button
        type="button"
        data-hc-agent-fold-toggle={agentId}
        aria-expanded={hiddenCount === 0}
        onClick={() => toggleAgentGroupExpandedAll(userId, agentId)}
        className={cn(
          'flex w-full cursor-pointer items-center gap-1 rounded-md pr-2 text-muted-foreground outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
          touch ? 'h-11 pl-8 text-label' : 'h-7 pl-4 text-caption',
        )}
      >
        <Chevron aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="shrink-0">
          {hiddenCount
            ? `展开其余 ${hiddenCount} 个工作区`
            : '收起不活跃工作区'}
        </span>
        {agentName && (
          <span className="truncate text-faint-foreground">· {agentName}</span>
        )}
      </button>
    </li>
  );
}

export function AgentAvatar({
  identity,
  touch,
}: {
  identity: AgentDisplayIdentity;
  touch: boolean;
}) {
  return (
    <EmojiAvatar
      imageUrl={identity.imageUrl}
      emoji={identity.emoji}
      color={identity.color}
      fallbackChar={identity.fallbackChar}
      size="sm"
      className={touch ? 'size-6 text-sm' : 'size-[18px] text-[11px]'}
    />
  );
}

/**
 * Leading icon of a tree row with a fixed `glyphColumn` width so row labels
 * align strictly down the column. With `chevron`, hovering the row swaps the
 * icon for a disclosure chevron (Codex-style); `onToggle` makes the slot its
 * own expand/collapse button.
 */
function LeadingSlot({
  icon,
  chevron,
  expanded,
  label,
  onToggle,
  touch,
}: {
  icon: ReactNode;
  chevron: boolean;
  expanded: boolean;
  label?: string;
  onToggle?: () => void;
  touch: boolean;
}) {
  const content = chevron ? (
    <>
      <span className="grid place-items-center pointer-fine:group-hover/sidebar-row:hidden group-focus-visible/toggle:hidden">
        {icon}
      </span>
      <ChevronRight
        aria-hidden="true"
        className={cn(
          'hidden size-3.5 transition-transform duration-150 pointer-fine:group-hover/sidebar-row:block group-focus-visible/toggle:block',
          expanded && 'rotate-90',
        )}
      />
    </>
  ) : (
    icon
  );
  const className = glyphColumnClass(touch);
  if (!onToggle) {
    return (
      <span aria-hidden="true" className={className}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-label={label}
      className={cn(
        className,
        'group/toggle cursor-pointer outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40',
      )}
    >
      {content}
    </button>
  );
}

/** A custom agent with several workspaces: its row, then its (Top-N foldable) workspaces. */
function AgentGroup({
  fold,
  holdRows,
  identity,
  variant,
  currentGroupJid,
  actions,
  storedExpanded,
  onToggle,
  forceExpanded,
  renderWorkspace,
}: {
  fold: ReturnType<typeof useWorkspaceFolds>['groups'][number];
  holdRows: ReturnType<typeof useWorkspaceFolds>['holdRows'];
  identity: AgentDisplayIdentity;
  variant: WorkspaceTreeVariant;
  currentGroupJid: string | null;
  actions: WorkspaceActions;
  storedExpanded: boolean;
  onToggle: (id: string) => void;
  forceExpanded: boolean;
  renderWorkspace: (group: GroupEntry) => ReactNode;
}) {
  const contentId = useId();
  const { section, directGroup, count, running } = fold;
  const collapsible = isAgentSectionCollapsible(section);
  const canToggle = collapsible && !forceExpanded;
  const expanded = forceExpanded || !collapsible || storedExpanded;

  const userId = useAuthStore((s) => s.user?.id);
  // An agent that owns the home workspace opens it from its own row, like
  // the primary agent; otherwise the row only expands and collapses.
  const homeGroup = directGroup?.is_my_home ? directGroup : null;
  const isDirectActive = !!homeGroup && homeGroup.jid === currentGroupJid;
  const canRebuild = !!homeGroup?.can_modify;
  const touch = variant === 'mobile';
  const profileId = profileIdOf(section);
  const hasAgentItems =
    !!profileId && (!!actions.onCreateWorkspace || !!actions.onOpenAgent);
  const hasMenu = canRebuild || hasAgentItems;

  const toggle = () => {
    if (canToggle) onToggle(section.id);
  };
  const toggleLabel = `${expanded ? '收起' : '展开'} ${section.name} 的工作区`;

  return (
    <li
      className="mb-0.5 list-none"
      data-hc-agent-group={section.id}
      data-collapsible={collapsible ? 'true' : 'false'}
    >
      <div
        data-active={isDirectActive || undefined}
        className={cn(
          sidebarRowClass,
          'gap-1 pr-1 pl-0.5 text-foreground',
          touch && 'h-11 pl-2 text-body-lg',
        )}
      >
        <LeadingSlot
          icon={<AgentAvatar identity={identity} touch={touch} />}
          chevron={canToggle && !touch}
          expanded={expanded}
          label={toggleLabel}
          onToggle={homeGroup && canToggle && !touch ? toggle : undefined}
          touch={touch}
        />
        <button
          type="button"
          onClick={() => (homeGroup ? actions.onSelect(homeGroup) : toggle())}
          aria-current={isDirectActive ? 'page' : undefined}
          aria-expanded={homeGroup || !collapsible ? undefined : expanded}
          aria-controls={homeGroup || !collapsible ? undefined : contentId}
          disabled={!homeGroup && !canToggle}
          aria-label={homeGroup || !canToggle ? undefined : toggleLabel}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left font-medium outline-none"
        >
          <span className="truncate">{section.name}</span>
        </button>
        {running > 0 && (
          <Spinner
            className="size-3 text-muted-foreground"
            aria-label={`${running} 个工作区运行中`}
          />
        )}
        <span
          className="shrink-0 px-1 text-micro text-faint-foreground tabular-nums"
          aria-label={`${count} 个工作区`}
        >
          {count}
        </span>
        {touch && canToggle && (
          <ChevronRight
            aria-hidden="true"
            className={cn(
              'size-4 text-faint-foreground transition-transform duration-150',
              expanded && 'rotate-90',
            )}
          />
        )}
        {hasMenu && (
          <RowMenu label={`${section.name}的更多操作`} touch={touch}>
            {profileId && actions.onCreateWorkspace && (
              <DropdownMenuItem
                onClick={() => actions.onCreateWorkspace!(profileId)}
              >
                <FolderPlus />
                新建工作区
              </DropdownMenuItem>
            )}
            {profileId && actions.onOpenAgent && (
              <DropdownMenuItem onClick={() => actions.onOpenAgent!(profileId)}>
                <Bot />
                智能体设置
              </DropdownMenuItem>
            )}
            {canRebuild && (
              <>
                {hasAgentItems && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  onClick={() =>
                    actions.onClearHistory(homeGroup!.jid, section.name)
                  }
                >
                  <RotateCcw />
                  重建工作区
                </DropdownMenuItem>
              </>
            )}
          </RowMenu>
        )}
      </div>
      <AnimatePresence initial={false}>
        {expanded && (
          <m.ul
            id={contentId}
            key="workspaces"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="relative overflow-hidden"
            data-hc-agent-group-list={section.id}
          >
            {/* Vertical tree guide line aligned with the agent avatar center */}
            <span
              aria-hidden="true"
              data-hc-tree-guide
              className={cn(
                'pointer-events-none absolute top-0.5 bottom-1.5 w-px bg-surface-border',
                touch ? 'left-5' : 'left-3.5',
              )}
            />
            <HoldWorkspaceRows.Provider value={holdRows}>
              {fold.visible.map(renderWorkspace)}
            </HoldWorkspaceRows.Provider>
            {fold.collapsibleCount > 0 && (
              <AgentFoldToggle
                userId={userId}
                agentId={section.id}
                hiddenCount={fold.hiddenCount}
                touch={touch}
              />
            )}
          </m.ul>
        )}
      </AnimatePresence>
    </li>
  );
}

const WorkspaceRow = memo(function WorkspaceRow({
  group,
  label,
  agentId,
  isHome,
  isArchived = false,
  identity,
  depth = 0,
  variant,
  isActive,
  expanded,
  activeSessionId,
  onToggleExpanded,
  renderSessions,
  actions,
  allowIconPicker = true,
}: {
  group: GroupEntry;
  /** Shown instead of the workspace name (an agent's single workspace). */
  label?: string;
  /** Set when the row stands for a whole agent with one workspace. */
  agentId?: string;
  isHome: boolean;
  isArchived?: boolean;
  /** Agent avatar for rows named after their agent; others show a glyph. */
  identity: AgentDisplayIdentity | null;
  depth?: number;
  variant: WorkspaceTreeVariant;
  isActive: boolean;
  expanded: boolean;
  activeSessionId: string | null;
  onToggleExpanded?: (group: GroupEntry, expanded: boolean) => void;
  renderSessions?: (
    group: GroupEntry,
    isCurrent: boolean,
    activeSessionId: string | null,
    depth: number,
  ) => ReactNode;
  actions: WorkspaceActions;
  allowIconPicker?: boolean;
}) {
  const currentUser = useAuthStore((s) => s.user);
  const isRunning = useGroupsStore((s) =>
    isWorkspaceRunning(s.runnerStates, group.jid),
  );
  const unread = useChatStore((s) => s.unreadReplies[group.jid] ?? 0);
  const customEmoji = useWorkspaceEffectiveIcon(group);
  const handleIconChange = useUpdateWorkspaceIcon(group.jid);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);

  const touch = variant === 'mobile';
  const nested = !!renderSessions && !touch;

  const displayName =
    label ?? workspaceDisplayName(group, isHome, currentUser?.username);
  const canModify = !!group.can_modify;
  const icon = (
    <WorkspaceGlyph
      group={group}
      customEmoji={customEmoji}
      identity={identity}
      expanded={expanded}
      touch={touch}
    />
  );

  const openIconPicker = useStableCallback((jid: string) => {
    if (actions.onEditIcon) {
      actions.onEditIcon(jid);
    } else if (allowIconPicker && canModify) {
      setIconPickerOpen(true);
    }
  });

  const rowMenuActions = useMemo<WorkspaceMenuActions>(
    () => ({
      ...actions,
      onEditIcon:
        actions.onEditIcon || (allowIconPicker && canModify)
          ? openIconPicker
          : undefined,
    }),
    [actions, allowIconPicker, canModify, openIconPicker],
  );

  // Single-signal principle: unread badge wins when inactive, otherwise spinner.
  const showUnread = unread > 0 && !isActive;

  const leadingSlot = (
    <LeadingSlot
      icon={icon}
      chevron={nested}
      expanded={expanded}
      label={`${expanded ? '收起' : '展开'} ${displayName} 的会话`}
      onToggle={nested ? () => onToggleExpanded?.(group, !expanded) : undefined}
      touch={touch}
    />
  );

  return (
    <li
      className="list-none"
      data-hc-agent-group={agentId}
      data-hc-workspace-row={group.jid}
    >
      <div
        data-active={isActive && !expanded ? true : undefined}
        className={cn(
          sidebarRowClass,
          'gap-1 pr-1 pl-0.5',
          isActive ? 'text-foreground' : 'text-sidebar-foreground/85',
          !!identity && 'font-medium',
          depth > 0 && !touch && 'pl-3.5',
          touch && 'h-11 pl-2 text-body-lg',
          // Workspaces under a multi-workspace agent sit under its avatar.
          depth > 0 && touch && 'pl-8',
        )}
      >
        <WorkspaceIconPopover
          open={iconPickerOpen}
          onOpenChange={setIconPickerOpen}
          workspaceName={displayName}
          value={customEmoji}
          onChange={handleIconChange}
          side={touch ? 'bottom' : 'right'}
        >
          {leadingSlot}
        </WorkspaceIconPopover>
        <button
          type="button"
          onClick={() => actions.onSelect(group)}
          aria-current={isActive ? 'page' : undefined}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none"
        >
          <span className="truncate">{displayName}</span>
          {group.pinned_at && !isHome && (
            <Pin
              className="size-3 shrink-0 text-faint-foreground"
              aria-label="已固定"
            />
          )}
        </button>
        {showUnread ? (
          <Badge
            variant="info"
            className="h-4.5 rounded-full px-1.5 tabular-nums pointer-fine:group-hover/sidebar-row:hidden pointer-fine:group-has-[:focus-visible]/sidebar-row:hidden pointer-fine:group-has-[[aria-expanded=true]]/sidebar-row:hidden"
            aria-label={`${unread} 条未读回复`}
          >
            {unread > 99 ? '99+' : unread}
          </Badge>
        ) : isRunning ? (
          <Spinner
            className="mr-1 size-3 shrink-0 text-muted-foreground pointer-fine:group-hover/sidebar-row:hidden pointer-fine:group-has-[:focus-visible]/sidebar-row:hidden pointer-fine:group-has-[[aria-expanded=true]]/sidebar-row:hidden"
            aria-label="运行中"
          />
        ) : null}
        <span
          className={cn(
            'flex shrink-0 items-center',
            !touch &&
              'pointer-fine:hidden pointer-fine:group-hover/sidebar-row:flex pointer-fine:group-has-[:focus-visible]/sidebar-row:flex pointer-fine:has-[[aria-expanded=true]]:flex',
          )}
        >
          {nested && canModify && actions.onCreateSession && (
            <CreateSessionButton
              label={`${createSessionLabel(group)}（${displayName}）`}
              onCreate={() => actions.onCreateSession!(group)}
            />
          )}
          <WorkspaceRowMenu
            group={group}
            isHome={isHome}
            isArchived={isArchived}
            displayName={displayName}
            agentId={agentId}
            actions={rowMenuActions}
            touch={touch}
          />
        </span>
      </div>
      {nested && (
        <AnimatePresence initial={false}>
          {expanded && (
            <m.div
              key="sessions"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden"
            >
              {renderSessions!(group, isActive, activeSessionId, depth)}
            </m.div>
          )}
        </AnimatePresence>
      )}
    </li>
  );
});

/** The home workspace shows a friendly default until the user renames it. */
export function workspaceDisplayName(
  group: GroupEntry,
  isHome: boolean,
  username: string | undefined,
): string {
  const isDefaultName =
    !group.name || group.name === 'Main' || group.name === `${username} Home`;
  return isHome && isDefaultName ? '我的工作区' : group.name;
}

/** Topic workspaces get their sessions from the channel; a session created
 *  here is an extra Web-only one, and the label says so. */
export function createSessionLabel(group: GroupEntry): string {
  const isTopicWorkspace =
    group.conversation_nav_mode === 'vertical_threads' ||
    group.conversation_source === 'native_thread' ||
    group.conversation_source === 'feishu_thread';
  return isTopicWorkspace ? '新建 Web 会话' : '新建会话';
}

/**
 * The ⋯ menu of a workspace row, or nothing when it would be empty. With
 * `withCreateSession` it starts with 新建会话 (phones have no hover "+").
 */
export function WorkspaceRowMenu({
  group,
  isHome,
  isArchived = false,
  displayName,
  agentId,
  actions,
  touch = false,
  withCreateSession = false,
}: {
  group: GroupEntry;
  isHome: boolean;
  isArchived?: boolean;
  displayName: string;
  /** Set when the row stands for a whole agent or one of its workspaces. */
  agentId?: string;
  actions: WorkspaceMenuActions;
  touch?: boolean;
  withCreateSession?: boolean;
}) {
  const canModify = !!group.can_modify;
  const canPin = !isHome && !!actions.onTogglePin;
  const canArchive = !isHome && !!actions.onToggleArchive;
  const canEditIcon = !!actions.onEditIcon;
  const hasWorkspaceItems = canPin || canArchive || canEditIcon || canModify;
  const hasAgentItems =
    !!agentId && (!!actions.onCreateWorkspace || !!actions.onOpenAgent);
  const canCreateSession =
    withCreateSession && canModify && !!actions.onCreateSession;
  // Worktrees are a host feature, so only those who can run on the host see
  // the option; the dialog explains when this workspace cannot have one.
  const canHost = useAuthStore((s) => s.user?.role === 'admin');
  const canCreateWorktreeSession =
    canModify && canHost && !!actions.onCreateSession;
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  // Which item opened the dialog; kept while it closes.
  const [newSessionWorktree, setNewSessionWorktree] = useState(false);
  const newSessionMounted = useOpenedOnce(newSessionOpen);
  useHoldWorkspaceRows(newSessionOpen);
  const openNewSession = (worktree: boolean) => {
    setNewSessionWorktree(worktree);
    setNewSessionOpen(true);
  };
  // The row stands for its agent, so name the workspace in its actions.
  const noun = agentId ? '工作区' : '';
  if (!hasWorkspaceItems && !hasAgentItems) return null;
  const create: MenuAction[] = [];
  if (canCreateSession) {
    create.push({
      label: createSessionLabel(group),
      icon: Plus,
      onSelect: () => void actions.onCreateSession!(group),
    });
  }
  // The dialog: a name and a model for anyone who may add a session here.
  if (canModify && actions.onCreateSession) {
    create.push({
      label: `${createSessionLabel(group)}…`,
      icon: SlidersHorizontal,
      onSelect: () => openNewSession(false),
    });
  }
  if (canCreateWorktreeSession) {
    create.push({
      label: '新建独立 worktree 会话…',
      icon: GitBranch,
      onSelect: () => openNewSession(true),
    });
  }
  const organize: MenuAction[] = [];
  if (canPin) {
    organize.push({
      label: group.pinned_at ? '取消固定' : '固定',
      icon: Pin,
      onSelect: () => actions.onTogglePin!(group.jid),
    });
  }
  if (canEditIcon) {
    organize.push({
      label: '设置图标',
      icon: Smile,
      onSelect: () => actions.onEditIcon!(group.jid),
    });
  }
  if (canModify && actions.onRename) {
    organize.push({
      label: `重命名${noun}`,
      icon: Pencil,
      onSelect: () => actions.onRename!(group.jid, group.name),
    });
  }
  if (canArchive) {
    organize.push({
      label: isArchived ? '取消归档' : '归档工作区',
      icon: isArchived ? ArchiveRestore : Archive,
      onSelect: () => actions.onToggleArchive!(group.jid),
    });
  }
  const manage: MenuAction[] = [];
  if (canModify) {
    manage.push({
      label: '重建工作区',
      icon: RotateCcw,
      onSelect: () => actions.onClearHistory(group.jid, displayName),
    });
    if (!isHome && actions.onDelete) {
      manage.push({
        label: `删除${noun}`,
        icon: Trash2,
        destructive: true,
        onSelect: () => actions.onDelete!(group.jid, group.name),
      });
    }
  }
  const agent: MenuAction[] = [];
  if (hasAgentItems && actions.onCreateWorkspace) {
    agent.push({
      label: '新建工作区',
      icon: FolderPlus,
      onSelect: () => actions.onCreateWorkspace!(agentId!),
    });
  }
  if (hasAgentItems && actions.onOpenAgent) {
    agent.push({
      label: '智能体设置',
      icon: Bot,
      onSelect: () => actions.onOpenAgent!(agentId!),
    });
  }
  const groups = [create, organize, manage, agent];
  return (
    <>
      <RowMenu
        label={`${displayName}的更多操作`}
        touch={touch}
        groups={groups}
      />
      {newSessionMounted && (
        <NewSessionDialog
          open={newSessionOpen}
          groupJid={group.jid}
          offerWorktree={newSessionWorktree}
          onClose={() => setNewSessionOpen(false)}
          onCreate={(options) => actions.onCreateSession!(group, options)}
        />
      )}
    </>
  );
}

/** Hover-revealed icon buttons at the end of a row (+, delete and ⋯). */
export const rowIconButtonClass =
  'grid size-6 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground outline-none transition-opacity hover:bg-surface-hover hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 aria-expanded:opacity-100 disabled:cursor-default';
export const revealOnRowHover =
  'pointer-fine:opacity-0 pointer-fine:group-hover/sidebar-row:opacity-100';

/** "+" at the end of a workspace row: a new session, opened right away. */
function CreateSessionButton({
  label,
  onCreate,
}: {
  label: string;
  onCreate: () => Promise<unknown>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      aria-busy={pending || undefined}
      disabled={pending}
      onClick={async (event) => {
        event.stopPropagation();
        setPending(true);
        try {
          await onCreate();
        } finally {
          setPending(false);
        }
      }}
      className={cn(rowIconButtonClass, !pending && revealOnRowHover)}
    >
      {pending ? <Spinner className="size-3.5" /> : <Plus className="size-4" />}
    </button>
  );
}

/** Menu actions as dropdown items, groups split by a separator. */
export function MenuActionItems({ groups }: { groups: MenuAction[][] }) {
  return groups
    .filter((items) => items.length > 0)
    .map((items, index) => (
      <Fragment key={items[0].label}>
        {index > 0 && <DropdownMenuSeparator />}
        {items.map(({ label, icon: Icon, onSelect, disabled, destructive }) => (
          <DropdownMenuItem
            key={label}
            disabled={disabled}
            variant={destructive ? 'destructive' : 'default'}
            onSelect={onSelect}
          >
            {Icon && <Icon />}
            {label}
          </DropdownMenuItem>
        ))}
      </Fragment>
    ));
}

/**
 * Hover-revealed "more" menu; always visible on touch screens.
 *
 * The Radix menu mounts on first use. Every mounted menu root adds document
 * listeners that run on each keystroke anywhere in the app, and a long tree
 * holds one per row: with ~4,000 rows each key press in the composer cost
 * ~200ms at 4x CPU throttle. Until then a plain button stands in, opening the
 * menu from the mouse or keyboard the way the Radix trigger does, and from a
 * finger on click, so a scroll that starts on it never opens it.
 *
 * Its items are `groups` (or dropdown items as `children`). On a phone,
 * `groups` open as a bottom action sheet instead of an anchored menu. `open`
 * and `onOpenChange` let the row open it too (a long press).
 */
export function RowMenu({
  label,
  touch = false,
  groups,
  open: openProp,
  onOpenChange,
  children,
}: {
  label: string;
  touch?: boolean;
  groups?: MenuAction[][];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children?: ReactNode;
}) {
  const [mountedState, setMounted] = useState(false);
  const [openState, setOpenState] = useState(false);
  const open = openProp ?? openState;
  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };
  // Radix notices keyboard use through a document listener that only exists
  // once the menu is mounted, so on the first keyboard open it focused the
  // menu itself instead of its first item. The mounted menu moves focus on.
  const openedByKeyboardRef = useRef(false);
  const pointerTypeRef = useRef('');
  // Touch rows get a 44px target around the 36px button.
  const className = cn(
    rowIconButtonClass,
    touch
      ? "relative size-9 before:absolute before:-inset-1 before:content-['']"
      : revealOnRowHover,
  );
  const icon = <MoreHorizontal className="size-4" />;

  if (mountedState || open) {
    return (
      <MountedRowMenu
        label={label}
        className={className}
        icon={icon}
        groups={groups}
        open={open}
        onOpenChange={setOpen}
        openedByKeyboardRef={openedByKeyboardRef}
      >
        {children}
      </MountedRowMenu>
    );
  }

  const openMenu = (byKeyboard: boolean) => {
    openedByKeyboardRef.current = byKeyboard;
    setMounted(true);
    setOpen(true);
  };
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={false}
      onClick={(event) => {
        event.stopPropagation();
        // A mouse opened it on pointerdown already.
        if (pointerTypeRef.current !== 'mouse') openMenu(false);
      }}
      onPointerDown={(event) => {
        pointerTypeRef.current = event.pointerType;
        if (event.pointerType !== 'mouse') return;
        if (event.button !== 0 || event.ctrlKey) return;
        event.preventDefault();
        openMenu(false);
      }}
      onKeyDown={(event) => {
        if (['Enter', ' ', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          openMenu(true);
        }
      }}
      className={className}
    >
      {icon}
    </button>
  );
}

/**
 * RowMenu once used: a dropdown, or with `groups` on a phone a bottom action
 * sheet. Only mounted menus ask whether this is a phone, so a long tree's
 * rows add no media-query listeners.
 */
function MountedRowMenu({
  label,
  className,
  icon,
  groups,
  open,
  onOpenChange,
  openedByKeyboardRef,
  children,
}: {
  label: string;
  className: string;
  icon: ReactNode;
  groups?: MenuAction[][];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  openedByKeyboardRef: React.RefObject<boolean>;
  children?: ReactNode;
}) {
  const isPhone = useIsPhone();
  useHoldWorkspaceRows(open);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!content || !openedByKeyboardRef.current) return;
    openedByKeyboardRef.current = false;
    content
      .querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
      ?.focus({ preventScroll: true });
  }, [content, openedByKeyboardRef]);
  const trigger = (
    <button
      type="button"
      onClick={(event) => event.stopPropagation()}
      aria-label={label}
      className={className}
    >
      {icon}
    </button>
  );
  if (groups && isPhone) {
    return (
      <ActionSheet
        open={open}
        onOpenChange={onOpenChange}
        title={label}
        groups={groups}
        trigger={trigger}
      />
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent ref={setContent} align="end" className="w-40">
        {groups ? <MenuActionItems groups={groups} /> : children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
