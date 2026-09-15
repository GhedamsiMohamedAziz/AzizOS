/**
 * Domaine « systeme » : ce qui ne parle d'aucun agent en particulier.
 *
 * ```
 * GET  /api/me                                qui suis-je, et a quoi ai-je droit
 * GET  /                                      le bundle React (nonce par requete)
 * GET  /assets/*                              ses ressources adressees par empreinte
 * GET  /api/evals                             les derniers rapports d'evaluation
 * GET  /api/setup-status                      la liste de demarrage
 * GET  /api/claude                            l'etat de la session Claude Code
 * POST /api/admin/dashboard/rotate-token      frappe un jeton et l'adopte EN PLACE
 * ```
 *
 * {@link buildHealthz} vit ici aussi, mais `GET /healthz` n'est PAS servi par
 * ce module : il repond AVANT l'authentification (voir `DashboardServer.handle`
 * et `docs/web/routes.md`), parce qu'un moniteur local qui sonde la vivacite
 * ne doit pas avoir besoin du jeton du dashboard.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { alertsJournalPath, readClaudeStatusCache, type ClaudeStatusCache } from '@aziz/agent-host';
import { GITHUB_APP_PRIVATE_KEY, GITHUB_PAT, lockLiveness } from '@aziz/core';
import { UNHEALTHY_HEARTBEAT_AGE_MS, UNHEALTHY_JOURNAL_AGE_MS } from '@aziz/fleet';

import { listAgentNames, webAgentPaths } from '../agents.js';
import { readAlertAcks } from '../alerts-ack.js';
import { permissionsForRole, type MeApiResponse } from '../server/auth.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import {
  openVaultReadOnly,
  readJournalTailWindow,
  WATCH_TAIL_MAX_BYTES,
} from '../server/disk-read.js';
import { errorMessage, writeJson } from '../server/http.js';
import { isReadOverloadError, type ReadStore } from '../server/read-store.js';
import { serveBundleAsset, serveBundleIndex } from '../server/static.js';
import { buildAgentSummary } from './agents.js';

export const domain = 'system';

const MAX_EVALS = 20;

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/me', role: 'viewer', handler: 'me' },
  { method: 'GET', path: '/', role: 'viewer', handler: 'serveBundleIndex' },
  { method: 'GET', path: '/assets/<file>', role: 'viewer', handler: 'serveBundleAsset' },
  { method: 'GET', path: '/api/evals', role: 'viewer', handler: 'buildEvals' },
  { method: 'GET', path: '/api/setup-status', role: 'viewer', handler: 'buildSetupStatus' },
  { method: 'GET', path: '/api/claude', role: 'viewer', handler: 'buildClaudeStatus' },
  {
    method: 'POST',
    path: '/api/admin/dashboard/rotate-token',
    role: 'admin',
    handler: 'handleRotateToken',
  },
];

/** One line of `GET /api/evals`: a suite report file, summarised. */
export interface EvalSuiteReport {
  suite: string;
  agent: string;
  date: string;
  score: number;
  total: number;
  costUsd: number;
}

function isEvalSuiteReport(value: unknown): value is EvalSuiteReport {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r['suite'] === 'string' &&
    typeof r['agent'] === 'string' &&
    typeof r['date'] === 'string' &&
    typeof r['score'] === 'number' &&
    typeof r['total'] === 'number' &&
    typeof r['costUsd'] === 'number'
  );
}

export async function buildEvals(azizHome: string): Promise<EvalSuiteReport[]> {
  const dir = join(azizHome, 'evals');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith('.json'));
  const reports: EvalSuiteReport[] = [];
  for (const file of jsonFiles) {
    try {
      const parsed: unknown = JSON.parse(await readFile(join(dir, file.name), 'utf8'));
      if (isEvalSuiteReport(parsed)) {
        reports.push(parsed);
      }
    } catch {
      // Malformed report: skipped, never a crash.
    }
  }
  reports.sort((a, b) => b.date.localeCompare(a.date));
  return reports.slice(0, MAX_EVALS);
}

