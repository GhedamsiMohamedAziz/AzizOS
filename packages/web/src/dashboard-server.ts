/**
 * The AZIZ dashboard: a read-only `node:http` server over the real,
 * on-disk state of `$AZIZ_HOME` (phase 6 plan, decision 1 / revision 2
 * §§3-8).
 *
 * - Binds LITERALLY to `127.0.0.1` (never `0.0.0.0`, never a hostname).
 * - A random 32-hex-char token is minted at launch; every request must
 *   carry it as `?token=`, compared in constant time.
 * - Every request's `Host` header must be `127.0.0.1[:port]` or
 *   `localhost[:port]` -- an anti DNS-rebinding check independent of the
 *   token.
 * - Read-only by default: this package itself never writes a file, mutates a
 *   vault, or sends anything but `approvals_list` to a host. Every mutation
 *   goes through the injected {@link AdminActions} (`/api/admin/*`), whose
 *   real implementation lives in `packages/cli` -- including the
 *   `approvals_resolve` frame behind `POST /api/admin/approvals`. Without an
 *   `admin` object, none of those routes exist.
 */

import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { createOplog, acquireLock, LockHeldError, ROOT_USER_ID, type HeldLock } from '@aziz/core';

import type { AdminActions } from './admin-actions.js';
import { buildHealthz } from './routes/system.js';
import { AdminAuditor } from './server/audit.js';
import {
  hostHeaderIsValid,
  principalStore,
  requiredRole,
  resolvePrincipal,
  roleAllows,
  ROOT_PRINCIPAL,
  type DashboardPrincipal,
} from './server/auth.js';
import type { RouteContext } from './server/context.js';
import { isReadOverloadError, WorkerReadStore, type ReadStore } from './server/read-store.js';
import { SECURITY_HEADERS } from './server/csp.js';
import { writeJson } from './server/http.js';
import { dispatch } from './server/router.js';

/**
 * RÉEXPORTS DE COMPATIBILITÉ (ADR-0017).
 *
 * Le découpage a déplacé ces symboles sous `server/`, mais `@aziz/web`'s
 * public entry re-exports this module, and `@aziz/cli`, the test suite and
 * `dashboard-ui`'s type mirror all import them from here. Ils restent donc
 * visibles à l'identique depuis `dashboard-server.js`.
 */
export {
  permissionsForRole,
  requiredRole,
  roleAllows,
  type DashboardPermissions,
  type DashboardPrincipal,
  type MeApiResponse,
} from './server/auth.js';
export {
  buildAgentNow,
  buildAgentSummary,
  buildConfigSummary,
  type AgentNowApiResponse,
  type AgentNowMessage,
  type AgentSummary,
  type ConfigSummaryApiResponse,
} from './routes/agents.js';
export type { AlertsApiEvent, AlertsApiResponse } from './routes/alerts.js';
export type { AgentConsolePage } from './routes/console.js';
export {
  buildGithubPrs,
  type GithubPrCheck,
  type GithubPrItem,
  type GithubPrsApiResponse,
} from './routes/github.js';
export type {
  ApprovalHistoryEntry,
  ApprovalHostView,
  ApprovalsHistoryApiResponse,
} from './routes/approvals.js';
export type { CompanyApiResponse } from './routes/company.js';
export type { BudgetsApiResponse, CostsApiResponse } from './routes/costs.js';
export type {
  JournalApiResponse,
  JournalPageApiResponse,
  JournalSearchApiResponse,
  ThreadsApiResponse,
  TimelineApiResponse,
} from './routes/journal.js';
export type { WatchApiResponse, WatchEventView } from './routes/supervision.js';
export type {
  ClaudeStatusApiResponse,
  HealthzResponse,
  SetupStatusApiResponse,
} from './routes/system.js';
export { pathExists, readJournalTailWindow } from './server/disk-read.js';
export { readJsonBody, writeJson } from './server/http.js';

/** The dashboard's own operational log. */
const log = createOplog('aziz dashboard');

export interface DashboardServerOptions {
  azizHome: string;
  /** First port tried; on `EADDRINUSE` the next one up is tried, and so on. Default 4780. */
  port?: number;
  /** How many ports to try before giving up. Default 20. */
  maxPortAttempts?: number;
  /** Overrides the random token (tests only). */
  token?: string;
  /**
   * Where Claude Code's statusline cache lives (`stdin.<session>.json` files
   * written on every statusline refresh). Default: `~/.claude/hud/cache`.
   * Overridable for tests and non-standard installs.
   */
  claudeHudCacheDir?: string;
  /**
   * Real, mutating admin actions (create agent, connect Slack, read/write
   * agent.yaml, deploy/stop, read memory), injected by the caller. Without
   * it, every `/api/admin/*` and `/api/memory` route answers 404 and the
   * server stays exactly as read-only as it always was.
   */
  admin?: AdminActions;
}

