/**
 * Shared harness of the dashboard suites (`dashboard-server-*.test.ts`):
 * the temp `$AZIZ_HOME` per test, real agent creation through the real CLI,
 * raw HTTP helpers, and the host-socket frames the dashboard never drives.
 * Split out of the single 7 160-line `dashboard-server.test.ts` (ADR-0019,
 * plan M4) with no change to any test body.
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey, type HostSocketHandlers } from '@aziz/agent-host';
import { Company } from '@aziz/company';
import { AgeFileVault, FileEventJournal } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, expect } from 'vitest';

import { buildProgram } from '@aziz/cli';

import { webAgentPaths } from '../src/agents.js';
import { type DashboardServer } from '../src/dashboard-server.js';

/**
 * The host-socket frames this suite never drives.
 *
 * `HostSocketHandlers` is deliberately exhaustive: adding a frame to the
 * host protocol must break every server that does not answer it. The
 * dashboard only ever reaches the approvals frames, so the rest are supplied
 * here as REAL handlers that reject loudly -- a frame that reached one would
 * mean the dashboard sent something it has no business sending, and the
 * rejection says exactly which. Spread into a handler literal, this keeps the
 * exhaustiveness check doing its job (a NEW frame still fails to compile
 * here) without pretending the dashboard implements the whole protocol.
 */
export function unusedHostHandlers(): Pick<
  HostSocketHandlers,
  | 'onMailSend'
  | 'onMemoryRecall'
  | 'onMemoryForget'
  | 'onWorkflowAsk'
  | 'onWorkflowReply'
  | 'onWorkflowApproval'
> {
  const refuse = (kind: string) => (): Promise<never> =>
    Promise.reject(new Error(`frame ${kind} inattendue: le dashboard ne l'envoie jamais`));
  return {
    onMailSend: refuse('mail_send'),
    onMemoryRecall: refuse('memory_recall'),
    onMemoryForget: refuse('memory_forget'),
    onWorkflowAsk: refuse('workflow_ask'),
    onWorkflowReply: refuse('workflow_reply'),
    onWorkflowApproval: refuse('workflow_approval'),
  };
}

export let sshKeygenAvailable = true;
/** The temp `$AZIZ_HOME` of the running test, fresh per test (see {@link setupDashboardHome}). */
export let azizHome: string;

/**
 * Register the per-file hooks every dashboard suite needs: a fresh
 * `$AZIZ_HOME` per test (removed afterwards) and the one-time ssh-keygen
 * probe. Call it once at the top of each suite file.
 */
export function setupDashboardHome(): void {
  beforeAll(async () => {
    // The probe used to swallow every failure inside the promise, so the flag
    // could never turn false; a missing ssh-keygen now really skips the suites
    // that need one (found by the closing review of ADR-0019's lots).
    try {
      await promisify(execFile)('ssh-keygen', ['-A']);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
    }
  });

  beforeEach(async () => {
    azizHome = await mkdtemp(join(tmpdir(), 'aziz-web-dashboard-'));
  });

  afterEach(async () => {
    await rm(azizHome, { recursive: true, force: true });
  });
}

/** Create agent `name` for real, through the real CLI (real age keys, real ssh-keygen). */
export async function createAgent(name: string): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not on PATH -- cannot create a real agent');
    return false;
  }
  const program = buildProgram();
  const prevHome = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await program.parseAsync(
      [
        'agent',
        'create',
        name,
        '--role',
        'senior-engineer',
        '--first-name',
        'Leo',
        '--email',
        `${name}@example.com`,
      ],
      { from: 'user' },
    );
  } finally {
    if (prevHome === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = prevHome;
  }
  return true;
}

/** Open (or create) the agent's real vault + journal, exactly the shape the host writes at runtime. */
export async function openAgentJournal(name: string): Promise<FileEventJournal> {
  const paths = webAgentPaths(azizHome, name);
  const identity = (await readFile(paths.ageKey, 'utf8')).trim();
  const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
  const hmacKey = await ensureJournalHmacKey(vault);
  return FileEventJournal.create({ filePath: paths.journal, hmacKey });
}

/** One raw HTTP request with full control over headers (fetch() won't let a caller forge `Host`). */
export function rawRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{
  status: number;
  body: string;
  resHeaders: Record<string, string | string[] | undefined>;
}> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          resHeaders: res.headers,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export async function get(
  server: DashboardServer,
  path: string,
): Promise<{
  status: number;
  body: string;
  resHeaders: Record<string, string | string[] | undefined>;
}> {
  const sep = path.includes('?') ? '&' : '?';
  return rawRequest(server.port, `${path}${sep}token=${server.token}`, {
    host: `127.0.0.1:${String(server.port)}`,
  });
}

export async function getJson<T>(server: DashboardServer, path: string): Promise<T> {
  const { status, body } = await get(server, path);
  expect(status).toBe(200);
  return JSON.parse(body) as T;
}

/**
 * `aziz deploy --local` (and so `admin.deployAgent`) spawns a real
 * agent-host, which smoke-tests the `claude` binary's hidden flags before it
 * will boot. Skips loudly rather than substituting a fake host -- same gate
 * `packages/cli/src/cli.test.ts` uses for its own deploy/stop lifecycle
 * tests.
 */
export function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    console.warn(
      'SKIP (loud): `claude` is not on PATH, so the real admin deploy/stop lifecycle test ' +
        'cannot run. No fake host is substituted.',
    );
    return false;
  }
}

/** Signal 0 probes for the process's existence without touching it. */
export function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

/** Poll `predicate` until it is true or `timeoutMs` elapses. */
export async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** One raw HTTP request with a JSON body and full header control (POST/PUT/DELETE/...). */
export function rawRequestWithBody(
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    // `agent: false` -- no keep-alive connection reuse: a GET carrying a
    // body (used here so every admin route can share one helper) confuses
    // the default global agent's socket pooling when immediately followed
    // by a PUT on the same host:port, surfacing as a spurious "socket hang
    // up" that has nothing to do with the server under test.
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** `POST`/`PUT` a JSON body, authenticated via `?token=`, to an admin route. */
export async function sendJson(
  server: DashboardServer,
  method: string,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: string }> {
  const sep = path.includes('?') ? '&' : '?';
  return rawRequestWithBody(
    server.port,
    `${path}${sep}token=${server.token}`,
    method,
    { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
    JSON.stringify(payload),
  );
}

export async function pathExistsOnDisk(path: string): Promise<boolean> {
  return stat(path)
    .then(() => true)
    .catch(() => false);
}

/** Whether outbound network to GitHub looks reachable. Used only to skip loudly, never to fake success. */
export async function networkReachable(): Promise<boolean> {
  try {
    await promisify(execFile)(
      'git',
      ['ls-remote', '--exit-code', 'https://github.com/octocat/Hello-World.git'],
      { timeout: 15_000 },
    );
    return true;
  } catch {
    return false;
  }
}

export function openTestCompany(azizHome: string): {
  company: Company;
  human: { name: string; kind: 'human' };
} {
  const dbPath = join(azizHome, 'company.sqlite');
  const journal = FileEventJournal.create({
    filePath: join(azizHome, 'company-audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  const company = new Company({ dbPath, journal });
  return { company, human: { name: 'operator', kind: 'human' } };
}

/** Everything `admin-audit.ndjson` currently holds, as raw text. */
export async function auditText(): Promise<string> {
  return readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8').catch(() => '');
}
