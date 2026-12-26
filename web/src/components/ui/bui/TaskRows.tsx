// Adapted from Beautiful UI (https://www.beautifului.dev/r/task-rows.json, MIT License)
// Modified for HappyClaw: driven by live task state, mapped strictly onto HappyClaw's
// 3-theme x light/dark CSS variables, with accessible collapsible detail disclosure.

import type { ReactNode } from 'react';
import { AlertCircle, Check, ChevronDown, Square, X } from 'lucide-react';
import { cn } from '@/lib/utils';

export type TaskRowStatus =
  | 'running'
  | 'attention'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'pending';

/**
 * Leading 22px status mark following Beautiful UI TaskRows:
 * - running: thin spinning arc around an optional compact index/glyph
 * - attention: warning circle (fail-visible)
 * - completed: pop-in green check circle
 * - failed: pop-in red X circle
 * - stopped / pending: quiet neutral ring
 */
export function TaskStatusMark({
  status,
  badgeText,
  icon,
  size = 24,
}: {
  status: TaskRowStatus;
  badgeText?: string | number;
  icon?: ReactNode;
  size?: number;
}) {
  if (status === 'completed') {
    return (
      <span
        aria-hidden="true"
        data-bui-status="completed"
        className="flex shrink-0 items-center justify-center rounded-full bg-success-bg text-success ring-1 ring-success/25"
        style={{
          width: size,
          height: size,
          animation: 'bui-pop-in 260ms cubic-bezier(0.23,1,0.32,1) both',
        }}
      >
        <Check className="size-3" strokeWidth={3} />
      </span>
    );
  }

  if (status === 'failed') {
    return (
      <span
        aria-hidden="true"
        data-bui-status="failed"
        className="flex shrink-0 items-center justify-center rounded-full bg-error-bg text-error ring-1 ring-error/25"
        style={{
          width: size,
          height: size,
          animation: 'bui-pop-in 260ms cubic-bezier(0.23,1,0.32,1) both',
        }}
      >
        <X className="size-3" strokeWidth={3} />
      </span>
    );
  }

  if (status === 'attention') {
    return (
      <span
        aria-hidden="true"
        data-bui-status="attention"
        className="flex shrink-0 items-center justify-center rounded-full bg-warning-bg text-warning ring-1 ring-warning/25"
        style={{
          width: size,
          height: size,
          animation: 'bui-pop-in 260ms cubic-bezier(0.23,1,0.32,1) both',
        }}
      >
        <AlertCircle className="size-3" strokeWidth={2.75} />
      </span>
    );
  }

  if (status === 'stopped') {
    return (
      <span
        aria-hidden="true"
        data-bui-status="stopped"
        className="flex shrink-0 items-center justify-center rounded-full bg-surface-selected text-muted-foreground ring-1 ring-surface-border"
        style={{ width: size, height: size }}
      >
        <Square className="size-2.5 fill-current" />
      </span>
    );
  }

  const stroke = 2;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const isRunning = status === 'running';

  return (
    <span
      aria-hidden="true"
      data-bui-status={status}
      className="relative inline-flex shrink-0 items-center justify-center"
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        className={cn(
          'absolute inset-0',
          isRunning && 'animate-spin motion-reduce:animate-none',
        )}
        style={isRunning ? { animationDuration: '1.1s' } : undefined}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--surface-border)"
          strokeWidth={stroke}
        />
        {isRunning && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--primary-text, var(--primary))"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${circumference * 0.28} ${circumference * 0.72}`}
          />
        )}
      </svg>
      <span
        className={cn(
          'relative flex items-center justify-center font-semibold tabular-nums text-muted-foreground',
          badgeText !== undefined && String(badgeText).length >= 3
            ? 'text-[8.5px] tracking-tighter'
            : 'text-[10px]',
        )}
      >
        {icon ?? badgeText}
      </span>
    </span>
  );
}

export type TaskPillTone = 'success' | 'warning' | 'error' | 'neutral';

const PILL_TONE_CLASS: Record<TaskPillTone, string> = {
  success: 'bg-success-bg text-success',
  warning: 'bg-warning-bg text-warning',
  error: 'bg-error-bg text-error',
  neutral: 'bg-surface-selected text-muted-foreground',
};

