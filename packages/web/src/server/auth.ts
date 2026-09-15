/**
 * Qui est l'appelant, et à quoi a-t-il droit.
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017) : le principal, le
 * rang des rôles, {@link ADMIN_ONLY_PATHS}, {@link requiredRole} et la
 * résolution du jeton. L'ordre d'évaluation (Host, puis jeton, puis rôle) est
 * appliqué par `router.ts`, jamais par une route.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import {
  createOplog,
  findUserByToken,
  readUsersFileSync,
  ROOT_USER_ID,
  type DashboardRole,
} from '@aziz/core';

/**
 * Who a request is, once its token has been resolved (lot « Utilisateurs &
 * rôles »). Either the implicit `root` account behind
 * `$AZIZ_HOME/dashboard.token`, or one active row of `users.json`.
 */
export interface DashboardPrincipal {
  id: string;
  name: string;
  role: DashboardRole;
}

/** `root` is always an admin: it is the token file, and the token file is the emergency door. */
export const ROOT_PRINCIPAL: DashboardPrincipal = {
  id: ROOT_USER_ID,
  name: 'root',
  role: 'admin',
};

const ROLE_RANK: Record<DashboardRole, number> = { viewer: 0, operator: 1, admin: 2 };

/** True when `role` is at least as privileged as `required`. */
export function roleAllows(role: DashboardRole, required: DashboardRole): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

/**
 * The MUTATING routes reserved to `admin`. Everything else that mutates is
 * open to `operator`, and every read is open to `viewer`.
 *
 * The four entries are the ones an operator must not be able to do without a
 * second pair of eyes: change who has access, kill everybody's access, throw
 * an agent's whole directory into `archive/`, and rewrite the SHARED team
 * memory (`consolidate` merges and evicts entries in `memory/team.sqlite`,
 * which every agent reads at the start of every session).
 *
 * The `deny` rules of an agent's policy are the fifth admin-only mutation,
 * but they cannot be recognised from the path -- `POST /api/admin/policy`
 * carries them in its body -- so that one is enforced inside
 * `handlePatchPolicy` (`routes/policy.ts`).
 */
export const ADMIN_ONLY_PATHS: readonly string[] = [
  'api/admin/dashboard/rotate-token',
  'api/admin/agents/archive',
  'api/admin/memory/consolidate',
  // Turning a workflow on or off changes what the fleet does WITHOUT anyone
  // asking, every night, forever. `run`/`cancel`/`retry` act on one run and
  // stay `operator`; these two are the standing decision, so they are admin.
  'api/admin/workflows/enable',
  'api/admin/workflows/disable',
  // Lot 4: writing a definition IS deciding what the fleet does on its own,
  // exactly like enabling one. `validate` and `dry-run` write nothing and
  // stay `operator`.
  'api/admin/workflows/save',
  'api/admin/workflows/import-example',
  'api/admin/workflows/restore',
  // ADR-0011 §11: a backup writes every secret of the fleet to disk (the age
  // identities travel with it, unencrypted unless a recipient is configured).
  // That is an admin decision, not an operator one -- and it is the ONLY
  // mutating backup route: there is no restore and no upgrade from the UI.
  'api/admin/backup/create',
  'api/admin/backup/verify',
];

/** `/api/admin/users`, and everything under it, is admin-only in BOTH directions (reads included). */
function isUsersPath(path: string): boolean {
  return path === 'api/admin/users' || path.startsWith('api/admin/users/');
}

/**
 * `/api/admin/backups` is admin-only in BOTH directions too: the listing names
 * absolute paths on the operator's machine and says which archives are
 * unencrypted -- i.e. exactly where the fleet's secrets are lying in clear.
 * A `viewer` has no business being handed that map.
 */
function isBackupsPath(path: string): boolean {
  return path === 'api/admin/backups';
}

/**
 * `GET /api/agents/<name>/console…` -- the live console of an agent, which is
 * `operator`, not `viewer` (lot « Console temps réel »).
 *
 * Every other read on this server is a PROJECTION of what an agent did: a
 * thread summary, a cost, an event type. The console is the thing itself --
 * the assistant's raw text, the tool inputs it was given, the first 2 KB of
 * what each tool answered, and the host's own stderr. Redaction bounds what a
 * line may contain, but it cannot make the content less privileged: the
 * contents of a repository, a customer's message and an internal deliberation
 * all flow through it verbatim. A `viewer` is someone trusted to watch the
 * fleet's behaviour, not to read over an agent's shoulder, so this is the one
 * read on the server that costs more than `viewer`.
 */
function isAgentConsolePath(segments: readonly string[]): boolean {
  return (
    segments.length >= 4 &&
    segments[0] === 'api' &&
    segments[1] === 'agents' &&
    segments[3] === 'console'
  );
}

/**
 * The minimum role a request needs. Authorization is decided HERE, before
 * dispatch, so no route can be reached by forgetting to guard it.
 *
 * Reading is `viewer` and writing is `operator` by default; the exceptions
 * are {@link ADMIN_ONLY_PATHS} and the user-management routes, whose READS
 * are privileged too (the list names every human with access), and the agent
 * console, whose reads are `operator` (see {@link isAgentConsolePath}).
 */
