/**
 * `AdminServer` -- the admin API of `azizd` (phase 2, lot A/C).
 *
 * HTTP over a UNIX SOCKET only (`$AZIZ_HOME/azizd.sock`), never a TCP port
 * (plan phase-2 rev. 2): access control is the socket file's own permissions
 * (`0600`, parent directory `0700`), not a bearer token. A stale socket left
 * behind by a crashed previous run is removed before `listen()`.
 *
 * Agent lifecycle/logs are delegated to an injected {@link DaemonBackend}
 * (implemented for real against Docker in the container-manager lot; a
 * minimal local-process implementation lives in `./backend.ts` for now).
 * Audit reads bypass the backend entirely and open the agent's *real*
 * `FileEventJournal` directly, through an injected `agentDir(name)` --
 * exactly the on-disk layout `@aziz/agent-host` already uses.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

import { agentDirLayout, ensureJournalHmacKey } from '@aziz/agent-host';
import { createOplog, AgeFileVault, FileEventJournal, type AuditEvent } from '@aziz/core';

import type {
  AgentSummary,
  ApiError,
  DaemonHealth,
  LifecycleRequest,
  LifecycleResponse,
} from './api-types.js';

/** Agent names: lowercase, alphanumeric + hyphen, must start with a letter, 1-32 chars. Guards against path traversal. */
const AGENT_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** `?tail=` when the caller says nothing. */
const DEFAULT_LOG_TAIL = 200;
/**
 * Hard ceiling on `?tail=`. Docker streams the whole log for a large value and
 * the response is buffered in memory here, so an unbounded `tail` is a free
 * memory-exhaustion lever on the daemon through the admin socket.
 */
const MAX_LOG_TAIL = 10_000;

/**
 * Hard ceiling on `?limit=` for the audit route. Same lever as
 * {@link MAX_LOG_TAIL}: `journal.read` buffers the whole matched slice in
 * memory before it is serialized, so an unbounded `limit` is a free
 * memory-exhaustion vector through the admin socket.
 */
const MAX_AUDIT_LIMIT = 10_000;

/**
 * Hard cap on the admin request body -- the only body this API ever expects
 * is `{ action: "..." }` for `POST /agents/:name/lifecycle`. Same shape as
 * `packages/web/src/dashboard-server.ts`'s `MAX_ADMIN_BODY_BYTES`: generous
 * for that tiny payload, small enough to never be a DoS vector. The socket
 * is 0600, but that only rules out a remote attacker -- a local one (any
 * process running as this user) could otherwise stream an unbounded body and
 * exhaust the daemon's memory before `JSON.parse` ever runs.
 */
const MAX_ADMIN_BODY_BYTES = 256 * 1024;

const LIFECYCLE_ACTIONS: ReadonlySet<string> = new Set([
  'start',
  'stop',
  'restart',
  'freeze',
  'thaw',
]);

/** Thrown to produce a specific HTTP status; message is safe to send to the client (never a stack trace). */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** Thrown by a {@link DaemonBackend} (or audit lookup) when the named agent does not exist. */
export class AgentNotFoundError extends HttpError {
  constructor(name: string) {
    super(404, `agent inconnu : ${name}`);
    this.name = 'AgentNotFoundError';
  }
}

/**
 * Agent lifecycle/logs operations, injected into {@link AdminServer}.
 *
 * Implemented for real against Docker in the container-manager lot; a
 * minimal "local process" implementation lives in `./backend.ts`.
 */
export interface DaemonBackend {
  /** Docker connectivity check (or a static "not applicable" for a backend that has no Docker dependency). */
  health(): Promise<{ docker: DaemonHealth['docker'] }>;
  listAgents(): Promise<AgentSummary[]>;
  /** Throws {@link AgentNotFoundError} for an unknown agent. */
  lifecycle(name: string, request: LifecycleRequest): Promise<LifecycleResponse>;
  /** Throws {@link AgentNotFoundError} for an unknown agent. Returns '' when no log exists yet. */
  logs(name: string, tail: number): Promise<string>;
}