/** How rarely a user's `lastSeenAt` is rewritten. See `touchPrincipal`. */
const LAST_SEEN_THROTTLE_MS = 60_000;

/**
 * Thrown by {@link DashboardServer.start} when another live `aziz dashboard`
 * already owns this `$AZIZ_HOME` (M2): the caller must NOT silently retry on
 * another port -- the port-retry loop exists for a port occupied by
 * something else entirely, not for a second dashboard.
 */
export class DashboardAlreadyRunningError extends Error {
  readonly pid: number | null;
  constructor(pid: number | null) {
    super(
      pid !== null
        ? `un dashboard AZIZ tourne deja pour ce $AZIZ_HOME (pid ${String(pid)})`
        : 'un dashboard AZIZ tourne deja pour ce $AZIZ_HOME (verrou illisible)',
    );
    this.name = 'DashboardAlreadyRunningError';
    this.pid = pid;
  }
}

/** Verrou d'instance sous `$AZIZ_HOME` : un seul dashboard vivant par home (il garde l'invariant « un seul écrivain » d'`admin-audit.ndjson`). */
const DASHBOARD_LOCK_FILE = 'dashboard.lock';

/**
 * Prendre le verrou d'instance du dashboard (M2).
 *
 * `acquireLock` (`@aziz/core`) fait tout le travail : publication atomique,
 * refus d'un lien symbolique, et surtout le verdict sur le détenteur. C'est ce
 * verdict qui change ici. La version précédente ne disposait que de
 * `kill(pid, 0)` sur un `dashboard.lock/pid`, et son commentaire nommait
 * honnêtement le risque résiduel : « un pid recyclé par un process sans rapport
 * aurait l'air vivant et tiendrait le verrou jusqu'à un `rm -r` manuel ». Ce
 * risque n'existe plus, parce que l'heure de démarrage du détenteur est
 * inscrite dans le verrou et vérifiée à la lecture.
 *
 * Toujours PAS de péremption par âge, pour la même raison qu'avant : un
 * dashboard tourne légitimement des jours, donc l'âge ne dit rien. La
 * différence est qu'il n'y a plus rien à compenser.
 */
async function acquireDashboardLock(azizHome: string): Promise<HeldLock> {
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  try {
    return await acquireLock(join(azizHome, DASHBOARD_LOCK_FILE));
  } catch (error) {
    if (error instanceof LockHeldError) throw new DashboardAlreadyRunningError(error.pid);
    throw error;
  }
}

export class DashboardServer {
  private readonly azizHome: string;
  private readonly requestedPort: number;
  private readonly maxPortAttempts: number;
  /**
   * NOT `readonly`: `POST /api/admin/dashboard/rotate-token` replaces it in
   * place, so the browser that asked for the rotation can reload straight
   * onto the new URL instead of waiting for a service restart. Every other
   * path treats it as immutable.
   */
  private authToken: string;
  private readonly admin: AdminActions | undefined;
  private readonly claudeHudCacheDir: string;
  private server: Server | undefined;
  private boundPort: number | undefined;
  /** La piste d'audit administrateur de ce processus (`server/audit.ts`). */
  private readonly auditor: AdminAuditor;
  /** Le verrou d'instance tant qu'il est tenu (`undefined` hors service). */
  private instanceLock: HeldLock | undefined;
  /** Le worker de lecture, cree au demarrage et arrete a l'arret. */
  private reads: ReadStore | undefined;
  /** In-flight fire-and-forget audit writes (see the 401 handler); `stop()` waits for all of them to settle. */
  private readonly pendingAudits = new Set<Promise<void>>();
  /** Last `lastSeenAt` write per user id -- see {@link touchPrincipal}. */
  private readonly lastSeenWrites = new Map<string, number>();
  /**
   * Live console SSE streams, keyed `<principal id>|<agent>` (lot « Console
   * temps réel »).
   *
   * An SSE connection is not a request: it holds a socket, a timer and a
   * poller for as long as a tab is open, and a tab that reloads without
   * closing cleanly leaves the old one behind for a while. Two bounds keep
   * that from accumulating -- one stream per principal per agent
   * ({@link closeExistingConsoleStream} evicts the previous one, which is what
   * makes a reload work rather than fail), and
   * {@link MAX_CONSOLE_STREAMS} across the server.
   */
  private readonly consoleStreams = new Map<string, () => void>();