/**
 * `GET /api/setup-status` -- onboarding checklist for a fresh dashboard
 * (phase 9 "vendable" prep: this is a prospect's first impression). Every
 * field is a presence check, never a live ping: `githubConnected` mirrors
 * `slack.connected` in {@link buildConfigSummary} exactly -- vault `.has`
 * only, so this route stays as cheap and side-effect-free as `/api/agents`
 * and needs no `admin` object. The real, live-pinging check stays exactly
 * where it already is: `/api/admin/integrations/check`.
 */
export interface SetupStatusApiResponse {
  agentCreated: boolean;
  slackConnected: boolean;
  githubConnected: boolean;
  firstTaskAssigned: boolean;
  complete: boolean;
}

export async function buildSetupStatus(
  azizHome: string,
  reads: ReadStore,
): Promise<SetupStatusApiResponse> {
  const names = await listAgentNames(azizHome);
  const agentCreated = names.length > 0;

  let slackConnected = false;
  let githubConnected = false;
  for (const name of names) {
    if (slackConnected && githubConnected) break;
    const vault = await openVaultReadOnly(webAgentPaths(azizHome, name));
    if (vault === null) continue;
    try {
      if ((await vault.has('SLACK_BOT_TOKEN')) && (await vault.has('SLACK_APP_TOKEN'))) {
        slackConnected = true;
      }
    } catch {
      // Unreadable vault for this agent: treated as not-connected, same as buildConfigSummary.
    }
    try {
      if ((await vault.has(GITHUB_PAT)) || (await vault.has(GITHUB_APP_PRIVATE_KEY))) {
        githubConnected = true;
      }
    } catch {
      // Unreadable vault for this agent: treated as not-connected.
    }
  }

  let firstTaskAssigned = false;
  try {
    firstTaskAssigned = (await reads.setupStatus()).firstTaskAssigned;
  } catch (error) {
    if (isReadOverloadError(error)) throw error;
    // Écriture concurrente ou lecture corrompue : repli sur `false`, comme
    // `buildCompanyOverview`.
  }

  return {
    agentCreated,
    slackConnected,
    githubConnected,
    firstTaskAssigned,
    complete: agentCreated && slackConnected && githubConnected && firstTaskAssigned,
  };
}

/** `GET /healthz` -- no token (127.0.0.1-only, like everything else here). */
export interface HealthzResponse {
  status: 'ok' | 'degraded' | 'down';
  agents: {
    total: number;
    alive: number;
    suspended: number;
    unhealthy: number;
    /** Configured, non-archived, non-suspended agents whose host process is gone. */
    dead: number;
  };
  supervisor: { alive: boolean };
  /** `critical` alerts journaled within {@link HEALTHZ_RECENT_ALERT_MS}. */
  recentCriticalAlerts: number;
  lastAlert?: { severity: string; kind: string; ts: string };
}

// The thresholds ARE `aziz watch`'s: both read `@aziz/fleet`'s host-health
// module (ADR-0019 §2), so `/healthz` and `watch.unhealthy` cannot disagree.
const HEALTHZ_UNHEALTHY_JOURNAL_AGE_MS = UNHEALTHY_JOURNAL_AGE_MS;
const HEALTHZ_UNHEALTHY_HEARTBEAT_AGE_MS = UNHEALTHY_HEARTBEAT_AGE_MS;

/**
 * How far back a `critical` alert still counts against fleet health.
 *
 * Recency was, for a while, the only proxy available for "unacknowledged":
 * alerts carried no acknowledgement state, so a critical alert from the last
 * 24h kept the fleet `degraded` and an older one no longer did. Alerts now DO
 * carry that state (`alerts-ack.json`, lot « P1 produit » §7), so this window
 * is no longer a stand-in for it -- it is the honest bound it always should
 * have been: a critical alert nobody has acknowledged AND that fired in the
 * last day. An acknowledged one is excluded outright, whatever its age,
 * because a human has explicitly said they have seen it.
 */
const HEALTHZ_RECENT_ALERT_MS = 24 * 60 * 60 * 1000;