/** Compact semantic status pill used sparingly on non-running states. */
export function TaskPill({
  tone,
  children,
  className,
}: {
  tone: TaskPillTone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-micro font-medium whitespace-nowrap',
        PILL_TONE_CLASS[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

/** Bordered grouped card container for stacked TaskRowItem rows. */
export function TaskRowList({
  children,
  className,
  role = 'list',
  'aria-label': ariaLabel,
}: {
  children: ReactNode;
  className?: string;
  role?: string;
  'aria-label'?: string;
}) {
  return (
    <div
      role={role}
      aria-label={ariaLabel}
      data-slot="bui-task-list"
      className={cn(
        'divide-y divide-surface-border overflow-hidden rounded-xl bg-surface-raised ring-1 ring-surface-border shadow-card',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Single dense task row with leading status mark, title, optional inline meta /
 * pills / right actions, and optional expandable detail region.
 */
export function TaskRowItem({
  status,
  badgeText,
  leadingIcon,
  title,
  subtitle,
  subtitleTitle,
  meta,
  pills,
  actions,
  detail,
  expanded = false,
  onToggle,
  onSelect,
  className,
  ...rest
}: {
  status: TaskRowStatus;
  badgeText?: string | number;
  leadingIcon?: ReactNode;
  title: ReactNode;
  subtitle?: ReactNode;
  subtitleTitle?: string;
  meta?: ReactNode;
  pills?: ReactNode;
  actions?: ReactNode;
  detail?: ReactNode;
  expanded?: boolean;
  onToggle?: () => void;
  onSelect?: () => void;
  className?: string;
  [dataAttr: `data-${string}`]: string | number | boolean | undefined;
}) {
  const expandable = Boolean(detail && onToggle);
  const clickable = expandable || Boolean(onSelect);

  const handleRowClick = () => {
    if (expandable) {
      onToggle?.();
    } else if (onSelect) {
      onSelect();
    }
  };

  return (
    <div
      role="listitem"
      data-slot="bui-task-row"
      data-expanded={expandable ? String(expanded) : undefined}
      className={cn(
        'transition-colors duration-150',
        clickable && 'hover:bg-surface-hover/70',
        className,
      )}
      {...rest}
    >
      <div className="flex min-h-10 items-center gap-2.5 px-3 py-2 pointer-coarse:min-h-11 pointer-coarse:py-1">
        {clickable ? (
          <button
            type="button"
            onClick={handleRowClick}
            aria-expanded={expandable ? expanded : undefined}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <TaskStatusMark
              status={status}
              badgeText={badgeText}
              icon={leadingIcon}
            />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-label font-medium text-foreground">
                  {title}
                </span>
                {pills}
              </div>
              {subtitle && (
                <div
                  title={subtitleTitle}
                  className="mt-0.5 truncate text-caption text-muted-foreground"
                >
                  {subtitle}
                </div>
              )}
            </div>
            {meta && (
              <span className="shrink-0 text-micro text-faint-foreground tabular-nums">
                {meta}
              </span>
            )}
            {expandable && (
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  'size-3.5 shrink-0 text-faint-foreground transition-transform duration-200',
                  expanded && 'rotate-180 text-muted-foreground',
                )}
              />
            )}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <TaskStatusMark
              status={status}
              badgeText={badgeText}
              icon={leadingIcon}
            />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-label font-medium text-foreground">
                  {title}
                </span>
                {pills}
              </div>
              {subtitle && (
                <div
                  title={subtitleTitle}
                  className="mt-0.5 truncate text-caption text-muted-foreground"
                >
                  {subtitle}
                </div>
              )}
            </div>
            {meta && (
              <span className="shrink-0 text-micro text-faint-foreground tabular-nums">
                {meta}
              </span>
            )}
          </div>
        )}
        {actions && (
          <div className="flex shrink-0 items-center gap-0.5">{actions}</div>
        )}
      </div>

      {detail && (
        <div
          aria-hidden={!expanded || undefined}
          inert={!expanded}
          className={cn(
            'grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
            expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
          )}
        >
          <div className="overflow-hidden">
            <div className="border-t border-surface-border/70 bg-background/40 px-3 py-2 pl-11 text-caption text-muted-foreground">
              {detail}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
