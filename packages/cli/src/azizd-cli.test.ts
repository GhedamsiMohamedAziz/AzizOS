/**
 * Integration test for the `azizd` daemon + `aziz server ...` CLI, driven
 * end to end with no mock: spawns the REAL built `azizd` (`dist/main.js`) as
 * a detached child process against a tmpdir `$AZIZ_HOME`, creates an agent
 * with the real CLI primitives, then talks to the daemon through the real
 * `aziz server status|agents|audit` commands (`parseAsync`, in-process) --
 * finishing with a real lifecycle `start` (a real `agent-host` boots) and
 * `stop`.
 */

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readLock } from '@aziz/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real daemons, real sockets, real spawned hosts: under full-suite
// parallelism these round-trips can exceed vitest's 5 s default. Reviewer
// note on phase 4 — widen the budget instead of letting contention flake.
vi.setConfig({ testTimeout: 60_000 });

import { agentPaths } from './home.js';
import { buildProgram } from './main.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    console.warn(
      'SKIP (loud): `claude` is not on PATH, so the real `azizd` lifecycle-start test cannot ' +
        'run (the agent-host it spawns smoke-tests `claude` at boot). No fake host is substituted.',
    );
    return false;
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function pathReadable(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

/** The built azizd process entry point, via Node's own module resolution on `@aziz/azizd`. */
function azizdEntry(): string {
  return join(
    dirname(createRequire(import.meta.url).resolve('@aziz/azizd/package.json')),
    'dist',
    'main.js',
  );
}

function agentHostEntry(): string {
  return join(
    dirname(createRequire(import.meta.url).resolve('@aziz/agent-host/package.json')),
    'dist',
    'main.js',
  );
}

const monorepoRoot = fileURLToPath(new URL('../../../', import.meta.url));

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      sshKeygenAvailable = false;
    }
  }
  if (!existsSync(agentHostEntry())) {
    execFileSync('pnpm', ['--filter', '@aziz/agent-host...', 'build'], {
      cwd: monorepoRoot,
      stdio: 'inherit',
    });
  }
  if (!existsSync(azizdEntry())) {
    execFileSync('pnpm', ['--filter', '@aziz/azizd...', 'build'], {
      cwd: monorepoRoot,
      stdio: 'inherit',
    });
  }
}, 180_000);

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'azizd-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

async function createLeo(): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not found on PATH -- cannot exercise `aziz agent create`.');
    return false;
  }
  await run([
    'agent',
    'create',
    'leo',
    '--role',
    'senior-engineer',
    '--first-name',
    'Leo',
    '--email',
    'leo@example.com',
  ]);
  return true;
}

/** Capture every `console.log` call made during `fn`, joined with newlines. */
async function captureLog(fn: () => Promise<void>): Promise<string> {
  // Push into a plain array from the mock implementation itself, rather than
  // reading `spy.mock.calls` after the fact: `mockRestore()` also resets
  // that array (it's mockReset() + restore original implementation), so
  // reading it post-restore would always come back empty.
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return lines.join('\n');
}

