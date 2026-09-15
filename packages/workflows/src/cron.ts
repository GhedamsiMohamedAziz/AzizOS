/**
 * Cron and timezone arithmetic for workflow triggers.
 *
 * There is exactly ONE cron parser in this repository: `croner` (MIT, pinned
 * in `stack.lock.json`), already used by `RhythmScheduler`
 * (`packages/agent-host/src/scheduler.ts`) to fire an agent's
 * `rhythm.schedule`. A workflow's `triggers[].cron` accepts the same
 * expressions for the same reason — an operator who learned `'0 17 * * 5'`
 * for a rhythm must not have to learn a second dialect here — and adding a
 * second parser would be a second thing to keep correct across DST.
 *
 * Everything below is pure: it computes instants, it never schedules a timer.
 * The timers live in the supervisor (lot 2).
 */

import { Cron } from 'croner';

/** How many occurrences {@link missedRuns} will ever return for one window. */
export const MISSED_RUNS_CAP = 1000;

/** Whether `timezone` is an IANA zone this runtime's ICU data knows. */
export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `expression` is a cron pattern croner accepts, evaluated in
 * `timezone`. `paused: true` parses the pattern without starting a job, so
 * this costs nothing and leaves no timer behind.
 */
export function isValidCronExpression(expression: string, timezone: string): boolean {
  try {
    new Cron(expression, { timezone, paused: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The next instant `expression` fires in `timezone`, strictly after `from`.
 *
 * Returns `null` when the pattern has no future occurrence (croner allows a
 * one-shot pattern whose date is in the past).
 */
export function nextRun(
  expression: string,
  timezone: string,
  from: Date = new Date(),
): Date | null {
  const job = new Cron(expression, { timezone, paused: true });
  return job.nextRun(from);
}

/**
 * Every instant `expression` fired in `(lastSeen, now]`, oldest first —
 * what the `missed` policy is decided on after the supervisor was down.
 *
 * The list is capped at {@link MISSED_RUNS_CAP}: a machine that was off for a
 * year must not make a caller hold 500k dates in memory to decide it will run
 * at most one catch-up (plan §6: `catch_up` executes ONCE, never N times).
 */
export function missedRuns(
  expression: string,
  timezone: string,
  lastSeen: Date,
  now: Date,
): Date[] {
  if (now.getTime() <= lastSeen.getTime()) {
    return [];
  }
  const job = new Cron(expression, { timezone, paused: true });
  const out: Date[] = [];
  let cursor = lastSeen;
  for (let i = 0; i < MISSED_RUNS_CAP; i += 1) {
    const next = job.nextRun(cursor);
    if (next === null || next.getTime() > now.getTime()) {
      return out;
    }
    out.push(next);
    cursor = next;
  }
  return out;
}
