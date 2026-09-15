/**
 * The three states every data surface in this dashboard must handle: loading,
 * empty, and error. Centralised so a new panel cannot quietly forget one.
 */
import { AlertTriangle, Inbox } from 'lucide-react';

import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

/** Stacked skeleton rows, sized for a table or a list. */
export function LoadingRows({
  rows = 4,
  className,
}: {
  rows?: number;
  className?: string;
}): JSX.Element {
  return (
    <div className={cn('space-y-2', className)} aria-busy="true" aria-live="polite">
      <span className="sr-only">Chargement…</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-9 w-full" />
      ))}
    </div>
  );
}

export function EmptyState({ message }: { message: string }): JSX.Element {
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 text-muted-foreground">
      <Inbox className="h-6 w-6" aria-hidden="true" />
      <p className="text-sm">{message}</p>
    </div>
  );
}

export function ErrorState({ error, label }: { error: unknown; label: string }): JSX.Element {
  const detail = error instanceof Error ? error.message : String(error);
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
      <div className="min-w-0">
        <p className="font-medium">{label}</p>
        <p className="text-muted-foreground break-words">{detail}</p>
      </div>
    </div>
  );
}

/**
 * `loading -> error -> empty -> content`, in that order, for one query.
 *
 * Passing the query's own `isLoading` / `error` / `data` keeps every panel's
 * state machine identical instead of each one re-deriving it.
 *
 * PASS `isPending` TOO WHERE THE ANSWER MATTERS. React Query defines
 * `isLoading` as `isPending && isFetching`, so a query that is pending but not
 * currently fetching -- disabled behind an `enabled` flag, or paused because
 * the browser is offline -- reports `isLoading: false` with `data: undefined`.
 * Without `isPending` this component then claims the resource is EMPTY, which
 * is a different and false statement: nothing was ever fetched. On an editor
 * that reads as "no persona exists" and the textarea never renders at all.
 */
export function QueryState<T>({
  isLoading,
  isPending,
  error,
  data,
  errorLabel,
  emptyMessage,
  isEmpty,
  rows,
  children,
}: {
  isLoading: boolean;
  isPending?: boolean;
  error: unknown;
  data: T | undefined;
  errorLabel: string;
  emptyMessage: string;
  isEmpty?: (data: T) => boolean;
  rows?: number;
  children: (data: T) => JSX.Element;
}): JSX.Element {
  if (isLoading) return <LoadingRows {...(rows !== undefined ? { rows } : {})} />;
  if (error) return <ErrorState error={error} label={errorLabel} />;
  // Still waiting for a first answer: a skeleton, not a claim of emptiness.
  if (isPending === true && data === undefined) {
    return <LoadingRows {...(rows !== undefined ? { rows } : {})} />;
  }
  if (data === undefined) return <EmptyState message={emptyMessage} />;
  if (isEmpty?.(data) === true) return <EmptyState message={emptyMessage} />;
  return children(data);
}