/**
 * `down` = the supervisor is dead, OR at least one agent exists and NONE of
 * them has a live host process -- either way, nothing is actually being
 * supervised right now. `degraded` = supervisor and at least one host are
 * alive, but one or more agents look unhealthy (stale journal AND stale
 * heartbeat, exactly `aziz watch`'s own definition). `ok` otherwise.
 */
export async function buildHealthz(
  azizHome: string,
  now: number,
): Promise<{ body: HealthzResponse; httpStatus: number }> {
  const names = await listAgentNames(azizHome);
  const summaries = await Promise.all(names.map((name) => buildAgentSummary(azizHome, name, now)));
  const supervisor = await lockLiveness(join(azizHome, 'watch.pid'));

  let alive = 0;
  let suspended = 0;
  let unhealthy = 0;
  let dead = 0;
  for (const summary of summaries) {
    // A suspended agent is stopped BY AN OPERATOR: its host being gone is the
    // requested state, not a fault, so it never degrades the fleet.
    if (!summary.host.alive && summary.suspended === null) dead += 1;
    if (summary.host.alive) {
      alive += 1;
      const journalStale =
        summary.lastJournalEventAgeMs === null ||
        summary.lastJournalEventAgeMs > HEALTHZ_UNHEALTHY_JOURNAL_AGE_MS;
      const heartbeatStale =
        summary.heartbeatAgeMs === null ||
        summary.heartbeatAgeMs > HEALTHZ_UNHEALTHY_HEARTBEAT_AGE_MS;
      if (journalStale && heartbeatStale) unhealthy += 1;
    }
    if (summary.suspended !== null) suspended += 1;
  }

  const down = !supervisor.alive || (summaries.length > 0 && alive === 0);

  const [alertLines, acks] = await Promise.all([
    readJournalTailWindow(alertsJournalPath(azizHome), WATCH_TAIL_MAX_BYTES),
    readAlertAcks(azizHome),
  ]);
  const lastLine = alertLines[alertLines.length - 1];
  const lastAlert =
    lastLine === undefined
      ? undefined
      : {
          severity:
            typeof lastLine.data['severity'] === 'string' ? lastLine.data['severity'] : 'inconnue',
          kind: typeof lastLine.data['kind'] === 'string' ? lastLine.data['kind'] : 'inconnu',
          ts: lastLine.ts,
        };

  const recentCriticalAlerts = alertLines.filter(
    (line) =>
      line.data['severity'] === 'critical' &&
      now - new Date(line.ts).getTime() <= HEALTHZ_RECENT_ALERT_MS &&
      // Acknowledged: a human has seen it and said so. Counting it would keep
      // the badge red forever with no action left to take, which is exactly
      // how an operator learns to stop reading the badge.
      acks[line.hash] === undefined,
  ).length;

  // `ok` is now a real claim about the whole fleet: every configured agent the
  // operator did not suspend is running, AND nothing critical has fired
  // recently. Before this, a dead host and a wall of critical alerts still
  // reported "Flotte en bonne santé" because only `unhealthy` (alive-but-
  // stale) agents were considered.
  const status: HealthzResponse['status'] = down
    ? 'down'
    : unhealthy > 0 || dead > 0 || recentCriticalAlerts > 0
      ? 'degraded'
      : 'ok';
  const body: HealthzResponse = {
    status,
    agents: { total: summaries.length, alive, suspended, unhealthy, dead },
    supervisor: { alive: supervisor.alive },
    recentCriticalAlerts,
    ...(lastAlert !== undefined ? { lastAlert } : {}),
  };
  return { body, httpStatus: down ? 503 : 200 };
}

/** `node:http`, `127.0.0.1` only, token + Host-checked, read-only. */
/**
 * One session's live state as reported by Claude Code to its statusline.
 *
 * An alias of `@aziz/agent-host`'s {@link ClaudeStatusCache}: the read used
 * to be duplicated here, but phase 8's `resumeFromSuspension` (`runtime.ts`)
 * needs the exact same statusline read to decide whether a subscription-limit
 * suspension can be lifted, so the parsing now lives once in
 * `@aziz/agent-host`'s `claude-status-cache.ts` and this route is a thin
 * caller of it.
 */
export type ClaudeStatusApiResponse = ClaudeStatusCache;

