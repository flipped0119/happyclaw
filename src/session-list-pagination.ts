/**
 * Shared query parsing for paged session lists: `GET /api/groups/:jid/agents`
 * (`limit` / `offset`) and the bundled `GET /api/groups?include_sessions=1`
 * (`sessions_limit`). Both cut the same order (`sortSessionsForList`).
 */
export const DEFAULT_SESSIONS_PAGE_LIMIT = 50;
export const MAX_SESSIONS_PAGE_LIMIT = 200;

export function parseClampedInt(
  raw: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!/^[+-]?\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * A page size query value: `null` when absent or empty (no paging);
 * a non-integer falls back to the default page size; clamped to 1..200.
 */
export function parseSessionPageLimit(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === '') return null;
  return parseClampedInt(
    trimmed,
    DEFAULT_SESSIONS_PAGE_LIMIT,
    1,
    MAX_SESSIONS_PAGE_LIMIT,
  );
}
