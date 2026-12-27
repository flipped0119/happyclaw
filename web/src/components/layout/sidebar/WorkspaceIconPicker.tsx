import type { ReactNode } from 'react';
import {
  Folder,
  FolderGit2,
  FolderOpen,
  Layers,
  MessagesSquare,
  RotateCcw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { EmojiPicker } from '../../common/EmojiPicker';
import { EmojiAvatar } from '../../common/EmojiAvatar';
import { useOpenedOnce } from '../../../lib/preloaded-component';
import {
  resolveWorkspaceIconKind,
  type WorkspaceAutoIconKind,
} from '../../../lib/sidebar-workspace-logic';
import {
  readSidebarWorkspacePrefs,
  setWorkspaceCustomIcon,
  useWorkspaceCustomIcon,
} from '../../../lib/sidebar-workspace-prefs';
import { useStableCallback } from '../../../hooks/useStableCallback';
import { useAuthStore } from '../../../stores/auth';
import { useChatStore } from '../../../stores/chat';
import type { AgentDisplayIdentity } from '../../../utils/agent-identity';
import type { GroupEntry } from '../../../utils/group-utils';

/**
 * Resolve a workspace's effective custom emoji: server `group.icon_emoji` is
 * the source of truth; when unset on the server, fall back to any legacy
 * browser-local preference so existing users keep their icons until changed.
 */
export function useWorkspaceEffectiveIcon(
  group: Pick<GroupEntry, 'jid' | 'icon_emoji'>,
): string | null {
  const storeIcon = useChatStore((s) => s.groups[group.jid]?.icon_emoji);
  const localEmoji = useWorkspaceCustomIcon(group.jid);
  const serverIcon = storeIcon !== undefined ? storeIcon : group.icon_emoji;
  return serverIcon?.trim() || localEmoji;
}

/**
 * Persist or clear a workspace's custom icon via `PATCH /api/groups/:jid` and
 * clear any legacy localStorage record for the same JID (restoring it if the
 * server write fails).
 */
export function useUpdateWorkspaceIcon(jid: string) {
  const userId = useAuthStore((s) => s.user?.id);
  return useStableCallback((emoji: string | null) => {
    const normalized = emoji?.trim() || null;
    const prevLocal =
      readSidebarWorkspacePrefs(userId).customIcons[jid] ?? null;
    setWorkspaceCustomIcon(userId, jid, null);
    void useChatStore
      .getState()
      .updateGroupIcon(jid, normalized)
      .then((ok) => {
        if (!ok && prevLocal !== null) {
          setWorkspaceCustomIcon(userId, jid, prevLocal);
        }
      });
  });
}

/**
 * Fixed leading icon column (`glyphColumn`): keeps agent avatars, custom
 * emojis, and workspace folder/type glyphs on the exact same width so row
 * titles align vertically down the tree.
 */
export function glyphColumnClass(touch: boolean): string {
  return cn(
    'grid shrink-0 place-items-center rounded text-faint-foreground',
    touch ? 'size-7' : 'size-6',
  );
}

/**
 * Renders the visual glyph for a workspace:
 * 1. Explicit custom emoji (from server `group.icon_emoji`, falling back to legacy local prefs)
 * 2. Agent avatar (for home / single-workspace agent rows)
 * 3. Automatic type icon (multi-task, local code cwd, topic group, or folder)
 */
export function WorkspaceGlyph({
  group,
  customEmoji,
  identity,
  expanded = false,
  touch = false,
  iconSize = 'sm',
}: {
  group: GroupEntry;
  customEmoji?: string | null;
  identity?: AgentDisplayIdentity | null;
  expanded?: boolean;
  touch?: boolean;
  iconSize?: 'sm' | 'md';
}) {
  if (customEmoji) {
    return (
      <span
        data-workspace-glyph="emoji"
        className={cn(
          'leading-none select-none',
          iconSize === 'md' || touch ? 'text-body-lg' : 'text-body',
        )}
      >
        {customEmoji}
      </span>
    );
  }

  if (identity) {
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

  const kind: WorkspaceAutoIconKind = resolveWorkspaceIconKind(group);
  const sizeClass = iconSize === 'md' ? 'size-5' : 'size-4';

  switch (kind) {
    case 'multi':
      return (
        <Layers
          data-workspace-glyph="multi"
          className={cn(sizeClass, 'text-muted-foreground')}
        />
      );
    case 'code':
      return (
        <FolderGit2
          data-workspace-glyph="code"
          className={cn(sizeClass, 'text-muted-foreground')}
        />
      );
    case 'topic':
      return (
        <MessagesSquare
          data-workspace-glyph="topic"
          className={cn(sizeClass, 'text-muted-foreground')}
        />
      );
    default:
      return expanded ? (
        <FolderOpen data-workspace-glyph="folder-open" className={sizeClass} />
      ) : (
        <Folder data-workspace-glyph="folder" className={sizeClass} />
      );
  }
}

/**
 * Anchored EmojiPicker popover for customizing a workspace's sidebar icon.
 * Mounts Radix Popover lazily on first open so idle sidebar rows stay light.
 */
export function WorkspaceIconPopover({
  open,
  onOpenChange,
  workspaceName,
  value,
  onChange,
  side = 'right',
  anchorClassName,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceName: string;
  value: string | null;
  onChange: (emoji: string | null) => void;
  side?: 'right' | 'bottom';
  anchorClassName?: string;
  children: ReactNode;
}) {
  const mounted = useOpenedOnce(open);
  if (!mounted) return <>{children}</>;

  return (
    <Popover modal open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>
        <span className={cn('inline-flex shrink-0', anchorClassName)}>
          {children}
        </span>
      </PopoverAnchor>
      <PopoverContent
        side={side}
        align="start"
        collisionPadding={8}
        className="w-[min(19.5rem,calc(100vw-1.5rem))] p-3"
        aria-label={`设置 ${workspaceName} 的图标`}
      >
        <div className="flex items-center justify-between gap-2 pb-1">
          <span className="min-w-0 truncate text-label font-medium text-foreground">
            设置图标 · {workspaceName}
          </span>
          {value && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onChange(null);
                onOpenChange(false);
              }}
              className="shrink-0 gap-1 text-caption text-muted-foreground"
            >
              <RotateCcw className="size-3" />
              恢复默认
            </Button>
          )}
        </div>
        <EmojiPicker
          value={value ?? undefined}
          onChange={(emoji) => {
            onChange(emoji);
            onOpenChange(false);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
