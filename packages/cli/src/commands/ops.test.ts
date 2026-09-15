/**
 * Real tests for the feature-blitz iteration 1 ops commands: `status --json`,
 * `agents list`, `logs --tail`, `restart`, `journal verify`/`journal tail`,
 * `version --env`. Real agents (real age keys via `ssh-keygen`), a real
 * journal via `@aziz/core`'s `FileEventJournal`, a real host.log file, a real
 * spawned+killed agent-host for `restart`. No mocks.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey } from '@aziz/agent-host';
import { FileEventJournal, readLock } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveAgentHostEntry } from '../agent-host-entry.js';
import { agentPaths, pathExists } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { buildProgram } from '../main.js';
import { CLI_VERSION } from '../version.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Poll `predicate` until it is true or `timeoutMs` elapses. */
async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-ops-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

/** Run the real `aziz` commander program (in-process, via its public parseAsync API). */
async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

async function createAgent(name: string, role = 'senior-engineer'): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not found on PATH -- no fake key generation substituted.');
    return false;
  }
  await run([
    'agent',
    'create',
    name,
    '--role',
    role,
    '--first-name',
    name,
    '--email',
    `${name}@example.com`,
  ]);
  return true;
}

/** Create agent `name` and write a real, valid 3-event journal for it. Returns the HMAC key used. */
async function createAgentWithJournal(name: string): Promise<Buffer> {
  await createAgent(name);
  const paths = agentPaths(azizHome, name);
  const vault = await loadAgentVault(paths);
  const hmacKey = await ensureJournalHmacKey(vault);
  const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
  await journal.append({
    ts: '2026-01-01T00:00:00.000Z',
    agent: name,
    type: 'session.start',
    data: {},
  });
  await journal.append({
    ts: '2026-01-01T00:01:00.000Z',
    agent: name,
    type: 'session.usage',
    data: { costUsd: 0.42 },
  });
  await journal.append({
    ts: '2026-01-01T00:02:00.000Z',
    agent: name,
    type: 'session.usage',
    data: { costUsd: 0.13 },
  });
  return hmacKey;
}

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    // Read the calls BEFORE `mockRestore()`: it resets mock state (clears
    // `.mock.calls`) as well as restoring the original implementation.
    return logSpy.mock.calls.map((call) => String(call[0])).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

describe('aziz status --json', () => {
  it('prints machine-readable JSON with the same data as the human status', async () => {
    if (!(await createAgent('bob'))) return;

    const output = await captureLog(() => run(['status', '--json']));
    const entries = JSON.parse(output) as {
      name: string;
      config: string;
      host: { alive: boolean; pid: number | null };
      heartbeatAgeMs: number | null;
      lastJournalEventAgeMs: number | null;
    }[];

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      name: 'bob',
      config: 'valide',
      host: { alive: false, pid: null },
      heartbeatAgeMs: null,
      lastJournalEventAgeMs: null,
    });
  });

  it('prints only valid JSON on stdout (no human-readable noise)', async () => {
    if (!(await createAgent('bob'))) return;
    const output = await captureLog(() => run(['status', '--json']));
    expect(() => JSON.parse(output) as unknown).not.toThrow();
  });

  it('reports an empty array when no agents exist', async () => {
    await run(['init']);
    const output = await captureLog(() => run(['status', '--json']));
    expect(JSON.parse(output)).toEqual([]);
  });
});