export interface AdminServerOptions {
  /** Path to the unix socket, e.g. `$AZIZ_HOME/azizd.sock`. */
  socketPath: string;
  backend: DaemonBackend;
  /** Resolve an agent's on-disk root directory (same layout `agentDirLayout` expects). */
  agentDir: (name: string) => string;
  /** Reported in `DaemonHealth.version`. Defaults to `'0.0.1'`. */
  version?: string;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function writeApiError(res: ServerResponse, status: number, message: string): void {
  const body: ApiError = { error: message };
  writeJson(res, status, body);
}

/**
 * `?tail=` -> a line count in `[1, MAX_LOG_TAIL]`. Absent means
 * {@link DEFAULT_LOG_TAIL}; a value above the ceiling is clamped to it; a
 * value that is not a positive integer is a client error (400) rather than a
 * silent fallback, so a typo is reported instead of returning the wrong slice.
 */
function parseTail(raw: string | null): number {
  if (raw === null || raw === '') return DEFAULT_LOG_TAIL;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new HttpError(400, `tail invalide : ${JSON.stringify(raw)} (entier > 0 attendu)`);
  }
  return Math.min(parsed, MAX_LOG_TAIL);
}

/** A non-negative integer query parameter, or a 400. */
function parseNonNegativeInt(raw: string, label: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new HttpError(400, `${label} invalide : ${JSON.stringify(raw)} (entier >= 0 attendu)`);
  }
  return parsed;
}

/**
 * Read and parse a JSON request body, enforcing `Content-Type` and
 * {@link MAX_ADMIN_BODY_BYTES} (M18: the old version accumulated chunks with
 * no byte counter and no content-type check at all -- an unbounded body sent
 * over the admin socket by any local process would grow this array without
 * limit). Mirrors `packages/web/src/dashboard-server.ts`'s `readJsonBody`.
 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'];
  if (
    typeof contentType !== 'string' ||
    !contentType.toLowerCase().startsWith('application/json')
  ) {
    throw new HttpError(400, 'Content-Type doit etre application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    total += chunk.length;
    if (total > MAX_ADMIN_BODY_BYTES) {
      // Stop reading immediately rather than draining the rest of an
      // oversized body -- throwing out of the `for await` breaks the loop
      // without touching the socket. `req.destroy()` here would kill the
      // whole duplex connection before `res` gets a chance to write the 413
      // ("socket hang up" on the client instead of the intended status).
      throw new HttpError(
        413,
        `corps de requete trop volumineux (> ${String(MAX_ADMIN_BODY_BYTES)} octets)`,
      );
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim() === '') return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'corps JSON invalide');
  }
}

/** `node:http` admin server listening on a unix socket, per the api-types.ts contract. */
export class AdminServer {
  private readonly socketPath: string;
  private readonly backend: DaemonBackend;
  private readonly agentDirFn: (name: string) => string;
  private readonly version: string;
  private readonly startedAt = Date.now();
  private server: Server | undefined;

  constructor(options: AdminServerOptions) {
    this.socketPath = options.socketPath;
    this.backend = options.backend;
    this.agentDirFn = options.agentDir;
    this.version = options.version ?? '0.0.1';
  }

  /** Remove a stale socket, create the parent dir 0700, listen, then chmod the socket 0600. */
  async start(): Promise<void> {
    const dir = dirname(this.socketPath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);

    await unlink(this.socketPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    });

