/**
 * Constants and pure helpers the engine and its collaborators share
 * (ADR-0019, plan M6). Split out of `engine.ts` with no change.
 */

import { type WorkflowStep } from './schema.js';
import { type RunStatus } from './state.js';

import type { NormalisedEvent } from './engine-ports.js';

/**
 * The engine ticks at the supervisor's interval, or every 30 s, whichever is
 * SHORTER (plan lot 2, point 2). A supervisor configured with a five-minute
 * interval would otherwise make a `wait: 30s` mean five minutes.
 */
export const MAX_TICK_INTERVAL_MS = 30_000;

/** Consecutive failed runs of one workflow that open its circuit (plan lot 2, point 5). */
export const CIRCUIT_FAILURE_THRESHOLD = 3;

/**
 * Step types the engine executes. Every declared type, since lot 3: nothing
 * a definition may validate is refused at run time any more.
 */
export const SUPPORTED_STEP_TYPES: readonly WorkflowStep['type'][] = [
  'command',
  'task',
  'wait',
  'branch',
  'ask',
  'approval',
  'notify',
  'fan_out',
];

/**
 * How long a `notify` may hold the tick while the agent's host relays it.
 *
 * A `notify` is a synchronous relay through the host socket, so the engine
 * waits for it — but never for longer than this, because a host that applies
 * `mail.send_policy: ask` holds the frame open until a HUMAN answers, and a
 * supervisor must not stop ticking for half an hour because a mail is waiting
 * on someone's screen. The step's own `timeout` overrides it.
 */
export const NOTIFY_DEFAULT_TIMEOUT_MS = 120_000;

/** Company task statuses that end a `task` step, and how. */
export const TASK_DONE_STATUSES = new Set(['done']);
export const TASK_FAILED_STATUSES = new Set(['blocked', 'cancelled']);

export const STATE_LAST_SEEN = 'cron.last_seen';
export const STATE_SUSPENDED_MS = 'run.suspended_ms';
export const STATE_SUSPENDED_SINCE = 'run.suspended_since';
/** Set once an `ask` has spent its ONE re-ask on a schema violation. */
export const STATE_ASK_SCHEMA_RETRY = 'ask.schema_retry';

/**
 * Where a `notify` step's outcome is parked while the tick moves on (threat
 * model M7). Keyed by run/step/attempt in `engine_state`, so the tick that
 * reads it is not the tick that started the send.
 */
export const STATE_NOTIFY_OUTCOME = 'notify.outcome';

/** When the retention sweep last ran (threat model M8). */
export const STATE_LAST_PURGE = 'runs.last_purge';

/** How often the retention sweep runs: once a day. */
export const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Run statuses the engine still has work to do on. */
export const LIVE_RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'pending',
  'running',
  'waiting_approval',
  'waiting_event',
  'waiting_agent',
  'suspended',
];

// ---------------------------------------------------------------------------
// Results the CLI and the dashboard read
// ---------------------------------------------------------------------------

/** What one {@link WorkflowEngine.tick} did, for tests and `--verbose` operators. */

/**
 * Milliseconds between an ISO instant and `now`, never negative.
 *
 * The clamp is not cosmetic. The tick samples `now` ONCE at its start and
 * carries it through; the store stamps `updated_at` with its own clock as it
 * writes. A step that is created and finished inside the same tick therefore
 * has an `updated_at` LATER than the tick's `now`, and the subtraction went
 * negative — a duration in the journal that no operator could interpret. The
 * honest floor for "finished before my clock says it started" is zero.
 */
export function elapsedMs(since: string, now: Date): number {
  const start = new Date(since).getTime();
  if (!Number.isFinite(start)) return 0;
  return Math.max(0, now.getTime() - start);
}

export function parseJsonObject(raw: string | null): Record<string, unknown> {
  if (raw === null) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function parseJsonValue(raw: string | null): unknown {
  if (raw === null) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether the event's payload satisfies every declared equality filter. */
export function eventMatchesFilters(
  event: NormalisedEvent,
  filters: Readonly<Record<string, string>> | undefined,
): boolean {
  if (filters === undefined) {
    return true;
  }
  for (const [key, expected] of Object.entries(filters)) {
    const actual = key === 'agent' ? event.agent : event.data[key];
    // Filters are equality on SCALARS. An object or an array never matches:
    // `{repo: 'heal/aziz'}` compared against a nested payload would silently
    // become '[object Object]' and match everything, which is worse than
    // matching nothing.
    if (typeof actual !== 'string' && typeof actual !== 'number' && typeof actual !== 'boolean') {
      return false;
    }
    if (String(actual) !== expected) {
      return false;
    }
  }
  return true;
}

/** The `${{ }}` fields of one step, keyed by the name the operator wrote. */
export function templatedFieldsOf(step: WorkflowStep): Record<string, string> {
  switch (step.type) {
    case 'task':
      return { title: step.title, description: step.description };
    case 'ask':
      return { prompt: step.prompt };
    case 'approval':
      return { summary: step.summary, body: step.body };
    case 'notify': {
      const fields: Record<string, string> = {};
      if (step.mail !== undefined) {
        fields['mail.to'] = step.mail.to;
        fields['mail.subject'] = step.mail.subject;
        fields['mail.body'] = step.mail.body;
      }
      if (step.slack !== undefined) {
        fields['slack.channel'] = step.slack.channel;
        fields['slack.text'] = step.slack.text;
      }
      return fields;
    }
    case 'fan_out':
      return { for_each: step.for_each, prompt: step.prompt };
    case 'command':
      return { run: step.run };
    case 'wait':
    case 'branch':
      return {};
  }
}