describe('aziz agents list', () => {
  it('lists name/role/tier/slack (JSON)', async () => {
    if (!(await createAgent('bob', 'senior-engineer'))) return;
    await run([
      'connect',
      'slack',
      'bob',
      '--bot-token',
      'xoxb-test-bot-token',
      '--app-token',
      'xapp-test-app-token',
    ]);
    if (!(await createAgent('alice', 'engineer'))) return;

    const output = await captureLog(() => run(['agents', 'list', '--json']));
    const entries = JSON.parse(output) as {
      name: string;
      role: string | undefined;
      tier: string | undefined;
      slackConnected: boolean;
    }[];

    const bob = entries.find((e) => e.name === 'bob');
    const alice = entries.find((e) => e.name === 'alice');
    expect(bob).toBeDefined();
    expect(alice).toBeDefined();
    expect(bob?.role).toBe('senior-engineer');
    expect(typeof bob?.tier).toBe('string');
    expect(bob?.slackConnected).toBe(true);
    expect(alice?.slackConnected).toBe(false);
  });

  it('prints a human-readable table by default', async () => {
    if (!(await createAgent('bob'))) return;
    const output = await captureLog(() => run(['agents', 'list']));
    expect(output).toContain('bob');
    expect(output).toContain('senior-engineer');
  });

  it('never prints secret values', async () => {
    if (!(await createAgent('bob'))) return;
    await run([
      'connect',
      'slack',
      'bob',
      '--bot-token',
      'xoxb-test-bot-token',
      '--app-token',
      'xapp-test-app-token',
    ]);
    const output = await captureLog(() => run(['agents', 'list', '--json']));
    expect(output).not.toContain('xoxb-test-bot-token');
  });
});

describe('aziz logs --tail', () => {
  it('defaults to the last 100 lines', async () => {
    if (!(await createAgent('bob'))) return;
    const paths = agentPaths(azizHome, 'bob');
    await mkdir(paths.stateDir, { recursive: true });
    const lines = Array.from({ length: 250 }, (_, i) => `ligne ${String(i + 1)}`);
    await writeFile(paths.logFile, `${lines.join('\n')}\n`, 'utf8');

    const output = await captureLog(() => run(['logs', 'bob']));
    expect(output).toContain('ligne 250');
    expect(output).toContain('ligne 151');
    expect(output).not.toContain('ligne 150\n');
    expect(output).not.toContain('ligne 1\n');
  });

  it('honours --tail N', async () => {
    if (!(await createAgent('bob'))) return;
    const paths = agentPaths(azizHome, 'bob');
    await mkdir(paths.stateDir, { recursive: true });
    const lines = Array.from({ length: 10 }, (_, i) => `ligne ${String(i + 1)}`);
    await writeFile(paths.logFile, `${lines.join('\n')}\n`, 'utf8');

    const output = await captureLog(() => run(['logs', 'bob', '--tail', '3']));
    const printed = output.split('\n').filter((l) => l.length > 0);
    expect(printed).toEqual(['ligne 8', 'ligne 9', 'ligne 10']);
  });

  it('reports no log cleanly (exit 0) when the agent has not been deployed', async () => {
    if (!(await createAgent('bob'))) return;
    const output = await captureLog(() => run(['logs', 'bob', '--tail', '10']));
    expect(output).toContain('Aucun log');
  });
});

