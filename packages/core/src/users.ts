/**
 * `$AZIZ_HOME/users.json` -- the dashboard's human accounts.
 *
 * WHY TOKENS AND NOT PASSWORDS (ADR-0009). The dashboard binds literally to
 * `127.0.0.1`, checks `Host`, and has always authenticated with one shared
 * bearer token minted into `$AZIZ_HOME/dashboard.token`. Adding several
 * humans to it needs exactly one new thing: telling them apart. A password
 * database would add a KDF, a reset flow, a session cookie and a CSRF story
 * to a surface that has none of those today, and buys nothing a per-user
 * bearer token does not already buy on a loopback-only server. So each human
 * gets their own random token; only its SHA-256 is stored, and the clear
 * token is shown exactly once, at creation or rotation.
 *
 * COMPAT. `dashboard.token` keeps working and maps to an implicit `root`
 * user with the `admin` role. Nothing migrates, no existing URL breaks, and a
 * home that never runs `aziz users add` behaves exactly as it did before.
 *
 * WRITES ARE ATOMIC (temp file + `rename`) and the file is `0600`: it holds
 * password-equivalent material (hashes) and the role assignment that gates
 * every mutation.
 *
 * CONCURRENCY. Read-modify-write, not a transaction: the CLI and the
 * dashboard process can both write this file. On a single operator's laptop
 * the last writer wins, which is the same guarantee `agent.yaml` and
 * `dashboard.token` already give. A lost update here costs one re-run of
 * `aziz users …`, never a corrupted file -- `rename` is atomic, so a reader
 * sees the old file or the new one, never a half-written one.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The three roles, from least to most privileged. */
export const DASHBOARD_ROLES = ['viewer', 'operator', 'admin'] as const;

export type DashboardRole = (typeof DASHBOARD_ROLES)[number];

/** `users.json`, relative to `$AZIZ_HOME`. */
export const USERS_FILE = 'users.json';

/** Type guard for a role arriving from the wire or a CLI argument. */
export function isDashboardRole(value: unknown): value is DashboardRole {
  return typeof value === 'string' && (DASHBOARD_ROLES as readonly string[]).includes(value);
}

/**
 * One human with access to the dashboard.
 *
 * `tokenHash` is the SHA-256 (hex) of the clear token. The clear token is
 * never stored, never journaled, and never returned by any read path -- it
 * exists only in the response that created or rotated it.
 */
export interface DashboardUser {
  /** 16 hex chars. Stable for the account's life, and used as a URL path segment. */
  id: string;
  name: string;
  email?: string;
  role: DashboardRole;
  /** SHA-256 (hex) of the clear token. */
  tokenHash: string;
  createdAt: string;
  /** Principal id that created the account (`root` for the token file, or another user's id). */
  createdBy: string;
  /** Set when the account is disabled. Accounts are never deleted, so the audit trail stays readable. */
  disabledAt?: string;
  /** Last time a request authenticated as this user (throttled, see the dashboard server). */
  lastSeenAt?: string;
}

export interface UsersFile {
  version: 1;
  users: DashboardUser[];
}

/** A user as it leaves the process: same shape minus the hash, which never travels. */
export type PublicDashboardUser = Omit<DashboardUser, 'tokenHash'>;

/** The implicit account behind `$AZIZ_HOME/dashboard.token`. Always `admin`, never listed in `users.json`. */
export const ROOT_USER_ID = 'root';

const ID_PATTERN = /^[0-9a-f]{16}$/;
const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/** True for a string shaped like a user id -- checked before it is used as a path segment. */
export function isDashboardUserId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/** True for a string shaped like a dashboard token (root's or a user's -- they share one shape). */
export function isDashboardToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** A fresh account id: 16 hex chars, safe as a URL path segment. */
export function newDashboardUserId(): string {
  return randomBytes(8).toString('hex');
}

/** A fresh clear token: 32 hex chars, the same shape `dashboard.token` has always had. */
export function newDashboardToken(): string {
  return randomBytes(16).toString('hex');
}

/** SHA-256 (hex) of a clear token. The only representation that ever reaches disk. */
export function hashDashboardToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time equality for two hex digests of the same algorithm. */
function digestsEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return timingSafeEqual(bufA, bufB);
}

/** Strip the hash: what every list/read path returns. */
export function toPublicUser(user: DashboardUser): PublicDashboardUser {
  // Built by copy rather than by destructuring-and-rest: an explicit field
  // list cannot silently start leaking a secret field added later.
  return {
    id: user.id,
    name: user.name,
    ...(user.email !== undefined ? { email: user.email } : {}),
    role: user.role,
    createdAt: user.createdAt,
    createdBy: user.createdBy,
    ...(user.disabledAt !== undefined ? { disabledAt: user.disabledAt } : {}),
    ...(user.lastSeenAt !== undefined ? { lastSeenAt: user.lastSeenAt } : {}),
  };
}

/** True when the account can still authenticate. */
export function isUserActive(user: DashboardUser): boolean {
  return user.disabledAt === undefined;
}

