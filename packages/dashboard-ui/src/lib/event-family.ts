/**
 * Classifying an event by FAMILY (what it is about) and by SEVERITY (how it
 * should read at a glance).
 *
 * PORTED FROM `packages/web/src/page.ts` (`TIMELINE_TYPE_FAMILY`,
 * `TIMELINE_FAMILY_LABELS`, `WATCH_KIND_FAIL_RE` / `WATCH_KIND_WARN_RE`).
 * The severity side is deliberately a HEURISTIC on the type string: the wire
 * carries no severity enum for watch events, and inventing one client-side
 * would be a lie about data we do not have.
 */

export type EventFamily =
  'session' | 'approval' | 'budget' | 'policy' | 'host' | 'company' | 'other';

export const EVENT_FAMILIES: readonly EventFamily[] = [
  'session',
  'approval',
  'budget',
  'policy',
  'host',
  'company',
  'other',
];

export const EVENT_FAMILY_LABELS: Record<EventFamily, string> = {
  session: 'session',
  approval: 'approbation',
  budget: 'budget',
  policy: 'politique',
  host: 'hôte',
  company: 'entreprise',
  other: 'autre',
};

const TYPE_FAMILY: Readonly<Record<string, EventFamily>> = {
  'session.start': 'session',
  'session.done': 'session',
  'session.failed': 'session',
  'session.rate_limited': 'session',
  'approval.requested': 'approval',
  'approval.granted': 'approval',
  'approval.denied': 'approval',
  'approval.expired': 'approval',
  'budget.exceeded': 'budget',
  'policy.violation.detected': 'policy',
  'host.started': 'host',
  'host.stopped': 'host',
  'agent.suspended': 'host',
  'agent.resumed': 'host',
  'company.task.status': 'company',
  'task.circuit_opened': 'other',
  'skill.acquired': 'other',
  'journal.rotated': 'other',
};

export function eventFamily(type: string): EventFamily {
  return TYPE_FAMILY[type] ?? 'other';
}

/** Severity bucket used for the timeline dot's colour. */
export type EventSeverity = 'ok' | 'warn' | 'fail';

const FAIL_RE = /fail|error|denied|exceeded|broken|stop/i;
const WARN_RE = /warn|ask|pending|retry/i;

export function eventSeverity(type: string): EventSeverity {
  if (FAIL_RE.test(type)) return 'fail';
  if (WARN_RE.test(type)) return 'warn';
  return 'ok';
}
