/**
 * Domaine « supervision » : ce que le superviseur `aziz watch` a fait, et son
 * pilotage.
 *
 * ```
 * GET  /api/watch                             etat, derniers evenements, mode, intervalle
 * POST /api/admin/watch/start|stop|restart    pilote le processus (ou le service launchd)
 * POST /api/admin/watch/interval              ecrit `watch.interval_ms`
 * ```
 *
 * La CIBLE d'audit de chaque action est le litteral `watch`, jamais un agent :
 * le superviseur est a l'echelle de la flotte, et attribuer « quelqu'un a
 * arrete la supervision » au premier agent de la liste serait un mensonge
 * dans un fichier append-only.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { join } from 'node:path';

import { lockLiveness, readWatchConfig, watchLaunchdInstalled, watchPlistPath } from '@aziz/core';

import type { JournalLine } from '../journal-verify.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { pathExists, readJournalTailWindow, WATCH_TAIL_MAX_BYTES } from '../server/disk-read.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';

export const domain = 'supervision';

export interface WatchEventView {
  seq: number;
  ts: string;
  type: string;
  /** The supervised agent this event concerns (`data.agent` in the raw line). */
  agent: string;
  /** `JSON.stringify` of the event's remaining `data`, truncated -- text-only, never HTML. */
  detail: string;
}

export interface WatchApiResponse {
  /**
   * `false` only when NEITHER `watch-audit.ndjson` exists NOR a supervisor is
   * alive ("superviseur jamais lancé").
   */
  launched: boolean;
  supervisor: { alive: boolean; pid: number | null };
  /** Last 20 events, newest first. */
  events: WatchEventView[];
  /** One entry per agent seen in the journal, each carrying its own last event. */
  perAgent: Array<{ agent: string; lastEvent: WatchEventView }>;
  /**
   * How the supervisor is (or would be) managed: `launchd` when
   * `~/Library/LaunchAgents/dev.aziz.watch.plist` is installed on macOS, the
   * detached `aziz watch` process otherwise. Additive (lot « P2/P3 » §1): an
   * older bundle ignores it.
   */
  mode?: 'launchd' | 'process';
  /** Absolute path of the launchd plist -- shown as-is, so an operator can go look. */
  plistPath?: string;
  /** `config.json`'s `watch.interval_ms`, with its default applied. */
  configuredIntervalMs?: number;
  /**
   * The interval the RUNNING supervisor actually booted with, carried by its
   * own last `watch.started` event. `null` when no supervisor has started
   * inside the read window (or none is running).
   */
  runningIntervalMs?: number | null;
  /** ISO-8601 instant of that `watch.started`, i.e. how long the supervisor has been up. */
  startedAt?: string | null;
  /**
   * `true` when a live supervisor is running an interval that no longer
   * matches the configured one -- the "redémarrage requis" banner. Never true
   * when nothing is running: there is nothing to restart then.
   */
  restartRequired?: boolean;
}

const WATCH_EVENT_DETAIL_MAX_CHARS = 300;

function truncateDetail(text: string): string {
  return text.length > WATCH_EVENT_DETAIL_MAX_CHARS
    ? `${text.slice(0, WATCH_EVENT_DETAIL_MAX_CHARS)}…`
    : text;
}

function toWatchEventView(line: JournalLine): WatchEventView {
  const data = line.data;
  const agent = typeof data['agent'] === 'string' ? data['agent'] : 'inconnu';
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (key !== 'agent') rest[key] = value;
  }
  return {
    seq: line.seq,
    ts: line.ts,
    type: line.type,
    agent,
    detail: truncateDetail(JSON.stringify(rest)),
  };
}

/** The journal `agent` name `aziz watch` writes its own lifecycle events under. */
export const WATCH_SUPERVISOR_AGENT = 'watch';

