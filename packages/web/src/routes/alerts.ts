/**
 * Domaine « alertes » : ce que `aziz watch` a signale, et l'accuse de
 * reception d'un humain.
 *
 * ```
 * GET  /api/alerts?limit&severity&agent&state   la fenetre de queue, filtree
 * POST /api/admin/alerts/ack                    accuse reception d'une ou plusieurs
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { alertsJournalPath } from '@aziz/agent-host';

import { readAlertAcks, type AlertAckMap } from '../alerts-ack.js';
import type { JournalLine } from '../journal-verify.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { readJournalTailWindow, WATCH_TAIL_MAX_BYTES } from '../server/disk-read.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';

export const domain = 'alerts';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/alerts', role: 'viewer', handler: 'buildAlerts' },
  { method: 'POST', path: '/api/admin/alerts/ack', role: 'operator', handler: 'handleAckAlerts' },
];

/** `GET /api/alerts` -- one entry per real alert `aziz watch` emitted. */
export interface AlertsApiEvent {
  seq: number;
  ts: string;
  severity: string;
  kind: string;
  agent: string | null;
  title: string;
  detail: string;
  /**
   * The journal entry's own `hash` -- the stable id an acknowledgement is
   * keyed on (lot « P1 produit » §7). Additive: an older bundle ignores it,
   * and `seq` still identifies the row within one file. Empty string on a
   * line that somehow carries no hash, which no `FileEventJournal` write
   * produces.
   */
  id: string;
  /** Additive: `true` when this alert appears in `$AZIZ_HOME/alerts-ack.json`. */
  acked: boolean;
  ackedAt?: string;
  ackedBy?: string;
}

export interface AlertsApiResponse {
  events: AlertsApiEvent[];
  /** How many of the alerts in the read WINDOW are still unacknowledged, before paging. */
  openCount: number;
}

const ALERTS_DEFAULT_LIMIT = 20;
const ALERTS_MAX_LIMIT = 200;

/** `GET /api/alerts` filters. All optional; omitted means "everything". */
interface AlertsQuery {
  limit: number;
  severity?: string | undefined;
  agent?: string | undefined;
  /** `'open'` hides acknowledged alerts, `'acked'` shows only them, `'all'` (default) shows both. */
  state?: 'all' | 'open' | 'acked' | undefined;
}

function toAlertsApiEvent(line: JournalLine, acks: AlertAckMap): AlertsApiEvent {
  const data = line.data;
  const id = typeof line.hash === 'string' ? line.hash : '';
  const ack = id === '' ? undefined : acks[id];
  return {
    seq: line.seq,
    ts: line.ts,
    severity: typeof data['severity'] === 'string' ? data['severity'] : 'inconnue',
    kind: typeof data['kind'] === 'string' ? data['kind'] : 'inconnu',
    agent: typeof data['agent'] === 'string' ? data['agent'] : null,
    title: typeof data['title'] === 'string' ? data['title'] : '',
    detail: typeof data['detail'] === 'string' ? data['detail'] : '',
    id,
    acked: ack !== undefined,
    ...(ack !== undefined ? { ackedAt: ack.at, ackedBy: ack.actor } : {}),
  };
}

/**
 * Bounded read of `alerts.ndjson` (same trailing-window strategy as
 * `buildWatchSummary`: at most {@link WATCH_TAIL_MAX_BYTES}, never the
 * whole file), the last `limit` MATCHING alerts, newest first.
 *
 * Filtering happens BEFORE `limit` is applied, so "the 20 most recent
 * critical alerts" really is that -- not "the critical ones among the 20 most
 * recent", which is what filtering client-side would have produced.
 */
export async function buildAlerts(
  azizHome: string,
  query: AlertsQuery,
): Promise<AlertsApiResponse> {
  const [lines, acks] = await Promise.all([
    readJournalTailWindow(alertsJournalPath(azizHome), WATCH_TAIL_MAX_BYTES),
    readAlertAcks(azizHome),
  ]);
  const state = query.state ?? 'all';
  const matching = lines
    .map((line) => toAlertsApiEvent(line, acks))
    .filter((event) => {
      if (query.severity !== undefined && event.severity !== query.severity) return false;
      if (query.agent !== undefined && event.agent !== query.agent) return false;
      if (state === 'open' && event.acked) return false;
      if (state === 'acked' && !event.acked) return false;
      return true;
    });
  return {
    events: matching.slice(Math.max(0, matching.length - query.limit)).reverse(),
    openCount: matching.filter((event) => !event.acked).length,
  };
}

/* ---- Dispatch ---- */

function isAlertsList(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'alerts';
}

function isAlertsAck(s: readonly string[]): boolean {
  return (
    s.length === 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'alerts' && s[3] === 'ack'
  );
}

export function matches(segments: readonly string[], method: string): boolean {
  return isAlertsList(segments, method) || isAlertsAck(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, url, segments, method } = ctx;

  if (isAlertsList(segments, method)) {
    const limitRaw = url.searchParams.get('limit');
    let limit = ALERTS_DEFAULT_LIMIT;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      limit =
        Number.isFinite(parsed) && parsed > 0
          ? Math.min(parsed, ALERTS_MAX_LIMIT)
          : ALERTS_DEFAULT_LIMIT;
    }
    // Additive filters (lot « P1 produit » §7). An unknown `state` falls
    // back to `'all'`, which is exactly what an older bundle sends: no
    // parameter at all.
    const severityRaw = url.searchParams.get('severity');
    const agentRaw = url.searchParams.get('agent');
    const stateRaw = url.searchParams.get('state');
    writeJson(
      res,
      200,
      await buildAlerts(ctx.azizHome, {
        limit,
        ...(severityRaw !== null && severityRaw.trim() !== '' ? { severity: severityRaw } : {}),
        ...(agentRaw !== null && agentRaw.trim() !== '' ? { agent: agentRaw } : {}),
        ...(stateRaw === 'open' || stateRaw === 'acked' ? { state: stateRaw } : {}),
      }),
    );
    return;
  }

  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await handleAckAlerts(ctx, ctx.admin);
}

/** `POST /api/admin/alerts/ack` -- acknowledge one alert, or every one listed. */
async function handleAckAlerts(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const single = typeof b['id'] === 'string' ? [b['id']] : [];
  const many = Array.isArray(b['ids'])
    ? b['ids'].filter((value): value is string => typeof value === 'string')
    : [];
  const ids = [...new Set([...single, ...many])];
  if (ids.length === 0) {
    await ctx.auditRefused('alerts.acked', 'alerts', 'id ou ids requis');
    writeJson(res, 400, { error: 'id ou ids requis' });
    return;
  }
  try {
    const result = await admin.ackAlerts({ ids });
    if (result.ok) {
      // The ids are hashes of alerts, not content: journaling how many were
      // acknowledged is the governance fact; which ones is already in
      // `alerts-ack.json` beside the alerts themselves.
      await ctx.auditAdmin('admin.alerts.acked', 'alerts', {
        requested: ids.length,
        acked: result.acked ?? 0,
      });
    } else {
      await ctx.auditRefused('alerts.acked', 'alerts', result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('alerts.acked', 'alerts', message);
    writeJson(res, 400, { error: message });
  }
}