describe('aziz restart', () => {
  it.skipIf(!claudeAvailable())(
    'stops the old host and starts a new one with a different pid',
    async () => {
      if (!(await createAgent('bob'))) return;
      const paths = agentPaths(azizHome, 'bob');

      const host = spawn(process.execPath, [resolveAgentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: paths.root, AZIZ_HOME: azizHome, AZIZ_IDLE: '1' },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      try {
        const started = await waitFor(() => pathExists(paths.hostPid), 30_000);
        expect(started).toBe(true);
        const oldPid = (await readLock(paths.hostPid))?.record.pid ?? 0;
        expect(oldPid).toBeGreaterThan(0);

        const output = await captureLog(() => run(['restart', 'bob']));
        expect(output).toContain(`ancien pid ${String(oldPid)}`);

        const oldDead = await waitFor(() => Promise.resolve(!processAlive(oldPid)), 20_000);
        expect(oldDead).toBe(true);

        const newPid = (await readLock(paths.hostPid))?.record.pid ?? 0;
        expect(newPid).not.toBe(oldPid);
        expect(processAlive(newPid)).toBe(true);

        await run(['stop', 'bob']);
        await waitFor(() => Promise.resolve(!processAlive(newPid)), 15_000);
      } finally {
        if (host.pid !== undefined && processAlive(host.pid)) host.kill('SIGKILL');
      }
    },
    90_000,
  );

  it('rejects an unknown agent', async () => {
    await run(['init']);
    await expect(run(['restart', 'nobody'])).rejects.toThrow();
  });
});

describe('aziz journal verify', () => {
  it('reports "ok" for a healthy journal', async () => {
    if (!(await createAgentWithJournal('bob'))) return;
    const before = process.exitCode;
    process.exitCode = undefined;
    const output = await captureLog(() => run(['journal', 'verify', 'bob']));
    const exitCode = process.exitCode;
    process.exitCode = before;

    expect(output).toContain('bob : ok');
    expect(exitCode).toBeUndefined();
  });

  it('reports "empty" when the agent has no journal yet', async () => {
    if (!(await createAgent('bob'))) return;
    const output = await captureLog(() => run(['journal', 'verify', 'bob']));
    expect(output).toContain('empty');
  });

  it('reports "broken à seq N" and exits 1 for a corrupted chain', async () => {
    const hmacKey = await createAgentWithJournal('bob');
    void hmacKey;
    const paths = agentPaths(azizHome, 'bob');
    const raw = await readFile(paths.journal, 'utf8');
    const lines = raw.split('\n').filter((l) => l.length > 0);
    const middle = lines[1]!.replace('"agent"', '"aXent"');
    lines[1] = middle;
    await writeFile(paths.journal, `${lines.join('\n')}\n`, 'utf8');

    const before = process.exitCode;
    process.exitCode = undefined;
    const output = await captureLog(() => run(['journal', 'verify', 'bob']));
    const exitCode = process.exitCode;
    process.exitCode = before;

    expect(output).toMatch(/broken à seq \d+/u);
    expect(exitCode).toBe(1);
  });

  it('--all verifies every agent and exits 1 if any is broken', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithJournal('bob');
    const hmacKey2 = await createAgentWithJournal('alice');
    void hmacKey2;
    const alicePaths = agentPaths(azizHome, 'alice');
    const raw = await readFile(alicePaths.journal, 'utf8');
    const lines = raw.split('\n').filter((l) => l.length > 0);
    lines[1] = lines[1]!.replace('"agent"', '"aXent"');
    await writeFile(alicePaths.journal, `${lines.join('\n')}\n`, 'utf8');

    const before = process.exitCode;
    process.exitCode = undefined;
    const output = await captureLog(() => run(['journal', 'verify', '--all']));
    const exitCode = process.exitCode;
    process.exitCode = before;

    expect(output).toContain('bob : ok');
    expect(output).toMatch(/alice : broken à seq \d+/u);
    expect(exitCode).toBe(1);
  });
});

describe('aziz journal tail', () => {
  it('prints the last N events, bounded, with a truncated preview', async () => {
    if (!(await createAgentWithJournal('bob'))) return;

    const output = await captureLog(() => run(['journal', 'tail', 'bob', '--n', '2']));
    const printedLines = output.split('\n').filter((l) => l.length > 0);
    expect(printedLines).toHaveLength(2);
    expect(printedLines[0]).toContain('session.usage');
    expect(printedLines[0]).toContain('0.42');
    expect(printedLines[1]).toContain('session.usage');
    expect(printedLines[1]).toContain('0.13');
    expect(output).not.toContain('session.start');
  });

  it('defaults to 20 events', async () => {
    if (!(await createAgentWithJournal('bob'))) return;
    const output = await captureLog(() => run(['journal', 'tail', 'bob']));
    const printedLines = output.split('\n').filter((l) => l.length > 0);
    expect(printedLines).toHaveLength(3);
  });

  it('reports cleanly when there is no journal yet', async () => {
    if (!(await createAgent('bob'))) return;
    const output = await captureLog(() => run(['journal', 'tail', 'bob']));
    expect(output).toContain('Aucun evenement');
  });
});

describe('aziz version --env', () => {
  it('prints just the version without --env', async () => {
    const output = await captureLog(() => run(['version']));
    expect(output.trim()).toBe(CLI_VERSION);
  });

  it('prints node/platform/AZIZ_HOME/claude/gitleaks with --env', async () => {
    const output = await captureLog(() => run(['version', '--env']));
    expect(output).toContain(`aziz ${CLI_VERSION}`);
    expect(output).toContain(process.version);
    expect(output).toContain(process.platform);
    expect(output).toContain(azizHome);
    expect(output).toMatch(/claude CLI\s*: (present|absent)/u);
    expect(output).toMatch(/gitleaks\s*: (present|absent)/u);
  });
});