    const server = createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        if (err instanceof HttpError) {
          writeApiError(res, err.status, err.message);
          return;
        }
        // Never leak a stack trace in the response.
        createOplog('azizd').error('internal error handling request', { error: err });
        writeApiError(res, 500, 'erreur interne');
      });
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      server.once('error', onError);
      server.listen(this.socketPath, () => {
        server.off('error', onError);
        resolve();
      });
    });

    await chmod(this.socketPath, 0o600);
  }

  /** Close the server and remove the socket file. */
  async stop(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
    await unlink(this.socketPath).catch(() => undefined);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://azizd.invalid');
    const method = req.method ?? 'GET';
    const segments = url.pathname.split('/').filter((s) => s.length > 0);

    if (method === 'GET' && segments.length === 1 && segments[0] === 'health') {
      writeJson(res, 200, await this.getHealth());
      return;
    }

    if (method === 'GET' && segments.length === 1 && segments[0] === 'agents') {
      writeJson(res, 200, await this.backend.listAgents());
      return;
    }

    if (segments.length >= 2 && segments[0] === 'agents') {
      const name = segments[1] ?? '';
      if (!AGENT_NAME_RE.test(name)) {
        throw new HttpError(400, `nom d'agent invalide : ${JSON.stringify(name)}`);
      }

      if (method === 'POST' && segments.length === 3 && segments[2] === 'lifecycle') {
        const body = await readJsonBody(req);
        const action = (body as { action?: unknown }).action;
        if (typeof action !== 'string' || !LIFECYCLE_ACTIONS.has(action)) {
          throw new HttpError(400, `action invalide : ${JSON.stringify(action)}`);
        }
        const result = await this.backend.lifecycle(name, {
          action: action as LifecycleRequest['action'],
        });
        writeJson(res, 200, result);
        return;
      }

      if (method === 'GET' && segments.length === 3 && segments[2] === 'logs') {
        const tail = parseTail(url.searchParams.get('tail'));
        const text = await this.backend.logs(name, tail);
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(text);
        return;
      }

      if (
        method === 'GET' &&
        segments.length === 4 &&
        segments[2] === 'audit' &&
        segments[3] === 'verify'
      ) {
        const journal = await this.openJournal(name);
        const firstBrokenSeq = await journal.verify();
        writeJson(res, 200, { firstBrokenSeq });
        return;
      }

      if (method === 'GET' && segments.length === 3 && segments[2] === 'audit') {
        const events = await this.readAudit(name, url.searchParams);
        writeJson(res, 200, events);
        return;
      }
    }

    throw new HttpError(404, 'route inconnue');
  }

  private async getHealth(): Promise<DaemonHealth> {
    const [{ docker }, agents] = await Promise.all([
      this.backend.health(),
      this.backend.listAgents(),
    ]);
    return {
      ok: docker.ok,
      version: this.version,
      docker,
      agents: agents.length,
      uptimeSeconds: Math.floor((Date.now() - this.startedAt) / 1000),
    };
  }

  /** Open the agent's real journal (identity + hmac key come from its own vault). */
  private async openJournal(name: string): Promise<FileEventJournal> {
    const layout = agentDirLayout(this.agentDirFn(name));
    let identity: string;
    try {
      identity = (await readFile(layout.ageKey, 'utf8')).trim();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AgentNotFoundError(name);
      }
      throw err;
    }
    const vault = AgeFileVault.create({ filePath: layout.secretsAge, identity });
    return FileEventJournal.create({
      filePath: layout.journal,
      hmacKey: await ensureJournalHmacKey(vault),
    });
  }

  private async readAudit(name: string, params: URLSearchParams): Promise<AuditEvent[]> {
    const journal = await this.openJournal(name);

    const options: { fromSeq?: number; limit?: number; type?: string } = {};
    // Both are sequence arithmetic on the journal: a negative value is
    // meaningless and used to slip through as-is (a negative `limit` makes
    // `slice` return the TAIL of the journal instead of its head).
    const fromSeqRaw = params.get('fromSeq');
    if (fromSeqRaw !== null) {
      options.fromSeq = parseNonNegativeInt(fromSeqRaw, 'fromSeq');
    }
    const limitRaw = params.get('limit');
    if (limitRaw !== null) {
      // M19: unlike fromSeq, an oversized (but validly non-negative) limit is
      // not an error -- it is clamped to MAX_AUDIT_LIMIT, the same "cap
      // instead of reject" contract parseTail already applies to `?tail=`.
      options.limit = Math.min(parseNonNegativeInt(limitRaw, 'limit'), MAX_AUDIT_LIMIT);
    }
    const type = params.get('type');
    if (type !== null) {
      options.type = type;
    }

    return journal.read(options);
  }
}
