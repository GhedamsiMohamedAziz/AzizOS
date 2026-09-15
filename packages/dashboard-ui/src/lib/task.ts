/**
 * The company task board's REAL transition graph.
 *
 * `POST /api/admin/company/task-status` is CAS-guarded by `Company`'s own
 * state machine: a task is always born in `backlog`, moves forward one step
 * at a time, and `blocked` is entered from wherever it is and left towards
 * `ready`. There is no "create directly into status X" route, so a task
 * created from a column other than "backlog" has to be WALKED there, one
 * legal hop at a time — exactly what the legacy page did
 * (`createTaskAndAdvance`), and exactly what {@link statusHopsTo} returns.
 */

/** The five columns a task can be CREATED into (`done` is only ever reached by working). */
export const KANBAN_COLUMNS = ['backlog', 'ready', 'in_progress', 'review', 'blocked'] as const;

export type KanbanColumn = (typeof KANBAN_COLUMNS)[number];

/**
 * The columns the board RENDERS, finished work included.
 *
 * `done` used to be omitted because `GET /api/company` returned only open
 * tasks, which made a done column permanently empty. The endpoint now serves
 * the most recent finished tasks under `?include=done`, so the board shows
 * them instead of explaining their absence in a footnote.
 */
export const BOARD_COLUMNS = [...KANBAN_COLUMNS, 'done'] as const;

/** Next status for the card's "Avancer →"; `blocked` has none (only "Débloquer"). */
export const TASK_FORWARD_STATUS: Readonly<Record<string, string | undefined>> = {
  backlog: 'ready',
  ready: 'in_progress',
  in_progress: 'review',
  review: 'done',
};

/** Where "Débloquer" sends a blocked task. */
export const TASK_UNBLOCK_TARGET = 'ready';

/** The linear part of the graph, from creation to completion. */
const LINEAR_ORDER = ['backlog', 'ready', 'in_progress', 'review', 'done'] as const;

/**
 * The hops a freshly created task (always `backlog`) must take to reach
 * `target`, in order. Empty when it is already there.
 *
 * `blocked` is a single direct hop — it is reachable from any status — while
 * every other target walks the linear chain, because that is the only path
 * `Company.updateTaskStatus` accepts.
 */
export function statusHopsTo(target: string): string[] {
  if (target === 'backlog') return [];
  if (target === 'blocked') return ['blocked'];
  const targetIndex = LINEAR_ORDER.indexOf(target as (typeof LINEAR_ORDER)[number]);
  if (targetIndex < 1) return [];
  return LINEAR_ORDER.slice(1, targetIndex + 1);
}

/* ------------------------------------------------ deadlines (§1) -------- */

/**
 * How urgent a task's deadline is, right now.
 *
 * Four states and no more, because the card has room for one badge: no
 * deadline at all, already late, due within {@link DUE_SOON_DAYS}, or far
 * enough away to say nothing about.
 */
export type DueState = 'none' | 'overdue' | 'soon' | 'later';

/** How many days ahead counts as « bientôt » — two, per the lot's brief. */
export const DUE_SOON_DAYS = 2;

/** Classify a deadline against `now`. `null`/unparseable is `'none'`. */
export function dueState(dueAt: string | null | undefined, now: number = Date.now()): DueState {
  if (!dueAt) return 'none';
  const at = new Date(dueAt).getTime();
  if (!Number.isFinite(at)) return 'none';
  if (at < now) return 'overdue';
  return at - now <= DUE_SOON_DAYS * 24 * 60 * 60 * 1000 ? 'soon' : 'later';
}

/**
 * The badge text for a deadline: « en retard », « échéance dans 2 j », or the
 * plain date once it is far enough away to be information rather than a
 * warning.
 */
export function dueLabel(dueAt: string | null | undefined, now: number = Date.now()): string {
  const state = dueState(dueAt, now);
  if (state === 'none' || !dueAt) return '';
  if (state === 'overdue') return 'en retard';
  const days = Math.ceil((new Date(dueAt).getTime() - now) / (24 * 60 * 60 * 1000));
  if (state === 'soon') {
    return days <= 1 ? 'échéance demain' : `échéance dans ${String(days)} j`;
  }
  return `échéance ${dueAt.slice(0, 10)}`;
}

/**
 * Order two tasks inside a column: the nearest deadline first, tasks WITHOUT
 * a deadline last, then the higher priority, then the id so the order is
 * stable across polls.
 *
 * A task with a deadline outranks one without on purpose: a column sorted by
 * priority alone hides the very thing a deadline exists to surface, and a
 * task nobody dated is a task nobody committed to a date on.
 */
export function compareByDue(
  a: { dueAt: string | null; priority: number; id: string },
  b: { dueAt: string | null; priority: number; id: string },
): number {
  if (a.dueAt !== b.dueAt) {
    if (a.dueAt === null) return 1;
    if (b.dueAt === null) return -1;
    const byDue = a.dueAt.localeCompare(b.dueAt);
    if (byDue !== 0) return byDue;
  }
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.id.localeCompare(b.id);
}
