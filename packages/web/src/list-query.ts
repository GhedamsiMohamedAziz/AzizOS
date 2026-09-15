/**
 * The paging / filtering / export vocabulary shared by every LIST route of
 * the dashboard (lot « P2/P3 » §2): Activité (fils + recherche), Journal de
 * Supervision, historique des Approbations.
 *
 * It exists so the four routes cannot drift: one parser for
 * `offset`/`limit`/`since`/`until`, one definition of what `truncated` means,
 * and one renderer per export format. A route that invents its own `limit`
 * clamp or its own CSV quoting is a route that will disagree with the next
 * one, and an operator comparing two exports has no way to tell which of them
 * lied.
 *
 * WHAT `truncated` MEANS, everywhere: "you are not seeing everything", for
 * ANY reason -- the byte budget stopped the underlying journal read, or the
 * page cut the list short. A flag that only covered the first cause was
 * effectively always `false` on a real journal.
 */

/** Bound on how many rows ONE export may contain, whatever the filters match. */
export const EXPORT_MAX_ROWS = 10_000;

/** Paging + time window, already validated and clamped. */
export interface ListQuery {
  offset: number;
  limit: number;
  /** ISO-8601 lower bound (inclusive), compared lexically -- both sides are ISO-8601 UTC. */
  since?: string | undefined;
  /** ISO-8601 upper bound (inclusive). */
  until?: string | undefined;
}

/** Parse a positive integer query parameter, or `undefined` when absent/invalid. */
function positiveInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Parse a non-negative integer query parameter, or `undefined`. */
function nonNegativeInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * A `since`/`until` bound. Only a string that actually PARSES as a date is
 * kept: a typo would otherwise become a lexical bound that silently filters
 * everything (or nothing) away, which reads to an operator as "there is no
 * data" rather than "your filter is wrong".
 */
function isoBound(raw: string | null): string | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

/** Trimmed, non-empty string parameter, or `undefined`. */
export function stringParam(params: URLSearchParams, name: string): string | undefined {
  const raw = params.get(name);
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * `offset`, `limit`, `since`, `until` for one list route.
 *
 * An export ignores `offset`/`limit` at the call site (it must contain the
 * full filtered set, not the page the table happened to show), which is why
 * this returns the two separately from the time window rather than folding
 * them into a single opaque object.
 */
export function parseListQuery(
  params: URLSearchParams,
  defaults: { limit: number; maxLimit: number },
): ListQuery {
  const limit = Math.min(positiveInt(params.get('limit')) ?? defaults.limit, defaults.maxLimit);
  return {
    offset: nonNegativeInt(params.get('offset')) ?? 0,
    limit,
    ...(isoBound(params.get('since')) !== undefined
      ? { since: isoBound(params.get('since')) }
      : {}),
    ...(isoBound(params.get('until')) !== undefined
      ? { until: isoBound(params.get('until')) }
      : {}),
  };
}

/** Whether an ISO-8601 timestamp falls inside `[since, until]`, both optional. */
export function withinRange(ts: string, query: Pick<ListQuery, 'since' | 'until'>): boolean {
  if (query.since !== undefined && ts < query.since) return false;
  if (query.until !== undefined && ts > query.until) return false;
  return true;
}

/** The two export encodings every list route offers. */
export type ExportFormat = 'ndjson' | 'csv';

/** `?format=ndjson|csv`; anything else (including absent) means "a JSON page". */
export function parseExportFormat(params: URLSearchParams): ExportFormat | undefined {
  const raw = params.get('format');
  return raw === 'ndjson' || raw === 'csv' ? raw : undefined;
}

/** One NDJSON row per entry, no trailing newline (matches the audit export). */
export function renderNdjson(rows: readonly unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join('\n');
}

/**
 * RFC 4180 quoting: every field is quoted and every embedded quote doubled.
 * Quoting unconditionally rather than "only when needed" is deliberate --
 * a journal payload contains commas, newlines and quotes routinely, and one
 * missed case corrupts the whole file from that row on.
 *
 * A leading `=`, `+`, `-` or `@` is prefixed with a single quote: those four
 * characters make a spreadsheet treat the cell as a FORMULA, and a journal is
 * full of attacker-influenced text.
 */
function csvField(value: unknown): string {
  const text =
    value === null || value === undefined
      ? ''
      : typeof value === 'string'
        ? value
        : typeof value === 'number' || typeof value === 'boolean'
          ? String(value)
          : JSON.stringify(value);
  const guarded = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${guarded.replaceAll('"', '""')}"`;
}

/**
 * A CSV with an explicit column list: the columns are the contract, so a row
 * that grew an extra key does not silently shift every later column by one.
 */
export function renderCsv(columns: readonly string[], rows: readonly object[]): string {
  const header = columns.map(csvField).join(',');
  const body = rows.map((row) =>
    columns.map((column) => csvField((row as Record<string, unknown>)[column])).join(','),
  );
  return [header, ...body].join('\n');
}

/** `content-type` for an export, matching what `renderNdjson`/`renderCsv` produce. */
export function exportContentType(format: ExportFormat): string {
  return format === 'ndjson' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8';
}