  constructor(options: DashboardServerOptions) {
    this.azizHome = options.azizHome;
    this.requestedPort = options.port ?? 4780;
    this.maxPortAttempts = options.maxPortAttempts ?? 20;
    this.authToken = options.token ?? randomBytes(16).toString('hex');
    this.admin = options.admin;
    this.claudeHudCacheDir =
      options.claudeHudCacheDir ?? join(homedir(), '.claude', 'hud', 'cache');
    this.auditor = new AdminAuditor(this.azizHome);
  }

  get token(): string {
    return this.authToken;
  }

  get port(): number {
    if (this.boundPort === undefined) {
      throw new Error('dashboard server not started');
    }
    return this.boundPort;
  }

  get url(): string {
    return `http://127.0.0.1:${String(this.port)}/?token=${this.authToken}`;
  }

  /**
   * Take the instance lock (M2, {@link acquireDashboardLock}) FIRST, then
   * bind to `127.0.0.1`, trying the next port up to `maxPortAttempts` times
   * on `EADDRINUSE`. The port-retry loop only ever runs once the lock is
   * ours: it exists for a port occupied by something else, never for a
   * second live dashboard on the same `$AZIZ_HOME` -- that case is refused
   * up front by the lock as a {@link DashboardAlreadyRunningError}, before
   * any port is even tried.
   */
  async start(): Promise<void> {
    const lock = await acquireDashboardLock(this.azizHome);
    this.instanceLock = lock;
    this.reads = new WorkerReadStore(this.azizHome, {
      onWorkerRestarted: ({ reason, pending }) => {
        // Fire-and-forget SUIVI : la promesse rejoint `pendingAudits`, que
        // `stop()` attend, donc l'arrêt ne coupe pas une écriture en cours.
        const written = this.auditor
          .auditSystem('readstore.worker.restarted', { reason, pending })
          .catch(() => undefined);
        this.pendingAudits.add(written);
        void written.finally(() => this.pendingAudits.delete(written));
      },
    });
    try {
      // Le worker de lecture doit etre charge AVANT que le port n'ouvre :
      // creer un fil et y charger un module coute bien plus que les 250 ms
      // qu'une lecture s'autorise, et la premiere requete recevrait donc un
      // 503 « base occupee » alors que rien ne l'est.
      await this.reads.ready();
      let lastError: unknown;
      for (let attempt = 0; attempt < this.maxPortAttempts; attempt += 1) {
        const candidate = this.requestedPort + attempt;
        try {
          await this.listenOn(candidate);
          this.boundPort = candidate;
          return;
        } catch (error) {
          lastError = error;
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
            throw error;
          }
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error('impossible de trouver un port libre pour le dashboard');
    } catch (error) {
      await this.reads.close();
      this.reads = undefined;
      await lock.release();
      this.instanceLock = undefined;
      throw error;
    }
  }

  private listenOn(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        this.handle(req, res).catch((error: unknown) => {
          log.error('internal error handling request', { error });
          if (!res.headersSent) {
            writeJson(res, 500, { error: 'erreur interne' });
          } else {
            res.end();
          }
        });
      });
      const onError = (err: NodeJS.ErrnoException): void => {
        server.removeAllListeners('listening');
        reject(err);
      };
      server.once('error', onError);
      // Literal 127.0.0.1: never 0.0.0.0, never a hostname (phase 6 plan revision 2 §3).
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        this.server = server;
        resolve();
      });
    });
  }

  /**
   * Closes the listening socket (if any), waits for every fire-and-forget
   * audit write still in flight (see the 401 handler) to settle, then
   * releases the instance lock (if held). Safe to call more than once.
   */
  async stop(): Promise<void> {
    // Console streams first: `server.close()` waits for open connections to
    // end, and an SSE stream never ends on its own -- leaving them running
    // would make every `stop()` hang for as long as a tab stayed open.
    for (const close of [...this.consoleStreams.values()]) close();
    this.consoleStreams.clear();

    const server = this.server;
    if (server !== undefined) {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      this.server = undefined;
    }
    if (this.pendingAudits.size > 0) {
      await Promise.allSettled([...this.pendingAudits]);
    }
    if (this.reads !== undefined) {
      await this.reads.close();
      this.reads = undefined;
    }
    if (this.instanceLock !== undefined) {
      // Au pire on n'efface rien : `release` ne touche au fichier que s'il
      // porte encore NOTRE jeton, donc jamais le verrou d'un successeur.
      await this.instanceLock.release().catch(() => undefined);
      this.instanceLock = undefined;
    }
  }

  /** Voir {@link hostHeaderIsValid}. */
  private hostHeaderIsValid(req: IncomingMessage): boolean {
    return hostHeaderIsValid(req, this.boundPort);
  }

  /** Voir {@link resolvePrincipal}. */
  private resolvePrincipal(req: IncomingMessage, url: URL): DashboardPrincipal | null {
    return resolvePrincipal(req, url, this.azizHome, this.authToken);
  }

  /**
   * Stamp `lastSeenAt` for a real user, at most once a minute per account.
   *
   * Fire-and-forget and throttled: this is the "dernière activité" column of
   * a table, and a dashboard polls a dozen routes every few seconds -- an
   * unthrottled write would rewrite `users.json` continuously for a value
   * nobody reads more than once a day. `root` has no row to stamp.
   */
  private touchPrincipal(principal: DashboardPrincipal, now: number): void {
    if (principal.id === ROOT_USER_ID || this.admin === undefined) return;
    const last = this.lastSeenWrites.get(principal.id) ?? 0;
    if (now - last < LAST_SEEN_THROTTLE_MS) return;
    this.lastSeenWrites.set(principal.id, now);
    const pending = this.admin.touchDashboardUser(principal.id).catch(() => undefined);
    this.pendingAudits.add(pending);
    void pending.finally(() => this.pendingAudits.delete(pending));
  }

  /** Journalise une mutation admin. Voir {@link AdminAuditor.auditAdmin}. */
  private auditAdmin(
    type: string,
    agent: string,
    data: Record<string, unknown> = {},
  ): Promise<void> {
    return this.auditor.auditAdmin(type, agent, data);
  }

  /** Journalise un refus. Voir {@link AdminAuditor.auditRefused}. */
  private auditRefused(action: string, agent: string, reason: string): Promise<void> {
    return this.auditor.auditRefused(action, agent, reason);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.hostHeaderIsValid(req)) {
      writeJson(res, 403, { error: 'Host invalide' });
      return;
    }

    const url = new URL(req.url ?? '/', `http://127.0.0.1:${String(this.port)}`);
    const segments = url.pathname.split('/').filter((s) => s.length > 0);
    const isAdminRoute = segments[0] === 'api' && segments[1] === 'admin';

    // Deliberately UNAUTHENTICATED (unlike every other route): a local
    // monitor polling liveness must not need the dashboard's own token, only
    // the same 127.0.0.1-only binding + Host check every other route gets.
    // Response is minimal by design -- no journal content, no agent names
    // beyond counts, nothing an unauthenticated caller shouldn't see.
    if (req.method === 'GET' && segments.length === 1 && segments[0] === 'healthz') {
      const { body, httpStatus } = await buildHealthz(this.azizHome, Date.now());
      writeJson(res, httpStatus, body);
      return;
    }

    // PUBLIC (still 127.0.0.1-only + Host-checked): the bundle's `index.html`
    // and its hashed assets. Both are public CODE with no fleet data in them,
    // and the browser requests the assets from the HTML's own src/href, which
    // carries no token. Found live: the very first React deploy rendered a
    // blank page on a 401'd module script.
    //
    // The INDEX joined them with per-user tokens (lot « Utilisateurs &
    // rôles »). Two reasons, both load-bearing:
    //  - The login screen has to exist. A colleague arriving at `http://…/`
    //    with no token must get a form, not a raw `{"error": …}` JSON body --
    //    and the server cannot serve them a form from behind the very gate
    //    they are trying to pass.
    //  - The token no longer lives in the address bar. It is scrubbed after
    //    capture and kept in the tab's `sessionStorage`, so the DOCUMENT
    //    request that a reload issues carries no credential at all; only the
    //    XHRs that follow do. Gating the document would make F5 a logout.
    // Every data route below stays token-gated, and now role-gated too.
    const isPublicAsset =
      req.method === 'GET' && (segments.length === 0 || segments[0] === 'assets');

    const principal = isPublicAsset ? ROOT_PRINCIPAL : this.resolvePrincipal(req, url);

    if (principal === null) {
      if (isAdminRoute) {
        const agent = url.searchParams.get('agent') ?? 'inconnu';
        // Fire-and-forget: a 401 must stay as instant as it always was (a
        // GET/DELETE carrying a body, combined with a SLOW handler, trips
        // Node's own bad-request handling on the underlying socket -- found
        // live). `auditRefused` already never throws; `stop()` still waits
        // for this to settle before it returns, so no write is ever lost.
        const pending = this.auditRefused('unauthorized', agent, `401 sur ${url.pathname}`);
        this.pendingAudits.add(pending);
        void pending.finally(() => this.pendingAudits.delete(pending));
      }
      writeJson(res, 401, { error: 'jeton manquant ou invalide' });
      return;
    }

    // Everything below runs with the principal in scope, so `auditAdmin`
    // never has to be told who is asking.
    await principalStore.run(principal, async () => {
      // AUTHORIZATION, before dispatch and fail-closed: a route reached from
      // here has already been checked against the caller's role, and a route
      // added tomorrow inherits `requiredRole`'s default (`operator` to
      // mutate, `viewer` to read) instead of being open by omission.
      const needed = requiredRole(segments, req.method ?? 'GET');
      if (!isPublicAsset && !roleAllows(principal.role, needed)) {
        await this.auditRefused(
          'forbidden',
          url.searchParams.get('agent') ?? 'inconnu',
          `403 sur ${req.method ?? 'GET'} ${url.pathname} (role ${principal.role}, ${needed} requis)`,
        );
        writeJson(res, 403, { error: 'droits insuffisants' });
        return;
      }
      this.touchPrincipal(principal, Date.now());
      try {
        await this.route(req, res, url, segments, principal);
      } catch (error) {
        // « Base occupee » est le SEUL echec traduit ici, et il l'est en un
        // seul endroit pour qu'une route ajoutee demain en herite. Ce n'est
        // pas une panne : la lecture est partie dans le worker
        // (`server/read-store.ts`), elle n'a pas repondu dans le delai qu'un
        // NAVIGATEUR accepte d'attendre, et les memes donnees seront la au
        // coup suivant. Pendant tout ce temps le serveur a continue de
        // repondre : c'est ce qui a change. Si l'entete a deja ete envoye, il
        // n'y a plus de statut a changer : on laisse remonter vers le `.catch`
        // du serveur.
        if (!isReadOverloadError(error) || res.headersSent) throw error;
        res.writeHead(503, {
          ...SECURITY_HEADERS,
          'content-type': 'application/json; charset=utf-8',
          'retry-after': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))),
        });
        res.end(
          JSON.stringify({ error: 'base occupee, reessayez', retryAfterMs: error.retryAfterMs }),
        );
      }
    });
  }

  /**
   * Le worker de lecture. `start()` le cree ; y arriver sans lui voudrait dire
   * qu'une requete est servie par un serveur qui n'ecoute pas encore, ce qui
   * est un defaut de cablage et non un cas a degrader.
   */
  private readStore(): ReadStore {
    const reads = this.reads;
    if (reads === undefined) throw new Error('dashboard : ReadStore absent (start() non appele)');
    return reads;
  }

  /**
   * Ce que le serveur met a disposition d'un module de domaine
   * (`server/context.ts`). Construit une fois par requete, synchroniquement.
   */
  private routeContext(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    segments: string[],
    principal: DashboardPrincipal,
    now: number,
  ): RouteContext {
    return {
      req,
      res,
      url,
      segments,
      method: req.method ?? 'GET',
      principal,
      now,
      azizHome: this.azizHome,
      reads: this.readStore(),
      admin: this.admin,
      claudeHudCacheDir: this.claudeHudCacheDir,
      consoleStreams: this.consoleStreams,
      adoptToken: (token: string) => {
        this.authToken = token;
      },
      auditAdmin: (type, agent, data) => this.auditor.auditAdmin(type, agent, data),
      auditRefused: (action, agent, reason) => this.auditor.auditRefused(action, agent, reason),
    };
  }

  /**
   * Every route, dispatched once the caller is authenticated AND authorized.
   * La table par domaine vit dans `server/router.ts` (ADR-0017) ; ce fichier
   * ne fait plus que lui remettre le contexte de la requete.
   */
  private route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    segments: string[],
    principal: DashboardPrincipal,
  ): Promise<void> {
    return dispatch(this.routeContext(req, res, url, segments, principal, Date.now()));
  }
}
