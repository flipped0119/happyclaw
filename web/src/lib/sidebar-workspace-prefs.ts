import { useCallback, useSyncExternalStore } from 'react';
import { useAuthStore } from '../stores/auth';

const STORAGE_KEY_PREFIX = 'happyclaw:sidebar-workspace-prefs:v1:';

export interface SidebarWorkspacePrefs {
  /** Workspace JIDs hidden from the main tree and grouped under "已归档". */
  archivedJids: string[];
  /** Multi-workspace agent section IDs expanded beyond the default Top-N fold. */
  expandedAllAgentIds: string[];
  /** Custom emoji icon per workspace JID. */
  customIcons: Record<string, string>;
}

interface PrefsSnapshot {
  raw: string | null;
  prefs: SidebarWorkspacePrefs;
  archivedSet: ReadonlySet<string>;
  expandedAllSet: ReadonlySet<string>;
}

const EMPTY_PREFS: SidebarWorkspacePrefs = {
  archivedJids: [],
  expandedAllAgentIds: [],
  customIcons: {},
};

const EMPTY_SNAPSHOT: PrefsSnapshot = {
  raw: null,
  prefs: EMPTY_PREFS,
  archivedSet: new Set(),
  expandedAllSet: new Set(),
};

const listeners = new Set<() => void>();
const snapshotCache = new Map<string, PrefsSnapshot>();
let storageListenerBound = false;

export function sidebarWorkspacePrefsKey(userId?: string | null): string {
  const normalized = userId?.trim();
  return `${STORAGE_KEY_PREFIX}${normalized || 'anon'}`;
}

function readRaw(key: string): string | null {
  try {
    return typeof localStorage === 'undefined'
      ? null
      : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeRaw(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Private browsing or hardened policies may disable persistent storage.
  }
}

function dedupeStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeCustomIcons(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [jid, icon] of Object.entries(value as Record<string, unknown>)) {
    if (typeof icon !== 'string') continue;
    const trimmed = icon.trim();
    if (jid && trimmed) out[jid] = trimmed;
  }
  return out;
}

export function normalizeSidebarWorkspacePrefs(
  value: unknown,
): SidebarWorkspacePrefs {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return EMPTY_PREFS;
  }
  const record = value as Record<string, unknown>;
  const archivedJids = dedupeStrings(record.archivedJids);
  const expandedAllAgentIds = dedupeStrings(record.expandedAllAgentIds);
  const customIcons = normalizeCustomIcons(record.customIcons);
  if (
    archivedJids.length === 0 &&
    expandedAllAgentIds.length === 0 &&
    Object.keys(customIcons).length === 0
  ) {
    return EMPTY_PREFS;
  }
  return { archivedJids, expandedAllAgentIds, customIcons };
}

function isEmptyPrefs(prefs: SidebarWorkspacePrefs): boolean {
  return (
    prefs.archivedJids.length === 0 &&
    prefs.expandedAllAgentIds.length === 0 &&
    Object.keys(prefs.customIcons).length === 0
  );
}

function buildSnapshot(
  raw: string | null,
  prefs: SidebarWorkspacePrefs,
): PrefsSnapshot {
  if (isEmptyPrefs(prefs)) {
    return raw === null
      ? EMPTY_SNAPSHOT
      : {
          raw,
          prefs: EMPTY_PREFS,
          archivedSet: EMPTY_SNAPSHOT.archivedSet,
          expandedAllSet: EMPTY_SNAPSHOT.expandedAllSet,
        };
  }
  return {
    raw,
    prefs,
    archivedSet: new Set(prefs.archivedJids),
    expandedAllSet: new Set(prefs.expandedAllAgentIds),
  };
}