/** `GET /api/claude-status` -- see {@link ClaudeStatusApiResponse}. */
export function buildClaudeStatus(cacheDir: string): Promise<ClaudeStatusApiResponse> {
  return readClaudeStatusCache(cacheDir);
}

/* ---- Dispatch ---- */

/** Les lectures de longueur 2 sous `/api/` que ce module sert. */
const READS: readonly string[] = ['me', 'evals', 'setup-status', 'claude'];

function isRead(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && READS.includes(s[1] ?? '');
}

function isIndex(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 0;
}

function isAsset(s: readonly string[], m: string): boolean {
  return m === 'GET' && s[0] === 'assets';
}

function isRotateToken(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'dashboard' &&
    s[3] === 'rotate-token'
  );
}

export function matches(segments: readonly string[], method: string): boolean {
  return (
    isRead(segments, method) ||
    isIndex(segments, method) ||
    isAsset(segments, method) ||
    isRotateToken(segments)
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  // `GET /` is the React bundle built by `@aziz/dashboard-ui`, and the only
  // HTML document this server serves. It is gated exactly like every other
  // route -- the token check already ran, and the Host check before it -- so
  // the bundle is no more reachable than the data it renders.
  if (isIndex(segments, method)) {
    await serveBundleIndex(res);
    return;
  }

  // The bundle's hashed assets. Content-addressed filenames make them safe to
  // cache forever, so this is the ONE route that opts out of the no-store
  // default in `SECURITY_HEADERS`.
  if (isAsset(segments, method)) {
    await serveBundleAsset(res, segments.slice(1));
    return;
  }

  if (isRotateToken(segments)) {
    if (ctx.admin === undefined) {
      writeJson(res, 404, { error: 'route inconnue' });
      return;
    }
    if (method !== 'POST') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleRotateToken(ctx, ctx.admin);
    return;
  }

  switch (segments[1]) {
    case 'me': {
      // Who am I, and what will the server let me do? The UI hides what it
      // cannot do from this; the server refuses it from `requiredRole`. The
      // two are derived from the same role, but only the second is binding.
      const body: MeApiResponse = {
        ...ctx.principal,
        permissions: permissionsForRole(ctx.principal.role),
      };
      writeJson(res, 200, body);
      return;
    }
    case 'evals':
      writeJson(res, 200, await buildEvals(ctx.azizHome));
      return;
    case 'setup-status':
      writeJson(res, 200, await buildSetupStatus(ctx.azizHome, ctx.reads));
      return;
    default:
      writeJson(res, 200, await buildClaudeStatus(ctx.claudeHudCacheDir));
      return;
  }
}

/**
 * `POST /api/admin/dashboard/rotate-token` -- mint a new session token and
 * ADOPT IT IN PLACE.
 *
 * The running server updating its own credential is the whole point: the
 * operator is holding a browser, not a terminal, and a rotation that only
 * took effect after a service restart would leave them locked out of a page
 * they are looking at. The cost is real and deliberate -- every OTHER
 * holder of the old token (another tab, a bookmarked URL, a second machine)
 * stops working the instant this returns -- which is why the UI asks twice.
 *
 * The token is journaled by its ABSENCE: the audit entry records that a
 * rotation happened and nothing else. A credential must never reach an
 * append-only file.
 */
async function handleRotateToken(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  try {
    const result = await admin.rotateDashboardToken();
    if (!result.ok || result.token === undefined) {
      await ctx.auditRefused('dashboard.token.rotated', 'dashboard', result.error ?? 'echec');
      writeJson(res, 400, { ok: false, error: result.error ?? 'echec de la rotation' });
      return;
    }
    // Audit BEFORE adopting: if the journal write throws, the old token is
    // still the live one and the operator is not locked out of an
    // unrecorded rotation.
    await ctx.auditAdmin('admin.dashboard.token.rotated', 'dashboard', {});
    ctx.adoptToken(result.token);
    writeJson(res, 200, { ok: true, token: result.token });
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('dashboard.token.rotated', 'dashboard', message);
    writeJson(res, 400, { ok: false, error: message });
  }
}