export function requiredRole(segments: readonly string[], method: string): DashboardRole {
  const path = segments.join('/');
  if (isUsersPath(path) || isBackupsPath(path)) return 'admin';
  if (isAgentConsolePath(segments)) return 'operator';
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  if (ADMIN_ONLY_PATHS.includes(path)) return 'admin';
  return 'operator';
}

/** What the UI may render, derived from the role. The server stays the source of truth. */
export interface DashboardPermissions {
  /** Any mutation at all (`operator` and above). */
  mutate: boolean;
  manageUsers: boolean;
  rotateRootToken: boolean;
  archiveAgents: boolean;
  editDenyRules: boolean;
  consolidateMemory: boolean;
  /** Read the backup listing and press « Sauvegarder maintenant » (ADR-0011: admin, both directions). */
  manageBackups: boolean;
}

export function permissionsForRole(role: DashboardRole): DashboardPermissions {
  const isAdmin = role === 'admin';
  return {
    mutate: roleAllows(role, 'operator'),
    manageUsers: isAdmin,
    rotateRootToken: isAdmin,
    archiveAgents: isAdmin,
    editDenyRules: isAdmin,
    consolidateMemory: isAdmin,
    manageBackups: isAdmin,
  };
}

/** `GET /api/me` -- who the caller is and what the server will let them do. */
export interface MeApiResponse extends DashboardPrincipal {
  permissions: DashboardPermissions;
}

/**
 * The principal of the request currently being served.
 *
 * An `AsyncLocalStorage` rather than a parameter threaded through ~120
 * handlers and ~200 `auditAdmin` call sites: the requirement is that EVERY
 * audit line carries its actor, and a parameter that must be passed at two
 * hundred places is a requirement that will be violated the first time a
 * route is added. A request-scoped store cannot be forgotten, and (unlike an
 * instance field) it is correct under concurrent requests.
 */
export const principalStore = new AsyncLocalStorage<DashboardPrincipal>();

/** Timing-safe equality for two ordinary (non-hex) strings, via UTF-8 buffers. */
function stringsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Strict Host check: `127.0.0.1[:port]` or `localhost[:port]` only (anti DNS-rebinding). */
export function hostHeaderIsValid(req: IncomingMessage, boundPort: number | undefined): boolean {
  const host = req.headers.host;
  if (host === undefined) return false;
  const allowed = new Set([
    '127.0.0.1',
    'localhost',
    ...(boundPort !== undefined
      ? [`127.0.0.1:${String(boundPort)}`, `localhost:${String(boundPort)}`]
      : []),
  ]);
  return allowed.has(host);
}

/**
 * Token from `?token=` OR the `x-aziz-token` header -- either is accepted,
 * both compared constant-time.
 *
 * ONE token per request, never two: a `?token=` that is present but wrong
 * fails outright instead of falling back to the header. Mixing the two
 * would make "which credential did this request actually use?" unanswerable
 * from the audit trail.
 */
function presentedToken(req: IncomingMessage, url: URL): string | undefined {
  const fromQuery = url.searchParams.get('token');
  if (fromQuery !== null) return fromQuery;
  const headerRaw = req.headers['x-aziz-token'];
  return Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
}

/**
 * Resolve the request's {@link DashboardPrincipal}, or `null` for a 401.
 *
 * Two credentials are accepted, in this order:
 *  1. `$AZIZ_HOME/dashboard.token` -- the historical shared token, which
 *     maps to the implicit `root` admin. Existing installs, existing URLs
 *     and existing scripts keep working with no migration at all.
 *  2. An ACTIVE row of `users.json`, matched on `sha256(token)` in
 *     constant time. A disabled row never matches, so disabling somebody
 *     takes effect on their very next request.
 *
 * `users.json` is re-read per request on purpose: it is a tiny local file,
 * and caching it would mean a revoked account kept working until some TTL
 * expired -- exactly the property revocation must not have. The read is
 * SYNCHRONOUS: see `readUsersFileSync`'s own note -- a 401 must be written
 * without ever yielding to the event loop, or a GET carrying a body gets a
 * spurious 400 from Node's bad-request handling instead.
 */
export function resolvePrincipal(
  req: IncomingMessage,
  url: URL,
  azizHome: string,
  authToken: string,
): DashboardPrincipal | null {
  const presented = presentedToken(req, url);
  if (presented === undefined) return null;
  if (stringsEqual(presented, authToken)) return ROOT_PRINCIPAL;
  let file;
  try {
    file = readUsersFileSync(azizHome);
  } catch (error) {
    // A malformed users.json must not silently downgrade everybody to
    // "unauthenticated with a valid root token" -- root already matched
    // above, so the only thing left to do is refuse and say so in the log.
    createOplog('aziz dashboard').error('users.json illisible', { error });
    return null;
  }
  const user = findUserByToken(file, presented);
  if (user === undefined) return null;
  return { id: user.id, name: user.name, role: user.role };
}
