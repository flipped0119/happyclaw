// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  clearAgentShowAll,
  clearSidebarWorkspacePrefs,
  readSidebarWorkspacePrefs,
  setAgentShowAll,
  setWorkspaceArchived,
  setWorkspaceCustomIcon,
  sidebarWorkspacePrefsKey,
  toggleAgentShowAll,
  toggleWorkspaceArchived,
  withAgentShowAll,
  withArchivedWorkspace,
  withWorkspaceCustomIcon,
  withoutAgentShowAll,
  writeSidebarWorkspacePrefs,
} from './sidebar-workspace-prefs';

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  localStorage.clear();
});

describe('sidebar-workspace-prefs storage & isolation', () => {
  test('isolates persisted preferences per userId namespace', () => {
    setWorkspaceArchived('user-a', 'web:repo-1', true);
    setWorkspaceCustomIcon('user-a', 'web:repo-2', '🚀');
    setAgentShowAll('user-a', 'agent-code', true);

    setWorkspaceArchived('user-b', 'web:repo-9', true);

    expect(readSidebarWorkspacePrefs('user-a')).toEqual({
      archivedJids: ['web:repo-1'],
      expandedAllAgentIds: ['agent-code'],
      customIcons: { 'web:repo-2': '🚀' },
    });
    expect(readSidebarWorkspacePrefs('user-b')).toEqual({
      archivedJids: ['web:repo-9'],
      expandedAllAgentIds: [],
      customIcons: {},
    });
    expect(readSidebarWorkspacePrefs(null)).toEqual({
      archivedJids: [],
      expandedAllAgentIds: [],
      customIcons: {},
    });
    expect(sidebarWorkspacePrefsKey('user-a')).not.toBe(
      sidebarWorkspacePrefsKey('user-b'),
    );
    expect(sidebarWorkspacePrefsKey(null)).toContain(':anon');
  });

  test('toggles archive state and removes empty storage entry cleanly', () => {
    const key = sidebarWorkspacePrefsKey('u1');
    expect(toggleWorkspaceArchived('u1', 'web:a')).toBe(true);
    expect(readSidebarWorkspacePrefs('u1').archivedJids).toEqual(['web:a']);
    expect(localStorage.getItem(key)).not.toBeNull();

    expect(toggleWorkspaceArchived('u1', 'web:a')).toBe(false);
    expect(readSidebarWorkspacePrefs('u1').archivedJids).toEqual([]);
    // Empty preferences drop the localStorage entry cleanly.
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('toggles and clears per-agent Top-N show-all expansion', () => {
    expect(toggleAgentShowAll('u1', 'agent-1')).toBe(true);
    expect(toggleAgentShowAll('u1', 'agent-2')).toBe(true);
    expect(readSidebarWorkspacePrefs('u1').expandedAllAgentIds).toEqual([
      'agent-1',
      'agent-2',
    ]);

    expect(toggleAgentShowAll('u1', 'agent-1')).toBe(false);
    expect(readSidebarWorkspacePrefs('u1').expandedAllAgentIds).toEqual([
      'agent-2',
    ]);

    clearAgentShowAll('u1');
    expect(readSidebarWorkspacePrefs('u1').expandedAllAgentIds).toEqual([]);
  });

  test('sets, trims, updates, and resets custom emoji icons', () => {
    setWorkspaceCustomIcon('u1', 'web:dev', '  🛠️  ');
    expect(readSidebarWorkspacePrefs('u1').customIcons).toEqual({
      'web:dev': '🛠️',
    });

    setWorkspaceCustomIcon('u1', 'web:dev', '⚡');
    expect(readSidebarWorkspacePrefs('u1').customIcons).toEqual({
      'web:dev': '⚡',
    });

    setWorkspaceCustomIcon('u1', 'web:dev', null);
    expect(readSidebarWorkspacePrefs('u1').customIcons).toEqual({});

    setWorkspaceCustomIcon('u1', 'web:dev', '   ');
    expect(readSidebarWorkspacePrefs('u1').customIcons).toEqual({});
  });

  test('recovers safely from corrupted or malformed localStorage payloads', () => {
    const key = sidebarWorkspacePrefsKey('u1');
    localStorage.setItem(key, '{bad json');
    expect(readSidebarWorkspacePrefs('u1')).toEqual({
      archivedJids: [],
      expandedAllAgentIds: [],
      customIcons: {},
    });

    localStorage.setItem(
      key,
      JSON.stringify({
        archivedJids: ['web:a', 'web:a', '', 123],
        expandedAllAgentIds: ['ag-1', null],
        customIcons: { 'web:b': '🔥', 'web:empty': '  ', 'web:num': 42 },
      }),
    );
    expect(readSidebarWorkspacePrefs('u1')).toEqual({
      archivedJids: ['web:a'],
      expandedAllAgentIds: ['ag-1'],
      customIcons: { 'web:b': '🔥' },
    });

    clearSidebarWorkspacePrefs('u1');
    expect(localStorage.getItem(key)).toBeNull();
  });

  test('pure immutable helpers preserve referential identity on no-op', () => {
    const base = {
      archivedJids: ['web:a'],
      expandedAllAgentIds: ['ag-1'],
      customIcons: { 'web:a': '📦' },
    };
    expect(withArchivedWorkspace(base, 'web:a', true)).toBe(base);
    expect(withArchivedWorkspace(base, 'web:b', false)).toBe(base);
    expect(withAgentShowAll(base, 'ag-1', true)).toBe(base);
    expect(withWorkspaceCustomIcon(base, 'web:a', '📦')).toBe(base);
    expect(withoutAgentShowAll(base).expandedAllAgentIds).toEqual([]);
    expect(withoutAgentShowAll({ ...base, expandedAllAgentIds: [] })).toEqual({
      ...base,
      expandedAllAgentIds: [],
    });

    writeSidebarWorkspacePrefs('u2', base);
    expect(readSidebarWorkspacePrefs('u2')).toEqual(base);
  });
});