/**
 * The two facts about supervisor CONTROL that this server can establish
 * read-only: which mode a start/stop/restart would take, and what interval
 * `config.json` currently asks for.
 *
 * Both come from `@aziz/core`, which is also what `@aziz/cli`'s
 * `watch-control.ts` uses to DECIDE -- so the mode this server displays and
 * the mode the action takes can never disagree. In particular
 * `watchLaunchdInstalled` requires the plist to supervise THIS `$AZIZ_HOME`,
 * not merely to exist: a dashboard on a throwaway home must never offer a
 * button that boots out the operator's real service.
 */
async function readWatchControlFacts(
  azizHome: string,
): Promise<{ mode: 'launchd' | 'process'; plistPath: string; configuredIntervalMs: number }> {
  const [installed, { intervalMs }] = await Promise.all([
    watchLaunchdInstalled(azizHome),
    readWatchConfig(azizHome),
  ]);
  return {
    mode: installed ? 'launchd' : 'process',
    plistPath: watchPlistPath(),
    configuredIntervalMs: intervalMs,
  };
}

/**
 * `$AZIZ_HOME/watch-audit.ndjson`, written by `aziz watch` (see
 * `packages/cli/src/commands/watch.ts`): `watch.unhealthy` /
 * `watch.restarted` / `watch.stopped` / `watch.restart.failed` events, the
 * supervised agent's name in `data.agent`. Read only the last
 * {@link WATCH_TAIL_MAX_BYTES} of the file ({@link readJournalTailWindow}) so
 * an ever-growing supervision log never turns this into an unbounded read; a
 * torn first fragment inside that window, or a torn last line, is silently
 * dropped -- display-only, so the HMAC chain is never checked here. Both
 * `events` and `perAgent` are computed over that same trailing window: an
 * agent whose last event falls before it simply doesn't appear in
 * `perAgent`. Supervisor liveness reuses {@link lockLiveness}, the same
 * pidfile-liveness check `watch.pid` uses everywhere else in this codebase.
 */
export async function buildWatchSummary(azizHome: string): Promise<WatchApiResponse> {
  const journalPath = join(azizHome, 'watch-audit.ndjson');
  // Liveness is evaluated FIRST and always: a supervisor that is up but has
  // not journaled anything yet used to be reported as "never launched".
  const supervisor = await lockLiveness(join(azizHome, 'watch.pid'));
  const control = await readWatchControlFacts(azizHome);
  if (!(await pathExists(journalPath))) {
    return {
      launched: supervisor.alive,
      supervisor,
      events: [],
      perAgent: [],
      ...control,
      runningIntervalMs: null,
      startedAt: null,
      restartRequired: false,
    };
  }

  const lines = await readJournalTailWindow(journalPath, WATCH_TAIL_MAX_BYTES);
  const allViews = lines.map(toWatchEventView);
  const events = allViews.slice(Math.max(0, allViews.length - 20)).reverse();

  // `watch` is the supervisor's OWN journal identity (`watch.started`/
  // `watch.stopped` carry it), not one of the agents it supervises. Counting
  // it here made the per-agent roll-up claim one agent more than the fleet
  // really has -- so it is excluded from the aggregate, while its events stay
  // in `events` above, where they belong.
  const lastByAgent = new Map<string, WatchEventView>();
  for (const view of allViews) {
    if (view.agent === WATCH_SUPERVISOR_AGENT) continue;
    lastByAgent.set(view.agent, view); // ascending seq order: last write wins.
  }
  const perAgent = [...lastByAgent.entries()]
    .map(([agent, lastEvent]) => ({ agent, lastEvent }))
    .sort((a, b) => a.agent.localeCompare(b.agent));

  // The LAST `watch.started` inside the window is this supervisor's boot: its
  // `intervalMs` is what the process is really ticking at, which is the only
  // honest way to answer "does my interval change still owe a restart?".
  const lastStarted = lines.filter((line) => line.type === 'watch.started').at(-1);
  const runningIntervalRaw = lastStarted?.data['intervalMs'];
  const runningIntervalMs =
    typeof runningIntervalRaw === 'number' && Number.isFinite(runningIntervalRaw)
      ? runningIntervalRaw
      : null;

  return {
    launched: true,
    supervisor,
    events,
    perAgent,
    ...control,
    runningIntervalMs,
    startedAt: supervisor.alive ? (lastStarted?.ts ?? null) : null,
    restartRequired:
      supervisor.alive && runningIntervalMs !== null
        ? runningIntervalMs !== control.configuredIntervalMs
        : false,
  };
}

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/watch', role: 'viewer', handler: 'buildWatchSummary' },
  {
    method: 'POST',
    path: '/api/admin/watch/start',
    role: 'operator',
    handler: 'handleWatchControl',
  },
  {
    method: 'POST',
    path: '/api/admin/watch/stop',
    role: 'operator',
    handler: 'handleWatchControl',
  },
  {
    method: 'POST',
    path: '/api/admin/watch/restart',
    role: 'operator',
    handler: 'handleWatchControl',
  },
  {
    method: 'POST',
    path: '/api/admin/watch/interval',
    role: 'operator',
    handler: 'handleSetWatchInterval',
  },
];

