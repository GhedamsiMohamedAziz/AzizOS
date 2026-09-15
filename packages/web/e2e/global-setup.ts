/**
 * Global setup for `e2e/admin-flows.spec.ts`: builds a disposable AZIZ world
 * (a fresh `mkdtemp` `AZIZ_HOME`, 2 real agents, a real company goal ->
 * project -> task) entirely through the real CLI (`packages/cli/dist/main.js`),
 * then boots a real `aziz dashboard` subprocess against it and hands the
 * spec its URL/token. No mocks anywhere in this chain.
 *
 * Writes its result to `e2e/.admin-context.json` (gitignored scratch file)
 * so spec files -- which run in Playwright's worker processes, not this
 * setup process -- can read it. The returned function is Playwright's
 * global TEARDOWN hook: it kills the dashboard subprocess and removes the
 * temp `AZIZ_HOME`.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_MAIN = join(__dirname, '../../cli/dist/main.js');
const CONTEXT_FILE = join(__dirname, '.admin-context.json');

export interface AdminE2eContext {
  skip: boolean;
  skipReason?: string;
  azizHome: string;
  dashboardUrl: string;
  dashboardPort: number;
  token: string;
  agent1: string;
  agent2: string;
  goalId: string;
  projectId: string;
  taskId: string;
  auditPath: string;
}

function sshKeygenAvailable(): boolean {
  try {
    execFileSync('ssh-keygen', ['-A'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function runCli(args: string[], azizHome: string): string {
  return execFileSync('node', [CLI_MAIN, ...args], {
    env: { ...process.env, AZIZ_HOME: azizHome },
    encoding: 'utf8',
  });
}

function extractId(output: string, label: string): string {
  const match = new RegExp(`${label}\\s*:\\s*(\\S+)`).exec(output);
  if (!match) throw new Error(`could not find "${label}" in CLI output:\n${output}`);
  return match[1]!;
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return (await readFile(path, 'utf8')).trim();
    } catch {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function writeContextAndSkip(reason: string): Promise<() => Promise<void>> {
  // eslint-disable-next-line no-console
  console.warn(`SKIP (loud): ${reason}`);
  const context: AdminE2eContext = {
    skip: true,
    skipReason: reason,
    azizHome: '',
    dashboardUrl: '',
    dashboardPort: 0,
    token: '',
    agent1: '',
    agent2: '',
    goalId: '',
    projectId: '',
    taskId: '',
    auditPath: '',
  };
  await writeFile(CONTEXT_FILE, JSON.stringify(context, null, 2));
  return async () => undefined;
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  if (!sshKeygenAvailable()) {
    return writeContextAndSkip('ssh-keygen not on PATH -- cannot create real agents');
  }

  // Short prefix and short agent names: the approvals spec binds a real
  // UNIX domain socket at `<azizHome>/agents/<name>/state/host.sock`, and
  // macOS caps `sockaddr_un.sun_path` at 104 bytes (EINVAL past that) --
  // `mkdtemp`'s own directory under `os.tmpdir()` already eats a good chunk
  // of that budget.
  const azizHome = await mkdtemp(join(tmpdir(), 'aziz-e2e-'));
  const agent1 = 'e2a1';
  const agent2 = 'e2a2';

  runCli(
    [
      'agent',
      'create',
      agent1,
      '--role',
      'senior-engineer',
      '--first-name',
      'Iris',
      '--email',
      `${agent1}@example.com`,
    ],
    azizHome,
  );
  runCli(
    [
      'agent',
      'create',
      agent2,
      '--role',
      'senior-engineer',
      '--first-name',
      'Noor',
      '--email',
      `${agent2}@example.com`,
    ],
    azizHome,
  );

  const goalOut = runCli(
    ['goal', 'add', 'E2E goal', '--why', 'valider la suite Playwright'],
    azizHome,
  );
  const goalId = extractId(goalOut, 'Objectif cree');

  const projectOut = runCli(['project', 'add', 'E2E project', '--goal', goalId], azizHome);
  const projectId = extractId(projectOut, 'Projet cree');

  const taskOut = runCli(['task', 'add', 'E2E task', '--project', projectId], azizHome);
  const taskId = extractId(taskOut, 'Tache creee');

  const dashboardPort = 47800;
  const child: ChildProcess = spawn(
    'node',
    [CLI_MAIN, 'dashboard', '--port', String(dashboardPort)],
    {
      env: { ...process.env, AZIZ_HOME: azizHome },
      stdio: 'ignore',
      detached: true,
    },
  );
  child.unref();

  const tokenPath = join(azizHome, 'dashboard.token');
  const token = await waitForFile(tokenPath, 15_000);
  const dashboardUrl = `http://127.0.0.1:${String(dashboardPort)}/?token=${token}`;

  // Confirm the server actually answers before handing off to the spec.
  const healthDeadline = Date.now() + 10_000;
  for (;;) {
    try {
      const res = await fetch(dashboardUrl);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() >= healthDeadline) throw new Error('dashboard subprocess never answered');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  const context: AdminE2eContext = {
    skip: false,
    azizHome,
    dashboardUrl,
    dashboardPort,
    token,
    agent1,
    agent2,
    goalId,
    projectId,
    taskId,
    auditPath: join(azizHome, 'admin-audit.ndjson'),
  };
  await writeFile(CONTEXT_FILE, JSON.stringify(context, null, 2));

  return async () => {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try {
          process.kill(child.pid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await rm(azizHome, { recursive: true, force: true });
    await rm(CONTEXT_FILE, { force: true });
  };
}
