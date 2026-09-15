/**
 * Shared French formatters, ported verbatim in behaviour from the legacy
 * `packages/web/src/page.ts` (`ageText`, `relativeAgo`, `usdText`, `shortId`,
 * `numOr`, `TASK_STATUS_LABELS`, `TASK_STATUS_KIND`), so an operator reads
 * exactly the same wording the CLI-era dashboard produced.
 */

/** `v` when it is a finite number, `fallback` otherwise. */
export function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** `"1.23 $"` — two decimals, French spacing (space before the sign). */
export function usdText(v: unknown): string {
  return `${numOr(v, 0).toFixed(2)} $`;
}

/**
 * A value rendered as text without ever producing `"[object Object]"`.
 *
 * Event payloads are `unknown` by construction (they come from a truncated
 * `JSON.stringify` the server produced), so a field that should be a scalar
 * can legitimately arrive as an object; JSON is more honest than `String()`
 * there.
 */
export function scalarText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '—';
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try {
    return JSON.stringify(v) ?? '—';
  } catch {
    return '—';
  }
}

/** Long opaque ids are shown head-only: `"a1b2c3d4…"`. */
export function shortId(v: unknown): string {
  if (typeof v !== 'string') return scalarText(v);
  return v.length > 8 ? `${v.slice(0, 8)}…` : v;
}

/** A duration as `"12s"` / `"4min"` / `"3h"`; `"—"` for an absent value. */
export function ageText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)}min`;
  const h = Math.round(m / 60);
  return `${String(h)}h`;
}

/** `"il y a 4min"` from an ISO-8601 timestamp; `"—"` when absent or unparseable. */
export function relativeAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '—';
  return `il y a ${ageText(Math.max(0, ms))}`;
}

/** Weekday names indexed by cron day-of-week (`0` and `7` are both Sunday). */
const CRON_WEEKDAYS = [
  'dimanche',
  'lundi',
  'mardi',
  'mercredi',
  'jeudi',
  'vendredi',
  'samedi',
] as const;

/** A cron field holding a single number within `[min, max]`, else `null`. */
function cronNumber(field: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(field)) return null;
  const n = Number(field);
  return n >= min && n <= max ? n : null;
}

/**
 * A simple 5-field cron rendered in French: `"0 3 * * *"` reads
 * `"Tous les jours à 03:00"`, `"30 8 * * 1"` reads `"Tous les lundis à 08:30"`.
 *
 * Only the two shapes an agent's `nightlyRetro` can actually take are
 * translated -- a fixed time every day, or a fixed time on one weekday.
 * Anything else (ranges, steps, lists, day-of-month) falls back to the raw
 * expression rather than risking a wrong reading of an operator's schedule.
 */
export function cronText(expr: string | null | undefined): string {
  if (!expr) return '—';
  const raw = expr.trim();
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) return raw;
  const [minuteField, hourField, domField, monthField, dowField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minute = cronNumber(minuteField, 0, 59);
  const hour = cronNumber(hourField, 0, 23);
  if (minute === null || hour === null) return raw;
  if (domField !== '*' || monthField !== '*') return raw;
  const at = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  if (dowField === '*') return `Tous les jours à ${at}`;
  const dow = cronNumber(dowField, 0, 7);
  if (dow === null) return raw;
  return `Tous les ${CRON_WEEKDAYS[dow % 7] ?? ''}s à ${at}`;
}

/** Company task statuses, in French. */
export const TASK_STATUS_LABELS: Record<string, string> = {
  backlog: 'backlog',
  ready: 'prête',
  in_progress: 'en cours',
  review: 'en revue',
  blocked: 'bloquée',
  done: 'terminée',
};

/** Semantic colour bucket for a task status. */
export type StatusKind = 'ok' | 'warn' | 'fail' | 'off';

export const TASK_STATUS_KIND: Record<string, StatusKind> = {
  backlog: 'off',
  ready: 'ok',
  in_progress: 'warn',
  review: 'warn',
  blocked: 'fail',
  done: 'ok',
};
