/**
 * The rules of the company OS that need no database: status transitions,
 * the agent priority ceiling, identifiers, UTC windows and input validation.
 * Split out of `company.ts` (ADR-0019, plan M6) with no change.
 */

import { randomUUID } from 'node:crypto';

import { CompanyValidationError, type TaskStatus } from './company-types.js';

export const SETTLED_TASK_STATUSES: readonly TaskStatus[] = ['done', 'cancelled'];

/**
 * Allowed task transitions: the straight line backlog -> done, plus `blocked`
 * from any active state and back to `ready` when the blocker is gone.
 * `cancelled` is deliberately NOT reachable through this table: it is a
 * terminal status any non-terminal task can be moved to (humans only), via
 * {@link Company.cancelTask} rather than {@link Company.updateTaskStatus} --
 * see that method's doc for why.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ['ready', 'blocked'],
  ready: ['in_progress', 'blocked'],
  in_progress: ['review', 'blocked'],
  review: ['done', 'blocked'],
  done: [],
  blocked: ['ready'],
  cancelled: [],
};

/**
 * Highest `priority` an AGENT may give a task it creates for itself.
 *
 * `AutonomyLoop.selectCandidate` orders company work by descending priority,
 * so priority is scheduling power. Humans have the full integer range; an
 * agent is capped so its self-created work can slot in among a human's
 * backlog but can never jump ahead of a human's urgent items. 50 is a
 * deliberate midpoint: high enough that "I noticed this is broken" outranks
 * routine backlog, low enough that a human always has headroom above it.
 */
export const AGENT_MAX_TASK_PRIORITY = 50;

/** Short, nanoid-like identifier: a prefix plus 12 hex characters. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Start of the UTC calendar day containing `at`, as an ISO-8601 string. */
export function startOfUtcDay(at: Date): string {
  return `${at.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/** Start of the UTC calendar month containing `at`, as an ISO-8601 string. */
export function startOfUtcMonth(at: Date): string {
  return `${at.toISOString().slice(0, 7)}-01T00:00:00.000Z`;
}

export function requireNonEmpty(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new CompanyValidationError(`${field} must not be empty`);
  }
  return trimmed;
}

/**
 * Normalise a caller-supplied deadline to ISO-8601 UTC.
 *
 * Accepts anything `Date` parses (`2026-09-30`, `2026-09-30T17:00:00+02:00`,
 * a full ISO instant) and stores the ONE canonical form, so `due_at < ?`
 * comparisons in SQL are string comparisons that mean what they look like.
 * A bare date lands at midnight UTC, which is what "due on the 30th" means to
 * everything downstream (the board's badge, the overdue sweep, the timeline).
 */
export function requireIsoDate(value: string, field: string): string {
  const trimmed = requireNonEmpty(value, field);
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new CompanyValidationError(`${field} must be an ISO-8601 date, got "${trimmed}"`);
  }
  return parsed.toISOString();
}

export function requirePositiveAmount(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new CompanyValidationError(`${field} must be a finite number >= 0, got ${String(value)}`);
  }
  return value;
}
