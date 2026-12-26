// Adapted from Beautiful UI (https://www.beautifului.dev/r/shimmer.json, MIT License)
// Modified for HappyClaw: semantic currentColor shimmer with zero layout shift on settle.

import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Text that sweeps with a subtle shimmer while active and settles cleanly
 * without changing font metrics or layout width.
 */
export function ShimmerText({
  active = true,
  children,
  className,
}: {
  active?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span className={cn(active && 'bui-shimmer-text', className)}>
      {children}
    </span>
  );
}