describe('azizd + aziz server (real daemon, real socket, real CLI)', () => {
  let daemon: ChildProcess | undefined;
  const spawned: ChildProcess[] = [];

  afterEach(() => {
    daemon?.kill('SIGKILL');
    daemon = undefined;
    for (const child of spawned.splice(0)) {
      child.kill('SIGKILL');
    }
  });

  afterAll(() => {
    for (const child of spawned.splice(0)) {
      child.kill('SIGKILL');
    }
  });

  async function startDaemon(): Promise<string> {
    const socketPath = join(azizHome, 'azizd.sock');
    daemon = spawn(process.execPath, [azizdEntry()], {
      // `AZIZ_BACKEND=process` pins the local-process backend this suite is
      // about: on a machine with a Docker socket, `createBackend()` would
      // otherwise auto-select the container backend (which has its own real
      // end-to-end suite, packages/azizd/src/container-backend.test.ts).
      env: { ...process.env, AZIZ_HOME: azizHome, AZIZ_BACKEND: 'process' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    spawned.push(daemon);
    const started = await waitFor(() => pathReadable(socketPath), 15_000);
    expect(started, 'azizd never created its socket').toBe(true);
    return socketPath;
  }

  it('answers status/agents through the real socket via the real CLI', async () => {
    if (!(await createLeo())) return;
    const socketPath = await startDaemon();

    const statusOutput = await captureLog(() => run(['server', 'status', '--socket', socketPath]));
    expect(statusOutput).toMatch(/azizd v\S+/);
    expect(statusOutput).toContain('agents : 1');

    const agentsOutput = await captureLog(() => run(['server', 'agents', '--socket', socketPath]));
    expect(agentsOutput).toContain('leo');
    expect(agentsOutput).toContain('etat      : stopped');
  });

  it('rejects an unknown agent through the real CLI (surfaces the daemon 404)', async () => {
    if (!(await createLeo())) return;
    const socketPath = await startDaemon();

    await expect(
      run(['server', 'lifecycle', 'nobody', 'start', '--socket', socketPath]),
    ).rejects.toThrow(/agent inconnu/);
  });

  // Same reasoning as the `aziz deploy --local` lifecycle test in
  // cli.test.ts: the freshly created agent has no Slack tokens, so the host
  // boots in chat mode against the stdin the daemon's local-process backend
  // gives it (`/dev/null`, via `stdio: ['ignore', ...]`) -- it reaches EOF at
  // once and shuts down. What is asserted is that it booted for real
  // (journal, pidfile momentarily present) and left no stale pidfile behind.
  it.skipIf(!claudeAvailable())(
    'lifecycle start boots a real agent-host, whose real journal the daemon then serves via audit',
    async () => {
      if (!(await createLeo())) return;
      const socketPath = await startDaemon();
      const paths = agentPaths(azizHome, 'leo');

      const startOutput = await captureLog(() =>
        run(['server', 'lifecycle', 'leo', 'start', '--socket', socketPath]),
      );
      expect(startOutput).toContain('leo :');

      // Attendre la LIGNE, pas le fichier. `host.pid` est écrit dès le premier
      // instant du processus (`claimHostPidFile`), donc le retour de
      // `lifecycle start` ne dit plus « démarré », il dit « lancé » — et le
      // fichier du journal, lui, apparaît plusieurs événements avant
      // `host.started`. Attendre l'un puis affirmer sur l'autre est une course,
      // que `cli.test.ts` avait déjà perdue régulièrement pour cette raison.
      const booted = await waitFor(
        () =>
          readFile(paths.journal, 'utf8').then(
            (raw) => raw.includes('host.started'),
            () => false,
          ),
        30_000,
      );
      expect(booted, "agent-host n'a jamais journalise host.started").toBe(true);

      const exited = await waitFor(
        () => pathReadable(paths.hostPid).then((exists) => !exists),
        30_000,
      );
      expect(exited, 'agent-host never cleaned up its own pidfile on EOF').toBe(true);

      const auditOutput = await captureLog(() =>
        run(['server', 'audit', 'leo', '--socket', socketPath]),
      );
      expect(auditOutput).toContain('host.started');

      const verifyOutput = await captureLog(() =>
        run(['server', 'audit', 'leo', '--verify', '--socket', socketPath]),
      );
      expect(verifyOutput).toContain('journal intact');
    },
    90_000,
  );

  // A separately (directly) spawned host, given a stdin it can block on, so
  // it stays up long enough for a real `aziz server lifecycle ... stop`
  // (through the daemon) to SIGTERM it -- same pattern as the `aziz stop`
  // lifecycle test in cli.test.ts, but the SIGTERM now travels through
  // azizd's `DaemonBackend` instead of the CLI's own `stop` command.
  it.skipIf(!claudeAvailable())(
    'lifecycle stop, via the daemon, SIGTERMs a real running agent-host',
    async () => {
      if (!(await createLeo())) return;
      const socketPath = await startDaemon();
      const paths = agentPaths(azizHome, 'leo');

      const host = spawn(process.execPath, [agentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: paths.root },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      spawned.push(host);

      const started = await waitFor(() => pathReadable(paths.hostPid), 30_000);
      expect(started).toBe(true);
      const pid = (await readLock(paths.hostPid))?.record.pid ?? 0;
      expect(pid).toBe(host.pid);

      const stopOutput = await captureLog(() =>
        run(['server', 'lifecycle', 'leo', 'stop', '--socket', socketPath]),
      );
      expect(stopOutput).toContain('leo : stopped');

      const exited = await waitFor(() => processAlive(pid).then((alive) => !alive), 15_000);
      expect(exited).toBe(true);
      expect(await pathReadable(paths.hostPid)).toBe(false);
    },
    90_000,
  );
});