function usersPath(azizHome: string): string {
  return join(azizHome, USERS_FILE);
}

/**
 * Read `users.json`. A home that never created a user reads as an empty
 * file rather than an error: no user is the normal state of every existing
 * installation, and `root` alone is a complete, working configuration.
 *
 * A malformed file is an error, deliberately: silently treating unreadable
 * JSON as "no users" would silently downgrade everyone's access to `root`
 * only, which is exactly the sort of quiet failure an access-control file
 * must not have.
 */
export async function readUsersFile(azizHome: string): Promise<UsersFile> {
  let raw: string;
  try {
    raw = await readFile(usersPath(azizHome), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, users: [] };
    throw error;
  }
  return parseUsersFile(azizHome, raw);
}

/**
 * The same read, SYNCHRONOUSLY.
 *
 * The dashboard authenticates every single request against this file, and its
 * 401 path must answer without ever yielding to the event loop: an `await`
 * between reading the request and writing the response leaves a GET-with-body
 * (which the CLI and the test suite both send) sitting on the socket long
 * enough for Node's own bad-request handling to answer 400 first -- a real bug
 * found live, and the reason the shared-token check was synchronous too.
 *
 * The cost is a `readFileSync` of a file that holds a handful of accounts on a
 * loopback-only server. That is the right trade: correctness of the refusal
 * path over microseconds of event-loop time.
 */
export function readUsersFileSync(azizHome: string): UsersFile {
  let raw: string;
  try {
    raw = readFileSync(usersPath(azizHome), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, users: [] };
    throw error;
  }
  return parseUsersFile(azizHome, raw);
}

function parseUsersFile(azizHome: string, raw: string): UsersFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${usersPath(azizHome)} : JSON invalide`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${usersPath(azizHome)} : objet attendu`);
  }
  const file = parsed as Partial<UsersFile>;
  if (file.version !== 1) {
    throw new Error(`${usersPath(azizHome)} : version ${String(file.version)} inconnue`);
  }
  if (!Array.isArray(file.users)) {
    throw new Error(`${usersPath(azizHome)} : champ "users" absent ou invalide`);
  }
  return { version: 1, users: file.users };
}

/**
 * Serialize every read-modify-write of `users.json` inside this process.
 *
 * FOUND BY A TEST, and it was real: the dashboard stamps `lastSeenAt` on the
 * same request that creates a user, so the stamp's READ could happen before
 * the creation's WRITE and its own write would then put the file back without
 * the new account. `rename` makes each write atomic, but atomic writes do not
 * make a read-modify-write pair atomic -- this queue does.
 *
 * In-process only: `aziz users …` runs in a different process, where the
 * last writer still wins. That residual race costs one re-run of a CLI
 * command and is documented in this module's header; it is not worth a lock
 * file on a single operator's laptop.
 */
let usersWriteQueue: Promise<unknown> = Promise.resolve();

