/**
 * Les primitives HTTP partagées par toutes les routes : écrire une réponse
 * JSON, lire un corps JSON borné, streamer un export, et les quelques
 * conversions de champ qu'un corps de requête impose.
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017). Aucun statut, aucun
 * en-tête, aucun message d'erreur n'a changé.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  EXPORT_MAX_ROWS,
  exportContentType,
  renderCsv,
  renderNdjson,
  type ExportFormat,
} from '../list-query.js';
import { SECURITY_HEADERS } from './csp.js';

/** `error instanceof Error ? error.message : String(error)`, spelled once. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

/** Hard cap on an admin request body -- generous for a YAML config, small enough to never be a DoS vector. */
export const MAX_ADMIN_BODY_BYTES = 256 * 1024;

/**
 * Read and parse a JSON request body, enforcing `Content-Type` and
 * {@link MAX_ADMIN_BODY_BYTES}. Throws a plain `Error` (caught by each admin
 * route handler and turned into a `400 { error }`) on any violation.
 */
export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'];
  if (
    typeof contentType !== 'string' ||
    !contentType.toLowerCase().startsWith('application/json')
  ) {
    throw new Error('Content-Type doit etre application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_ADMIN_BODY_BYTES) {
      throw new Error('corps de requete trop volumineux (> 256 Ko)');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('JSON invalide');
  }
}

/** `text`, cut to `max` characters with an ellipsis. */
export function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * A request body's `vars`-style object, kept to its STRING entries only.
 *
 * Anything else (a nested object, a number, an array) is dropped rather than
 * coerced: `${{ vars.x }}` substitutes text, and a caller that sent a number
 * has a bug worth noticing rather than a silent `"42"`.
 */
export function stringMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/**
 * A JSON body field that must be an array of non-empty strings, trimmed and
 * de-duplicated. `undefined` for anything else -- INCLUDING an absent field,
 * which every caller reads as "leave this list alone"; an empty ARRAY, on the
 * other hand, is a legitimate instruction to clear the list, so it survives.
 */
export function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    const trimmed = entry.trim();
    if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Stream one list route's FULL FILTERED SET as a download.
 *
 * Two invariants every export shares:
 *
 *  - it is the filtered set, never the page. Assembling an export
 *    client-side from a fetched page is how an operator ends up with a file
 *    that silently holds 50 of the 4000 rows he filtered for.
 *  - it is bounded to {@link EXPORT_MAX_ROWS}. Past that the file is cut and
 *    SAYS SO in its filename suffix, rather than quietly ending early.
 *
 * `content-length` is computed and set: a download whose size the browser
 * knows shows a real progress bar and cannot be truncated by a dropped
 * connection without the client noticing.
 */
export function writeExport(
  res: ServerResponse,
  format: ExportFormat,
  basename: string,
  rows: readonly object[],
  columns: readonly string[],
): void {
  const capped = rows.length > EXPORT_MAX_ROWS;
  const bounded = capped ? rows.slice(0, EXPORT_MAX_ROWS) : rows;
  const body = format === 'ndjson' ? renderNdjson(bounded) : renderCsv(columns, bounded);
  const safeName = `${basename}${capped ? '-tronque' : ''}`.replace(/[^A-Za-z0-9_.:-]/g, '_');
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'content-type': exportContentType(format),
    'content-disposition': `attachment; filename="${safeName}.${format}"`,
    'content-length': String(Buffer.byteLength(body, 'utf8')),
  });
  res.end(body);
}