function getSnapshotForKey(key: string): PrefsSnapshot {
  const raw = readRaw(key);
  const cached = snapshotCache.get(key);
  if (cached && cached.raw === raw) return cached;
  if (raw === null) {
    snapshotCache.set(key, EMPTY_SNAPSHOT);
    return EMPTY_SNAPSHOT;
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const snapshot = buildSnapshot(raw, normalizeSidebarWorkspacePrefs(parsed));
  snapshotCache.set(key, snapshot);
  return snapshot;
}

function emitChange() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (typeof window !== 'undefined' && !storageListenerBound) {
    storageListenerBound = true;
    window.addEventListener('storage', (event) => {
      if (!event.key || event.key.startsWith(STORAGE_KEY_PREFIX)) {
        if (event.key) snapshotCache.delete(event.key);
        else snapshotCache.clear();
        emitChange();
      }
    });
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read the persisted sidebar preferences for a user namespace. */
export function readSidebarWorkspacePrefs(
  userId?: string | null,
): SidebarWorkspacePrefs {
  return getSnapshotForKey(sidebarWorkspacePrefsKey(userId)).prefs;
}

/** Persist sidebar preferences for a user namespace and notify subscribers. */
export function writeSidebarWorkspacePrefs(
  userId: string | null | undefined,
  prefs: SidebarWorkspacePrefs,
): void {
  const key = sidebarWorkspacePrefsKey(userId);
  const normalized = normalizeSidebarWorkspacePrefs(prefs);
  if (isEmptyPrefs(normalized)) {
    writeRaw(key, null);
    snapshotCache.set(key, EMPTY_SNAPSHOT);
  } else {
    const raw = JSON.stringify(normalized);
    writeRaw(key, raw);
    snapshotCache.set(key, buildSnapshot(raw, normalized));
  }
  emitChange();
}

export function clearSidebarWorkspacePrefs(userId?: string | null): void {
  writeSidebarWorkspacePrefs(userId, EMPTY_PREFS);
}

// ─── Pure immutable transformers ─────────────────────────────────────────────

export function withArchivedWorkspace(
  prefs: SidebarWorkspacePrefs,
  jid: string,
  archived: boolean,
): SidebarWorkspacePrefs {
  const exists = prefs.archivedJids.includes(jid);
  if (archived === exists) return prefs;
  return {
    ...prefs,
    archivedJids: archived
      ? [...prefs.archivedJids, jid]
      : prefs.archivedJids.filter((id) => id !== jid),
  };
}

export function withAgentShowAll(
  prefs: SidebarWorkspacePrefs,
  agentId: string,
  showAll: boolean,
): SidebarWorkspacePrefs {
  const exists = prefs.expandedAllAgentIds.includes(agentId);
  if (showAll === exists) return prefs;
  return {
    ...prefs,
    expandedAllAgentIds: showAll
      ? [...prefs.expandedAllAgentIds, agentId]
      : prefs.expandedAllAgentIds.filter((id) => id !== agentId),
  };
}

export function withoutAgentShowAll(
  prefs: SidebarWorkspacePrefs,
): SidebarWorkspacePrefs {
  if (prefs.expandedAllAgentIds.length === 0) return prefs;
  return { ...prefs, expandedAllAgentIds: [] };
}

export function withWorkspaceCustomIcon(
  prefs: SidebarWorkspacePrefs,
  jid: string,
  emoji: string | null,
): SidebarWorkspacePrefs {
  const trimmed = emoji?.trim() || null;
  const current = prefs.customIcons[jid] ?? null;
  if (current === trimmed) return prefs;
  const nextIcons = { ...prefs.customIcons };
  if (trimmed) nextIcons[jid] = trimmed;
  else delete nextIcons[jid];
  return { ...prefs, customIcons: nextIcons };
}

// ─── Imperative mutations ────────────────────────────────────────────────────

function updatePrefs(
  userId: string | null | undefined,
  updater: (prefs: SidebarWorkspacePrefs) => SidebarWorkspacePrefs,
): SidebarWorkspacePrefs {
  const current = readSidebarWorkspacePrefs(userId);
  const next = updater(current);
  if (next !== current) {
    writeSidebarWorkspacePrefs(userId, next);
  }
  return next;
}

export function setWorkspaceArchived(
  userId: string | null | undefined,
  jid: string,
  archived: boolean,
): void {
  updatePrefs(userId, (prefs) => withArchivedWorkspace(prefs, jid, archived));
}

export function toggleWorkspaceArchived(
  userId: string | null | undefined,
  jid: string,
): boolean {
  let nextArchived = false;
  updatePrefs(userId, (prefs) => {
    nextArchived = !prefs.archivedJids.includes(jid);
    return withArchivedWorkspace(prefs, jid, nextArchived);
  });
  return nextArchived;
}

export function setAgentShowAll(
  userId: string | null | undefined,
  agentId: string,
  showAll: boolean,
): void {
  updatePrefs(userId, (prefs) => withAgentShowAll(prefs, agentId, showAll));
}

export function toggleAgentShowAll(
  userId: string | null | undefined,
  agentId: string,
): boolean {
  let nextShowAll = false;
  updatePrefs(userId, (prefs) => {
    nextShowAll = !prefs.expandedAllAgentIds.includes(agentId);
    return withAgentShowAll(prefs, agentId, nextShowAll);
  });
  return nextShowAll;
}

export function clearAgentShowAll(userId?: string | null): void {
  updatePrefs(userId, withoutAgentShowAll);
}

export function setWorkspaceCustomIcon(
  userId: string | null | undefined,
  jid: string,
  emoji: string | null,
): void {
  updatePrefs(userId, (prefs) => withWorkspaceCustomIcon(prefs, jid, emoji));
}

// ─── Reactive React hooks (narrow selectors preserve WorkspaceRow memo) ──────

function usePrefsSnapshot(overrideUserId?: string | null): PrefsSnapshot {
  const authUserId = useAuthStore((s) => s.user?.id);
  const userId = overrideUserId !== undefined ? overrideUserId : authUserId;
  const key = sidebarWorkspacePrefsKey(userId);
  return useSyncExternalStore(
    subscribe,
    () => getSnapshotForKey(key),
    () => EMPTY_SNAPSHOT,
  );
}

/** Narrow primitive selector: only re-renders when this workspace's icon changes. */
export function useWorkspaceCustomIcon(
  jid: string,
  overrideUserId?: string | null,
): string | null {
  const authUserId = useAuthStore((s) => s.user?.id);
  const userId = overrideUserId !== undefined ? overrideUserId : authUserId;
  const key = sidebarWorkspacePrefsKey(userId);
  return useSyncExternalStore(
    subscribe,
    () => getSnapshotForKey(key).prefs.customIcons[jid] ?? null,
    () => null,
  );
}

/** Narrow primitive selector: only re-renders when this workspace's archive state flips. */
export function useIsWorkspaceArchived(
  jid: string,
  overrideUserId?: string | null,
): boolean {
  const authUserId = useAuthStore((s) => s.user?.id);
  const userId = overrideUserId !== undefined ? overrideUserId : authUserId;
  const key = sidebarWorkspacePrefsKey(userId);
  return useSyncExternalStore(
    subscribe,
    () => getSnapshotForKey(key).archivedSet.has(jid),
    () => false,
  );
}

/** Narrow primitive selector: only re-renders when this agent's Top-N expansion flips. */
export function useAgentShowAll(
  agentId: string,
  overrideUserId?: string | null,
): boolean {
  const authUserId = useAuthStore((s) => s.user?.id);
  const userId = overrideUserId !== undefined ? overrideUserId : authUserId;
  const key = sidebarWorkspacePrefsKey(userId);
  return useSyncExternalStore(
    subscribe,
    () => getSnapshotForKey(key).expandedAllSet.has(agentId),
    () => false,
  );
}

/** Full sidebar workspace preference state and stable actions for the active user. */
export function useSidebarWorkspacePrefs(overrideUserId?: string | null) {
  const authUserId = useAuthStore((s) => s.user?.id);
  const userId = overrideUserId !== undefined ? overrideUserId : authUserId;
  const snapshot = usePrefsSnapshot(userId);

  const toggleArchive = useCallback(
    (jid: string) => toggleWorkspaceArchived(userId, jid),
    [userId],
  );
  const setArchive = useCallback(
    (jid: string, archived: boolean) =>
      setWorkspaceArchived(userId, jid, archived),
    [userId],
  );
  const toggleShowAll = useCallback(
    (agentId: string) => toggleAgentShowAll(userId, agentId),
    [userId],
  );
  const setShowAll = useCallback(
    (agentId: string, showAll: boolean) =>
      setAgentShowAll(userId, agentId, showAll),
    [userId],
  );
  const resetShowAll = useCallback(() => clearAgentShowAll(userId), [userId]);
  const setCustomIcon = useCallback(
    (jid: string, emoji: string | null) =>
      setWorkspaceCustomIcon(userId, jid, emoji),
    [userId],
  );

  return {
    prefs: snapshot.prefs,
    archivedSet: snapshot.archivedSet,
    expandedAllSet: snapshot.expandedAllSet,
    toggleArchive,
    setArchive,
    toggleShowAll,
    setShowAll,
    resetShowAll,
    setCustomIcon,
  };
}
