// Adapted from Beautiful UI TaskPlan (https://www.beautifului.dev/r/task-rows-plan.json, MIT License)
// Modified for HappyClaw: semantic tokens, shimmer active step, and auto-fold to one line on completion.

import { memo, useEffect, useState } from 'react';
import { ChevronDown, ListChecks } from 'lucide-react';
import { ShimmerText } from '@/components/ui/bui/ShimmerText';
import { TaskStatusMark } from '@/components/ui/bui/TaskRows';
import { cn } from '@/lib/utils';

export interface TodoItem {
  id: string;
  content: string;
  status: string;
}

interface TodoProgressPanelProps {
  todos: TodoItem[];
}

/**
 * The agent's plan as a Beautiful UI TaskPlan card: shows live steps with
 * spinning rings + shimmering active item, then auto-folds to a single line
 * once all items complete (click to re-open and inspect).
 */
export const TodoProgressPanel = memo(function TodoProgressPanel({
  todos,
}: TodoProgressPanelProps) {
  const completed = todos.filter((t) => t.status === 'completed').length;
  const total = todos.length;
  const progress = total > 0 ? (completed / total) * 100 : 0;
  const allDone = total > 0 && completed === total;
  const planSignature = todos.map((t) => t.id).join('\u0000');

  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

  // Reset manual toggle whenever completion state flips or a new plan arrives
  // so every new plan starts open and auto-folds cleanly on completion.
  useEffect(() => {
    setManualExpanded(null);
  }, [allDone, planSignature]);

  const expanded = manualExpanded ?? !allDone;

  if (total === 0) return null;

  return (
    <div
      data-testid="todo-progress-panel"
      data-folded={String(!expanded)}
      className="mb-2 overflow-hidden rounded-xl border border-surface-border bg-surface-raised font-sans shadow-card"
    >
      <button
        type="button"
        data-testid="todo-progress-toggle"
        aria-expanded={expanded}
        onClick={() => setManualExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-caption text-muted-foreground transition-colors hover:bg-surface-hover/60 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none pointer-coarse:min-h-11"
      >
        {allDone ? (
          <TaskStatusMark status="completed" size={16} />
        ) : (
          <ListChecks className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="font-medium text-foreground">
          {allDone ? '计划已完成' : '计划'}
        </span>
        <span className="tabular-nums">
          {completed}/{total}
        </span>
        <div className="ml-auto flex items-center gap-2">
          <div className="h-1 w-20 overflow-hidden rounded-full bg-surface-selected sm:w-24">
            <div
              className={cn(
                'h-full rounded-full transition-[width] duration-300',
                allDone ? 'bg-success' : 'bg-primary',
              )}
              style={{ width: `${progress}%` }}
            />
          </div>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3.5 shrink-0 text-faint-foreground transition-transform duration-200',
              expanded && 'rotate-180',
            )}
          />
        </div>
      </button>

      {expanded && (
        <ul className="space-y-1.5 border-t border-surface-border/70 px-3 py-2.5">
          {todos.map((todo) => {
            const done = todo.status === 'completed';
            const active = todo.status === 'in_progress';
            const markStatus = done
              ? 'completed'
              : active
                ? 'running'
                : 'pending';
            return (
              <li
                key={todo.id}
                className="flex items-start gap-2 text-label leading-5"
              >
                <span className="mt-0.5 shrink-0">
                  <TaskStatusMark status={markStatus} size={16} />
                </span>
                <span
                  className={cn(
                    'min-w-0 break-words',
                    done &&
                      'text-muted-foreground line-through decoration-faint-foreground',
                    active && 'font-medium text-foreground',
                    !done && !active && 'text-muted-foreground',
                  )}
                >
                  <ShimmerText active={active}>{todo.content}</ShimmerText>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
});