/* ---- Dispatch ---- */

function isWatchRead(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'watch';
}

function isWatchAdmin(s: readonly string[]): boolean {
  return s.length === 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'watch';
}

export function matches(segments: readonly string[], method: string): boolean {
  return isWatchRead(segments, method) || isWatchAdmin(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (isWatchRead(segments, method)) {
    writeJson(res, 200, await buildWatchSummary(ctx.azizHome));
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
  const action = segments[3];
  if (action === 'interval') {
    await handleSetWatchInterval(ctx, ctx.admin);
    return;
  }
  if (action === 'start' || action === 'stop' || action === 'restart') {
    await handleWatchControl(ctx, ctx.admin, action);
    return;
  }
  writeJson(res, 404, { error: 'route inconnue' });
}

/**
 * `POST /api/admin/watch/{start,stop,restart}`.
 *
 * The action's TARGET in the audit trail is the literal `watch`, not an
 * agent: the supervisor is fleet-wide, and attributing "someone stopped
 * supervision" to whichever agent happened to be listed first would be a
 * lie in an append-only file.
 */
async function handleWatchControl(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  action: 'start' | 'stop' | 'restart',
): Promise<void> {
  const { res } = ctx;
  try {
    const result =
      action === 'start'
        ? await admin.startWatch()
        : action === 'stop'
          ? await admin.stopWatch()
          : await admin.restartWatch();
    if (result.ok) {
      await ctx.auditAdmin(`admin.watch.${action}`, WATCH_SUPERVISOR_AGENT, {
        mode: result.mode ?? null,
        pid: result.pid ?? null,
      });
    } else {
      await ctx.auditRefused(
        `watch.${action}`,
        WATCH_SUPERVISOR_AGENT,
        result.error ?? result.message ?? 'echec',
      );
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused(`watch.${action}`, WATCH_SUPERVISOR_AGENT, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}

/**
 * `POST /api/admin/watch/interval` -- persist `config.json`'s
 * `watch.interval_ms`. The value only takes effect at the supervisor's next
 * boot, which is why the response echoes what was STORED (after clamping)
 * rather than claiming the running supervisor changed pace.
 */
async function handleSetWatchInterval(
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
  const raw = (body as Record<string, unknown>)['intervalMs'];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    await ctx.auditRefused('watch.interval', WATCH_SUPERVISOR_AGENT, 'intervalMs requis');
    writeJson(res, 400, { error: 'intervalMs (nombre de millisecondes) requis' });
    return;
  }
  try {
    const result = await admin.setWatchInterval({ intervalMs: raw });
    if (!result.ok) {
      await ctx.auditRefused('watch.interval', WATCH_SUPERVISOR_AGENT, result.error ?? 'echec');
      writeJson(res, 400, result);
      return;
    }
    await ctx.auditAdmin('admin.watch.interval', WATCH_SUPERVISOR_AGENT, {
      intervalMs: result.intervalMs ?? null,
    });
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('watch.interval', WATCH_SUPERVISOR_AGENT, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}
