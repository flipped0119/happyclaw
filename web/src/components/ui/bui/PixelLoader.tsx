// Adapted from Beautiful UI (https://www.beautifului.dev/r/loading-state.json, MIT License)
// Modified for HappyClaw: inherits currentColor and follows HappyClaw's reduced-motion rules.

import { cn } from '@/lib/utils';

export type PixelLoaderVariant = 'drive' | 'dots' | 'orbit';

const CHEVRON_DELAYS: readonly (number | null)[] = Array.from(
  { length: 9 },
  (_, index) => {
    const row = Math.floor(index / 3);
    const col = index % 3;
    return (col + Math.abs(row - 1)) * 90;
  },
);

const ORBIT_ORDER = [0, 1, 2, 5, 8, 7, 6, 3];
const ORBIT_DELAYS: readonly (number | null)[] = Array.from(
  { length: 9 },
  (_, index) => {
    const pos = ORBIT_ORDER.indexOf(index);
    return pos === -1 ? null : pos * 110;
  },
);

const PATTERNS: Record<
  PixelLoaderVariant,
  { delays: readonly (number | null)[]; durationMs: number; round: boolean }
> = {
  drive: { delays: CHEVRON_DELAYS, durationMs: 650, round: false },
  dots: { delays: CHEVRON_DELAYS, durationMs: 650, round: true },
  orbit: { delays: ORBIT_DELAYS, durationMs: 950, round: false },
};

/**
 * 3x3 pixel-grid wavefront loader (Beautiful UI LoadingState).
 * Uses `currentColor` so it tracks HappyClaw's active theme & status accents.
 */
export function PixelLoader({
  variant = 'drive',
  paused = false,
  className,
}: {
  variant?: PixelLoaderVariant;
  paused?: boolean;
  className?: string;
}) {
  const { delays, durationMs, round } = PATTERNS[variant];
  return (
    <span
      aria-hidden="true"
      data-bui-pixel-loader={variant}
      className={cn(
        'grid shrink-0 grid-cols-[repeat(3,3.5px)] gap-[1.5px]',
        className,
      )}
    >
      {delays.map((delay, index) => (
        <span
          key={index}
          className={cn(
            delay !== null && 'bui-pixel-cell',
            'size-[3.5px] bg-current',
            round ? 'rounded-full' : 'rounded-[1px]',
          )}
          style={{
            opacity: delay === null ? 0.08 : paused ? 0.45 : 0.16,
            animation:
              delay === null || paused
                ? 'none'
                : `bui-pixel-on ${durationMs}ms ease-in-out ${delay}ms infinite`,
          }}
        />
      ))}
    </span>
  );
}
