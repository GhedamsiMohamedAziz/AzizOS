/**
 * The French vocabulary of the Workflows page, in one place.
 *
 * The engine's statuses and step types are English identifiers on the wire
 * (`succeeded`, `fan_out`, `catch_up`) because they are what the YAML, the
 * CLI and the journal all say. An operator reading the dashboard must not
 * have to learn them: everything on screen is translated HERE, once, so the
 * list, the run view and the sidebar cannot end up calling the same state two
 * different things.
 *
 * UNKNOWN VALUES ARE SHOWN, NOT HIDDEN. Every lookup falls back to the raw
 * identifier. A bundle in front of a newer server that grew a status must
 * print `waiting_for_something` rather than an empty cell — a blank badge is
 * how a real state becomes invisible.
 */

import type { StatusKind } from '@/lib/format';
import { cronText } from '@/lib/format';
import type { WorkflowTriggerView } from '@/api/types';

/**
 * The fictional agent workflow approvals are filed under.
 *
 * Spelled out rather than imported: `@aziz/core`'s `WORKFLOW_APPROVAL_AGENT`
 * is a Node package this browser bundle does not depend on, and the value is
 * part of the HTTP contract (`GET /api/approvals` answers it verbatim), not
 * an implementation detail either side may change alone.
 */
export const WORKFLOW_APPROVAL_AGENT = 'workflows:fleet';

/* ---------------------------------------------------------------- runs --- */

/** Where a run stands, in French. */
export const RUN_STATUS_LABELS: Record<string, string> = {
  pending: 'en attente',
  running: 'en cours',
  waiting: 'en attente d’un tiers',
  succeeded: 'réussi',
  failed: 'échoué',
  blocked: 'bloqué',
  cancelled: 'annulé',
  skipped: 'sauté',
};

export const RUN_STATUS_KIND: Record<string, StatusKind> = {
  pending: 'off',
  running: 'warn',
  waiting: 'warn',
  succeeded: 'ok',
  failed: 'fail',
  blocked: 'fail',
  cancelled: 'off',
  skipped: 'off',
};

/** A run in one of these will never move again — the page stops polling it. */
export const TERMINAL_RUN_STATUSES: readonly string[] = [
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
  'skipped',
];

export function isTerminalRun(status: string): boolean {
  return TERMINAL_RUN_STATUSES.includes(status);
}

/* --------------------------------------------------------------- steps --- */

export const STEP_STATUS_LABELS: Record<string, string> = {
  pending: 'en attente',
  ready: 'prête',
  running: 'en cours',
  waiting: 'en attente',
  succeeded: 'réussie',
  failed: 'échouée',
  skipped: 'sautée',
  cancelled: 'annulée',
};

export const STEP_STATUS_KIND: Record<string, StatusKind> = {
  pending: 'off',
  ready: 'off',
  running: 'warn',
  waiting: 'warn',
  succeeded: 'ok',
  failed: 'fail',
  skipped: 'off',
  cancelled: 'off',
};

/**
 * Colours for the DAG's nodes, as Tailwind classes.
 *
 * A SEPARATE table from the badge variants: a node is a filled rectangle in
 * an SVG, and a `<Badge variant="ok">`'s classes assume a rounded pill with
 * its own foreground. Sharing one table would mean one of the two surfaces
 * quietly rendering white-on-white.
 */
export const STEP_STATUS_NODE_CLASS: Record<string, string> = {
  pending: 'fill-muted stroke-border',
  ready: 'fill-muted stroke-border',
  running: 'fill-warn/25 stroke-warn',
  waiting: 'fill-warn/15 stroke-warn',
  succeeded: 'fill-ok/25 stroke-ok',
  failed: 'fill-destructive/25 stroke-destructive',
  skipped: 'fill-muted/50 stroke-border',
  cancelled: 'fill-muted/50 stroke-border',
};

export const STEP_TYPE_LABELS: Record<string, string> = {
  task: 'tâche',
  ask: 'question',
  approval: 'approbation',
  notify: 'notification',
  command: 'commande',
  branch: 'bifurcation',
  wait: 'attente',
  fan_out: 'questions en série',
};

/* ------------------------------------------------------------ triggers --- */

/** French names of the fleet events a workflow can react to. */
export const WORKFLOW_EVENT_LABELS: Record<string, string> = {
  'pr.merged': 'une PR est fusionnée',
  'pr.ci_failed': 'la CI d’une PR échoue',
  'task.done': 'une tâche est terminée',
  'task.blocked': 'une tâche est bloquée',
  'task.overdue': 'une tâche passe en retard',
  'task.unblocked': 'une tâche est débloquée',
  'mail.received': 'un mail arrive',
  'alert.critical': 'une alerte critique est levée',
  'budget.threshold': 'un seuil de budget est atteint',
  'host.stopped': 'un hôte s’arrête',
  'workflow.failed': 'un workflow échoue',
};

/**
 * One trigger, in French.
 *
 * A cron goes through `cronText`, which translates only the two shapes it can
 * translate without guessing and otherwise returns the expression verbatim —
 * so an operator with `0 8 1 * *` reads their own expression rather than a
 * confident mistranslation of it.
 */
export function triggerText(trigger: WorkflowTriggerView): string {
  if (trigger.kind === 'cron') {
    return cronText(trigger.cron);
  }
  if (trigger.kind === 'event') {
    const event = trigger.event ?? '';
    const base = WORKFLOW_EVENT_LABELS[event] ?? `événement ${event}`;
    const filters = Object.entries(trigger.filters ?? {});
    return filters.length === 0
      ? `Quand ${base}`
      : `Quand ${base} (${filters.map(([key, value]) => `${key} = ${value}`).join(', ')})`;
  }
  return 'Lancement manuel';
}

/** The same, for the `triggers: string[]` a lot-2 server answers. */
export function rawTriggerText(raw: string): string {
  if (raw === 'manual') return 'Lancement manuel';
  if (raw.startsWith('cron ')) return cronText(raw.slice('cron '.length));
  if (raw.startsWith('event ')) {
    const event = raw.slice('event '.length);
    return `Quand ${WORKFLOW_EVENT_LABELS[event] ?? `événement ${event}`}`;
  }
  return raw;
}

/* ----------------------------------------------------------- instants --- */

/**
 * `"dans 2 h 15"` from a future ISO-8601 instant.
 *
 * The mirror of `relativeAgo`, and deliberately NOT built on it: a next
 * passage is the one timestamp on this page that is in the FUTURE, and
 * "il y a -2h" is how a scheduled workflow reads as an overdue one.
 */
export function relativeUntil(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return 'imminent';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `dans ${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0 ? `dans ${String(hours)} h` : `dans ${String(hours)} h ${String(rest)}`;
  }
  const days = Math.round(hours / 24);
  return `dans ${String(days)} jour${days > 1 ? 's' : ''}`;
}

/** A duration in milliseconds between two instants, or `null` when unfinished. */
export function durationMs(from: string, to: string | null): number | null {
  if (to === null) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

/** The date and time of an instant, in the viewer's locale; `"—"` when absent. */
export function instantText(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : '—';
}