function serializeUsersWrite<T>(fn: () => Promise<T>): Promise<T> {
  const next = usersWriteQueue.then(fn, fn);
  usersWriteQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/** Write `users.json` atomically (temp file + `rename`), `0600`. */
export async function writeUsersFile(azizHome: string, file: UsersFile): Promise<void> {
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const target = usersPath(azizHome);
  const tmp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
}

/**
 * Find the ACTIVE user a clear token authenticates as, comparing hashes in
 * constant time. A disabled account never matches, so disabling is immediate
 * -- the next request from that token is a 401.
 *
 * The loop deliberately does not `break` on the first match: an early return
 * would make the response time depend on the matching account's position in
 * the file.
 */
export function findUserByToken(file: UsersFile, token: string): DashboardUser | undefined {
  const hash = hashDashboardToken(token);
  let found: DashboardUser | undefined;
  for (const user of file.users) {
    const match = digestsEqual(hash, user.tokenHash);
    if (match && isUserActive(user) && found === undefined) found = user;
  }
  return found;
}

export function findUserById(file: UsersFile, id: string): DashboardUser | undefined {
  return file.users.find((user) => user.id === id);
}

/**
 * How many MANAGED admin accounts are still active.
 *
 * `root` is not counted, on purpose (ADR-0009): it is the emergency door on
 * disk, not an account somebody administers. Counting it would let the last
 * managed admin be demoted and leave the dashboard administrable only by
 * whoever can read `$AZIZ_HOME/dashboard.token` -- which is a recovery path,
 * not an access-control policy. The guard below therefore protects the last
 * managed admin; `root` guarantees the operator is never fully locked out
 * even so.
 */
export function activeAdminCount(file: UsersFile): number {
  return file.users.filter((user) => user.role === 'admin' && isUserActive(user)).length;
}

/**
 * Would this change empty the managed admin set? Returns the French refusal
 * message, or `undefined` when the change is allowed.
 *
 * `nextRole`/`nextActive` describe the state the account would be left in.
 */
export function lastAdminRefusal(
  file: UsersFile,
  target: DashboardUser,
  next: { role?: DashboardRole; active?: boolean },
): string | undefined {
  const nextRole = next.role ?? target.role;
  const nextActive = next.active ?? isUserActive(target);
  const staysAdmin = nextRole === 'admin' && nextActive;
  if (staysAdmin) return undefined;
  const wasAdmin = target.role === 'admin' && isUserActive(target);
  if (!wasAdmin) return undefined;
  if (activeAdminCount(file) > 1) return undefined;
  return 'dernier administrateur actif : impossible de le desactiver ou de le retrograder';
}

export interface CreateDashboardUserParams {
  name: string;
  email?: string | undefined;
  role: DashboardRole;
  /** Principal id doing the creating. */
  createdBy: string;
}

/** A mutation's outcome: the stored account, plus the clear token when one was minted. */
export interface DashboardUserMutation {
  ok: boolean;
  error?: string | undefined;
  user?: PublicDashboardUser | undefined;
  /** Present ONLY on create and rotate, and only in that one response. */
  token?: string | undefined;
}

/**
 * Create an account and mint its token. The clear token comes back once, in
 * this return value, and is never persisted anywhere.
 */
export async function createDashboardUser(
  azizHome: string,
  params: CreateDashboardUserParams,
  now: Date = new Date(),
): Promise<DashboardUserMutation> {
  const name = params.name.trim();
  if (name === '') return { ok: false, error: 'nom requis' };
  return serializeUsersWrite(async () => {
    const file = await readUsersFile(azizHome);
    if (file.users.some((user) => user.name === name && isUserActive(user))) {
      return { ok: false, error: `un utilisateur actif s appelle deja "${name}"` };
    }
    const email = params.email?.trim();
    const token = newDashboardToken();
    const user: DashboardUser = {
      id: newDashboardUserId(),
      name,
      ...(email !== undefined && email !== '' ? { email } : {}),
      role: params.role,
      tokenHash: hashDashboardToken(token),
      createdAt: now.toISOString(),
      createdBy: params.createdBy,
    };
    file.users.push(user);
    await writeUsersFile(azizHome, file);
    return { ok: true, user: toPublicUser(user), token };
  });
}

/** Mint a NEW token for an existing account, invalidating the old one immediately. */
export async function rotateDashboardUserToken(
  azizHome: string,
  id: string,
): Promise<DashboardUserMutation> {
  return serializeUsersWrite(async () => {
    const file = await readUsersFile(azizHome);
    const user = findUserById(file, id);
    if (user === undefined) return { ok: false, error: 'utilisateur inconnu' };
    const token = newDashboardToken();
    user.tokenHash = hashDashboardToken(token);
    await writeUsersFile(azizHome, file);
    return { ok: true, user: toPublicUser(user), token };
  });
}

/**
 * Disable or re-enable an account. Disabling is a soft delete -- the row
 * stays so the audit trail keeps resolving the actor id it recorded.
 */
export async function setDashboardUserDisabled(
  azizHome: string,
  id: string,
  disabled: boolean,
  now: Date = new Date(),
): Promise<DashboardUserMutation> {
  return serializeUsersWrite(async () => {
    const file = await readUsersFile(azizHome);
    const user = findUserById(file, id);
    if (user === undefined) return { ok: false, error: 'utilisateur inconnu' };
    const refusal = lastAdminRefusal(file, user, { active: !disabled });
    if (refusal !== undefined) return { ok: false, error: refusal };
    if (disabled) user.disabledAt = now.toISOString();
    else delete user.disabledAt;
    await writeUsersFile(azizHome, file);
    return { ok: true, user: toPublicUser(user) };
  });
}

export async function setDashboardUserRole(
  azizHome: string,
  id: string,
  role: DashboardRole,
): Promise<DashboardUserMutation> {
  return serializeUsersWrite(async () => {
    const file = await readUsersFile(azizHome);
    const user = findUserById(file, id);
    if (user === undefined) return { ok: false, error: 'utilisateur inconnu' };
    const refusal = lastAdminRefusal(file, user, { role });
    if (refusal !== undefined) return { ok: false, error: refusal };
    user.role = role;
    await writeUsersFile(azizHome, file);
    return { ok: true, user: toPublicUser(user) };
  });
}

/**
 * Record that `id` was seen just now. Never throws: a failed liveness stamp
 * must not turn a served request into an error, and the value is a comfort
 * column in a table, not an access-control input.
 */
export async function touchDashboardUser(
  azizHome: string,
  id: string,
  now: Date = new Date(),
): Promise<void> {
  return serializeUsersWrite(async () => {
    try {
      const file = await readUsersFile(azizHome);
      const user = findUserById(file, id);
      if (user === undefined) return;
      user.lastSeenAt = now.toISOString();
      await writeUsersFile(azizHome, file);
    } catch {
      // Deliberately swallowed -- see the doc comment.
    }
  });
}

/** Every account, hashes stripped, in creation order. */
export async function listDashboardUsers(azizHome: string): Promise<PublicDashboardUser[]> {
  const file = await readUsersFile(azizHome);
  return file.users.map(toPublicUser);
}
