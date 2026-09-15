/**
 * Domaine « audit » : relire la piste du dashboard lui-meme.
 *
 * ```
 * GET /api/admin/audit?limit&offset&actor&action&agent&since[&format=ndjson]
 * ```
 *
 * Une seule route, et elle n'est JAMAIS journalisee : journaliser chaque
 * lecture du journal d'audit dans le journal d'audit ferait produire une
 * entree a chaque chargement de page, indefiniment.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import {
  ADMIN_AUDIT_DEFAULT_LIMIT,
  ADMIN_AUDIT_MAX_LIMIT,
  readAdminAudit,
  readAdminAuditAll,
  type AdminAuditQuery,
  type AdminAuditResult,
} from '../admin-audit.js';
import { readJournalBounded } from '../journal-threads.js';
import { ensureAdminHmacKey } from '../server/audit.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { SECURITY_HEADERS } from '../server/csp.js';
import { writeJson } from '../server/http.js';

/** `GET /api/admin/audit`: the page read, plus the window it was read with. */
export interface AdminAuditApiResponse extends AdminAuditResult {
  limit: number;
  offset: number;
}

export const domain = 'audit';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/admin/audit', role: 'viewer', handler: 'handleReadAudit' },
];

/* ---- Dispatch ---- */

export function matches(segments: readonly string[]): boolean {
  return (
    segments.length === 3 &&
    segments[0] === 'api' &&
    segments[1] === 'admin' &&
    segments[2] === 'audit'
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res } = ctx;
  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (ctx.method !== 'GET') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await handleReadAudit(ctx);
}

/**
 * `GET /api/admin/audit` -- read back the dashboard's own trail.
 *
 * Never journaled: it is a read, and journaling every read of the audit
 * journal into the audit journal would make one page-load produce another
 * entry, forever.
 *
 * `?format=ndjson` streams the FILTERED entries as a download instead of a
 * JSON page. The export goes through this route rather than being assembled
 * client-side from a fetched page precisely so what lands on disk is the
 * full filtered set, not whatever the table happened to have paged in.
 */
async function handleReadAudit(ctx: RouteContext): Promise<void> {
  const { url, res } = ctx;
  const limitRaw = url.searchParams.get('limit');
  const offsetRaw = url.searchParams.get('offset');
  const parsedLimit = limitRaw === null ? Number.NaN : Number.parseInt(limitRaw, 10);
  const parsedOffset = offsetRaw === null ? Number.NaN : Number.parseInt(offsetRaw, 10);
  const query: AdminAuditQuery = {
    limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined,
    offset: Number.isFinite(parsedOffset) && parsedOffset >= 0 ? parsedOffset : undefined,
    actor: url.searchParams.get('actor') ?? undefined,
    action: url.searchParams.get('action') ?? undefined,
    agent: url.searchParams.get('agent') ?? undefined,
    since: url.searchParams.get('since') ?? undefined,
  };

  if (url.searchParams.get('format') === 'ndjson') {
    const entries = await readAdminAuditAll(ctx.azizHome, query, readJournalBounded);
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': 'attachment; filename="admin-audit.ndjson"',
      'content-length': String(Buffer.byteLength(body, 'utf8')),
    });
    res.end(body);
    return;
  }

  const hmacKey = await ensureAdminHmacKey(ctx.azizHome);
  const body: AdminAuditApiResponse = {
    ...(await readAdminAudit(ctx.azizHome, query, hmacKey, readJournalBounded)),
    limit: Math.min(query.limit ?? ADMIN_AUDIT_DEFAULT_LIMIT, ADMIN_AUDIT_MAX_LIMIT),
    offset: query.offset ?? 0,
  };
  writeJson(res, 200, body);
}
