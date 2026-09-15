/**
 * `LocalProcessBackend`, exercised against real tmpdir directories and real
 * OS processes (a real long-lived child stands in for "the host is up" --
 * no mock, just a real pid to probe). The full `start()` path (a real
 * `agent-host` booting off a real, schema-valid `agent.yaml`) is covered end
 * to end by `azizd-cli.test.ts` instead: `lifecycle()` here only checks for
 * `agent.yaml`'s presence, never its content, so a real spawn+parse round
 * trip needs the full CLI-created agent that test already builds.
 */

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LocalProcessBackend } from './backend.js';
import { AgentNotFoundError, HttpError } from './server.js';

let dir: string;
let azizHome: string;
let backend: LocalProcessBackend;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'azizd-backend-'));
  azizHome = join(dir, 'aziz-home');
  await mkdir(azizHome, { recursive: true });
  backend = new LocalProcessBackend({ azizHome });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A real agent directory: `agent.yaml`'s content is irrelevant to `LocalProcessBackend` (only its presence is checked). */
async function makeAgentDir(name: string): Promise<string> {
  const root = join(azizHome, 'agents', name);
  await mkdir(join(root, 'state'), { recursive: true });
  await writeFile(join(root, 'agent.yaml'), 'name: placeholder\n');
  return root;
}

/** Spawn a real, harmless long-lived process and record its pid as `root/state/host.pid` -- a real pid, no mock. */
async function makeFakeRunningHost(root: string): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  await writeFile(join(root, 'state', 'host.pid'), `${String(child.pid)}\n`, { mode: 0o600 });
  return child.pid as number;
}

describe('LocalProcessBackend', () => {
  it('health() reports docker ok:true without touching Docker', async () => {
    await expect(backend.health()).resolves.toEqual({ docker: { ok: true } });
  });

  describe('listAgents', () => {
    it('returns an empty list when $AZIZ_HOME/agents does not exist yet', async () => {
      await expect(backend.listAgents()).resolves.toEqual([]);
    });

    it('lists agents sorted by name, each stopped with no pid', async () => {
      await makeAgentDir('mia');
      await makeAgentDir('leo');
      const agents = await backend.listAgents();
      expect(agents.map((a) => a.name)).toEqual(['leo', 'mia']);
      for (const agent of agents) {
        expect(agent).toMatchObject({ containerId: null, state: 'stopped', restarts: 0 });
      }
    });

    it('reports an agent with a live pid as running, with a startedAt timestamp', async () => {
      const root = await makeAgentDir('leo');
      const pid = await makeFakeRunningHost(root);
      try {
        const agents = await backend.listAgents();
        expect(agents).toHaveLength(1);
        expect(agents[0]).toMatchObject({
          name: 'leo',
          containerId: null,
          state: 'running',
          restarts: 0,
        });
        expect(typeof agents[0]?.startedAt).toBe('string');
      } finally {
        process.kill(pid, 'SIGKILL');
      }
    });

    it('reports a stale pidfile (process gone) as stopped, not running', async () => {
      const root = await makeAgentDir('leo');
      // A pid that is (practically) certain not to exist.
      await writeFile(join(root, 'state', 'host.pid'), '999999\n', { mode: 0o600 });
      const agents = await backend.listAgents();
      expect(agents).toEqual([
        { name: 'leo', containerId: null, state: 'stopped', startedAt: null, restarts: 0 },
      ]);
    });
  });

  describe('lifecycle', () => {
    it('throws AgentNotFoundError for an agent with no agent.yaml', async () => {
      await expect(backend.lifecycle('nobody', { action: 'start' })).rejects.toBeInstanceOf(
        AgentNotFoundError,
      );
    });

    it('stop is idempotent: reports "stopped" when there is no pidfile at all', async () => {
      await makeAgentDir('leo');
      await expect(backend.lifecycle('leo', { action: 'stop' })).resolves.toEqual({
        name: 'leo',
        state: 'stopped',
      });
    });

    it('stop is idempotent: reports "stopped" when the pidfile points at a dead process', async () => {
      const root = await makeAgentDir('leo');
      await writeFile(join(root, 'state', 'host.pid'), '999999\n', { mode: 0o600 });
      await expect(backend.lifecycle('leo', { action: 'stop' })).resolves.toEqual({
        name: 'leo',
        state: 'stopped',
      });
    });

    it('stop SIGTERMs a real running process and waits for it to exit', async () => {
      const root = await makeAgentDir('leo');
      const pid = await makeFakeRunningHost(root);
      const result = await backend.lifecycle('leo', { action: 'stop' });
      expect(result).toEqual({ name: 'leo', state: 'stopped' });
      // The plain `node -e 'setInterval...'` process ignores nothing special
      // about SIGTERM, so it should already be gone.
      expect(() => process.kill(pid, 0)).toThrow();
    });

    it('rejects freeze/thaw with 400 (containers only, this backend has none)', async () => {
      await makeAgentDir('leo');
      await expect(backend.lifecycle('leo', { action: 'freeze' })).rejects.toMatchObject({
        status: 400,
      });
      await expect(backend.lifecycle('leo', { action: 'thaw' })).rejects.toBeInstanceOf(HttpError);
    });
  });

  describe('logs', () => {
    it('throws AgentNotFoundError for an unknown agent', async () => {
      await expect(backend.logs('nobody', 10)).rejects.toBeInstanceOf(AgentNotFoundError);
    });

    it('returns an empty string when no log file exists yet', async () => {
      await makeAgentDir('leo');
      await expect(backend.logs('leo', 10)).resolves.toBe('');
    });

    it('returns only the last `tail` lines', async () => {
      const root = await makeAgentDir('leo');
      const lines = Array.from({ length: 10 }, (_, i) => `line ${String(i + 1)}`);
      await writeFile(join(root, 'state', 'host.log'), `${lines.join('\n')}\n`);
      await expect(backend.logs('leo', 3)).resolves.toBe('line 8\nline 9\nline 10');
    });
  });
});
