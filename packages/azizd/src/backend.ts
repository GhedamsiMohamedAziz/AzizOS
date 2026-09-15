/**
 * `LocalProcessBackend` -- a minimal {@link DaemonBackend} that manages
 * agents as plain detached processes (no Docker), for the extension point
 * `createBackend()` exposes until the container-manager lot lands.
 *
 * State comes from `state/host.pid` (same pidfile the `agent-host` process
 * writes and `aziz status`/`aziz stop` already read, through the same
 * `lockLiveness`); agent discovery is `@aziz/fleet`'s, shared with the CLI
 * and the dashboard (ADR-0019 §2). Lifecycle
 * start/stop spawn/SIGTERM the agent-host the same way `aziz deploy --local`
 * does.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { open, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { lockLiveness, pathExists, processAlive } from '@aziz/core';
import { agentRoot, listAgentNames } from '@aziz/fleet';

import type {
  AgentSummary,
  DaemonHealth,
  LifecycleRequest,
  LifecycleResponse,
} from './api-types.js';
import { AgentNotFoundError, HttpError, type DaemonBackend } from './server.js';

/** Absolute path of the built `agent-host` entry point (`dist/main.js`), resolved via Node's own module resolution. */
export function resolveAgentHostEntry(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('@aziz/agent-host/package.json')), 'dist', 'main.js');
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

async function mtimeIso(path: string): Promise<string | null> {
  try {
    return (await stat(path)).mtime.toISOString();
  } catch {
    return null;
  }
}

export interface LocalProcessBackendOptions {
  azizHome: string;
}

export class LocalProcessBackend implements DaemonBackend {
  private readonly azizHome: string;

  constructor(options: LocalProcessBackendOptions) {
    this.azizHome = options.azizHome;
  }

  health(): Promise<{ docker: DaemonHealth['docker'] }> {
    // The local-process backend never talks to Docker at all.
    return Promise.resolve({ docker: { ok: true } });
  }

  async listAgents(): Promise<AgentSummary[]> {
    const names = await listAgentNames(this.azizHome);
    return Promise.all(names.map((name) => this.summarize(name)));
  }

  async lifecycle(name: string, request: LifecycleRequest): Promise<LifecycleResponse> {
    const root = agentRoot(this.azizHome, name);
    if (!(await pathExists(join(root, 'agent.yaml')))) {
      throw new AgentNotFoundError(name);
    }
    switch (request.action) {
      case 'start':
        return this.start(name, root);
      case 'stop':
        return this.stopAgent(name, root);
      case 'restart':
        await this.stopAgent(name, root);
        return this.start(name, root);
      case 'freeze':
      case 'thaw':
        throw new HttpError(
          400,
          `action "${request.action}" non supportee par le backend local (conteneurs uniquement)`,
        );
    }
  }

  async logs(name: string, tail: number): Promise<string> {
    const root = agentRoot(this.azizHome, name);
    if (!(await pathExists(join(root, 'agent.yaml')))) {
      throw new AgentNotFoundError(name);
    }
    const logPath = join(root, 'state', 'host.log');
    if (!(await pathExists(logPath))) return '';
    const content = await readFile(logPath, 'utf8');
    const lines = content.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines.slice(-tail).join('\n');
  }

  private async summarize(name: string): Promise<AgentSummary> {
    const root = agentRoot(this.azizHome, name);
    const pidPath = join(root, 'state', 'host.pid');
    const { alive: running } = await lockLiveness(pidPath);
    return {
      name,
      containerId: null,
      state: running ? 'running' : 'stopped',
      startedAt: running ? await mtimeIso(pidPath) : null,
      restarts: 0,
    };
  }

  private async start(name: string, root: string): Promise<LifecycleResponse> {
    const pidPath = join(root, 'state', 'host.pid');
    if ((await lockLiveness(pidPath)).alive) {
      return { name, state: 'running' };
    }

    const logHandle = await open(join(root, 'state', 'host.log'), 'a', 0o600);
    let childPid: number | undefined;
    try {
      const child = spawn(process.execPath, [resolveAgentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: root },
        detached: true,
        stdio: ['ignore', logHandle.fd, logHandle.fd],
      });
      child.unref();
      childPid = child.pid;

      await writeFile(
        join(root, 'state', 'deploy.json'),
        `${JSON.stringify(
          {
            agent: name,
            mode: 'local',
            pid: childPid ?? null,
            deployedAt: new Date().toISOString(),
            status: 'started',
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
    } finally {
      await logHandle.close();
    }

    const booted = await waitFor(async () => (await lockLiveness(pidPath)).pid !== null, 5000);
    return { name, state: booted ? 'running' : 'restarting' };
  }

  private async stopAgent(name: string, root: string): Promise<LifecycleResponse> {
    const pidPath = join(root, 'state', 'host.pid');
    const { pid } = await lockLiveness(pidPath);
    if (pid === null) {
      return { name, state: 'stopped' };
    }
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      return { name, state: 'stopped' };
    }
    const exited = await waitFor(() => Promise.resolve(!processAlive(pid)), 5000);
    return { name, state: exited ? 'stopped' : 'running' };
  }
}
