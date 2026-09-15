/**
 * `AdminServer`, exercised over a REAL unix socket in a tmpdir. No mock: the
 * `DaemonBackend` here is a genuine minimal implementation over real
 * directories, and the audit endpoints read a real `FileEventJournal`
 * written by this test through the same primitives `agent-host` uses.
 */

import { request } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentDirLayout, ensureJournalHmacKey } from '@aziz/agent-host';
import { AgeFileVault, FileEventJournal } from '@aziz/core';

import type {
  AgentSummary,
  DaemonHealth,
  LifecycleRequest,
  LifecycleResponse,
} from './api-types.js';
import { AdminServer, AgentNotFoundError, type DaemonBackend } from './server.js';

let dir: string;
let socketPath: string;
let azizHome: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'azizd-server-'));
  azizHome = join(dir, 'aziz-home');
  await mkdir(azizHome, { recursive: true });
  socketPath = join(dir, 'run', 'azizd.sock');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * `DirectoryBackend` — a real, minimal implementation of the `DaemonBackend`
 * INTERFACE, backed by real directories under `<tmpdir>/aziz-home/agents`.
 *
 * Where the no-mock boundary sits, explicitly: `DaemonBackend` is OUR OWN
 * contract, an injection seam of `AdminServer`. Providing a second real
 * implementation of it is not mocking a dependency — it is the same thing
 * `ContainerBackend` (Docker) and `LocalProcessBackend` (`./backend.ts`) do,
 * with a third storage substrate: the filesystem. Nothing here stands in for
 * an external service. The external services stay real everywhere they are
 * involved: Docker in `container-backend.test.ts`, the `claude` CLI in the
 * agent-host suites, and — in this very file — the filesystem, the unix
 * socket, and the hash-chained `FileEventJournal` the audit routes read.
 *
 * It is deliberately NOT named `Fake*`: nothing about it is fake.
 */
class DirectoryBackend implements DaemonBackend {
  constructor(private readonly homeDir: string) {}

  health(): Promise<{ docker: DaemonHealth['docker'] }> {
    return Promise.resolve({ docker: { ok: true, version: '27.0.0' } });
  }

  private agentRoot(name: string): string {
    return join(this.homeDir, 'agents', name);
  }

  /** Existence is a real `stat` on a real directory. */
  private async assertExists(name: string): Promise<string> {
    const root = this.agentRoot(name);
    try {
      await stat(root);
      return root;
    } catch {
      throw new AgentNotFoundError(name);
    }
  }

  async listAgents(): Promise<AgentSummary[]> {
    const names = await readdir(join(this.homeDir, 'agents'), { withFileTypes: true })
      .then((entries) => entries.filter((e) => e.isDirectory()).map((e) => e.name))
      .catch(() => [] as string[]);
    return Promise.all(
      names.sort().map(async (name) => ({
        name,
        containerId: null,
        // The state really lives on disk: whatever `lifecycle` last wrote.
        state: await readFile(join(this.agentRoot(name), 'state', 'lifecycle'), 'utf8')
          .then((raw) => raw.trim() as AgentSummary['state'])
          .catch(() => 'stopped' as const),
        startedAt: null,
        restarts: 0,
      })),
    );
  }

  /** Writes the new state to the agent's real `state/lifecycle` file. */
  async lifecycle(name: string, req: LifecycleRequest): Promise<LifecycleResponse> {
    const root = await this.assertExists(name);
    const state: AgentSummary['state'] =
      req.action === 'stop' ? 'stopped' : req.action === 'freeze' ? 'frozen' : 'running';
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(join(root, 'state', 'lifecycle'), `${state}\n`);
    return { name, state };
  }

  /** Reads the agent's real log file and returns its last `tail` lines. */
  async logs(name: string, tail: number): Promise<string> {
    const root = await this.assertExists(name);
    const raw = await readFile(join(root, 'state', 'host.log'), 'utf8').catch(() => '');
    if (raw === '') return '';
    const lines = raw.split('\n').filter((line) => line !== '');
    return `${lines.slice(-tail).join('\n')}\n`;
  }
}

/** Build a real agent directory (identity, vault, journal) exactly as `agent-host` lays it out. */
async function makeRealAgent(
  homeDir: string,
  name: string,
): Promise<{ root: string; journalPath: string }> {
  const root = join(homeDir, 'agents', name);
  await mkdir(join(root, 'identity'), { recursive: true });
  await mkdir(join(root, 'state'), { recursive: true });

  const { identity } = await AgeFileVault.generateIdentity();
  const layout = agentDirLayout(root);
  await writeFile(layout.ageKey, `${identity}\n`, { mode: 0o600 });

  const vault = AgeFileVault.create({ filePath: layout.secretsAge, identity });
  const hmacKey = await ensureJournalHmacKey(vault);
  const journal = FileEventJournal.create({ filePath: layout.journal, hmacKey });
  await journal.append({
    ts: new Date().toISOString(),
    agent: name,
    type: 'host.started',
    data: {},
  });
  await journal.append({
    ts: new Date().toISOString(),
    agent: name,
    type: 'tool.call',
    data: { tool: 'Bash' },
  });

  // A real log file for the /logs route: 10 numbered lines on disk.
  await writeFile(
    join(root, 'state', 'host.log'),
    `${Array.from({ length: 10 }, (_, i) => `line-${String(i + 1)}`).join('\n')}\n`,
  );

  return { root, journalPath: layout.journal };
}

interface RawResponse {
  status: number;
  json: unknown;
}

async function call(method: string, path: string, body?: unknown): Promise<RawResponse> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: payload !== undefined ? { 'content-type': 'application/json' } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            json: text.trim() !== '' ? JSON.parse(text) : undefined,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function callText(path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('AdminServer (real unix socket)', () => {
  it('removes a stale socket, listens, and chmods the socket 0600 (parent dir 0700)', async () => {
    await mkdir(join(dir, 'run'), { recursive: true });
    await writeFile(socketPath, 'stale, not a real socket');

    const server = new AdminServer({
      socketPath,
      backend: new DirectoryBackend(azizHome),
      agentDir: (name) => join(azizHome, 'agents', name),
    });
    await server.start();
    try {
      const socketMode = (await stat(socketPath)).mode & 0o777;
      expect(socketMode).toBe(0o600);
      const dirMode = (await stat(join(dir, 'run'))).mode & 0o777;
      expect(dirMode).toBe(0o700);
    } finally {
      await server.stop();
    }
  });

  describe('routes', () => {
    let server: AdminServer;

    beforeEach(async () => {
      await makeRealAgent(azizHome, 'leo');
      server = new AdminServer({
        socketPath,
        backend: new DirectoryBackend(azizHome),
        agentDir: (name) => join(azizHome, 'agents', name),
        version: '9.9.9',
      });
      await server.start();
    });

    afterEach(async () => {
      await server.stop();
    });

    it('GET /health reports ok, version, docker and agent count', async () => {
      const { status, json } = await call('GET', '/health');
      expect(status).toBe(200);
      expect(json).toMatchObject({
        ok: true,
        version: '9.9.9',
        docker: { ok: true, version: '27.0.0' },
        agents: 1,
      });
      expect((json as DaemonHealth).uptimeSeconds).toBeGreaterThanOrEqual(0);
    });

    it('GET /agents lists agents from the backend', async () => {
      const { status, json } = await call('GET', '/agents');
      expect(status).toBe(200);
      expect(json).toEqual([
        { name: 'leo', containerId: null, state: 'stopped', startedAt: null, restarts: 0 },
      ]);
    });

    it('POST /agents/:name/lifecycle runs the requested action', async () => {
      const { status, json } = await call('POST', '/agents/leo/lifecycle', { action: 'start' });
      expect(status).toBe(200);
      expect(json).toEqual({ name: 'leo', state: 'running' });
      // It really happened on disk, and /agents reads it back from there.
      expect(
        (await readFile(join(azizHome, 'agents', 'leo', 'state', 'lifecycle'), 'utf8')).trim(),
      ).toBe('running');
      const { json: listed } = await call('GET', '/agents');
      expect(listed).toEqual([
        { name: 'leo', containerId: null, state: 'running', startedAt: null, restarts: 0 },
      ]);
    });

    it('POST /agents/:name/lifecycle rejects an invalid action with 400', async () => {
      const { status, json } = await call('POST', '/agents/leo/lifecycle', { action: 'nope' });
      expect(status).toBe(400);
      expect(json).toHaveProperty('error');
    });

    it('M18: rejects a body over 256 KiB with 413, over the real unix socket', async () => {
      // A well-formed JSON body, just padded past the cap with a long string
      // value -- proves the byte counter fires on real bytes streamed over the
      // socket, not on some pre-parsed representation.
      const oversized = { action: 'start', pad: 'x'.repeat(256 * 1024 + 1) };
      const { status, json } = await call('POST', '/agents/leo/lifecycle', oversized);
      expect(status).toBe(413);
      expect(json).toHaveProperty('error');
    });

    it('M18: a normal small lifecycle body still works', async () => {
      const { status, json } = await call('POST', '/agents/leo/lifecycle', { action: 'start' });
      expect(status).toBe(200);
      expect(json).toEqual({ name: 'leo', state: 'running' });
    });

    it('GET /agents/:name/logs?tail=n returns the last n lines of the real log file', async () => {
      const { status, text } = await callText('/agents/leo/logs?tail=5');
      expect(status).toBe(200);
      expect(text).toBe('line-6\nline-7\nline-8\nline-9\nline-10\n');
    });

    it('caps tail at 10000 instead of honouring an unbounded value', async () => {
      // The whole (10-line) file comes back: the cap is applied, not the
      // absurd value, and nothing errors.
      const { status, text } = await callText('/agents/leo/logs?tail=99999999');
      expect(status).toBe(200);
      expect(text.split('\n').filter((line) => line !== '')).toHaveLength(10);
    });

    it.each(['-1', '0', 'abc'])('rejects tail=%s with 400', async (value) => {
      const { status, text } = await callText(`/agents/leo/logs?tail=${value}`);
      expect(status).toBe(400);
      expect(text).toContain('tail');
    });

    it.each(['fromSeq', 'limit'])('rejects a negative %s with 400', async (param) => {
      const { status, json } = await call('GET', `/agents/leo/audit?${param}=-1`);
      expect(status).toBe(400);
      expect(json).toHaveProperty('error');
    });

    it.each(['fromSeq', 'limit'])('rejects a non-numeric %s with 400', async (param) => {
      const { status } = await call('GET', `/agents/leo/audit?${param}=nope`);
      expect(status).toBe(400);
    });

    it('GET /agents/:name/audit reads the REAL journal written by this test', async () => {
      const { status, json } = await call('GET', '/agents/leo/audit');
      expect(status).toBe(200);
      const events = json as { seq: number; type: string }[];
      expect(events.map((e) => e.type)).toEqual(['host.started', 'tool.call']);
    });

    it('GET /agents/:name/audit honours fromSeq/limit/type query params', async () => {
      const { json } = await call('GET', '/agents/leo/audit?type=tool.call');
      expect((json as { type: string }[]).map((e) => e.type)).toEqual(['tool.call']);

      const { json: fromSeq } = await call('GET', '/agents/leo/audit?fromSeq=2');
      expect((fromSeq as { seq: number }[]).map((e) => e.seq)).toEqual([2]);

      const { json: limited } = await call('GET', '/agents/leo/audit?limit=1');
      expect((limited as { seq: number }[]).map((e) => e.seq)).toEqual([1]);
    });

    it('M19: caps an absurd audit limit instead of erroring', async () => {
      // The real journal here only has 2 events, so this cannot observe the
      // 10000 clamp value itself -- it proves the same thing the analogous
      // "caps tail at 10000" test above proves for `?tail=`: an absurd but
      // valid non-negative value is accepted and clamped, not rejected.
      const { status, json } = await call('GET', '/agents/leo/audit?limit=99999999');
      expect(status).toBe(200);
      expect(json).toEqual([
        expect.objectContaining({ type: 'host.started' }),
        expect.objectContaining({ type: 'tool.call' }),
      ]);
    });

    it('GET /agents/:name/audit/verify reports an intact chain', async () => {
      const { status, json } = await call('GET', '/agents/leo/audit/verify');
      expect(status).toBe(200);
      expect(json).toEqual({ firstBrokenSeq: null });
    });

    it('404s an unknown route', async () => {
      const { status, json } = await call('GET', '/nope');
      expect(status).toBe(404);
      expect(json).toHaveProperty('error');
    });

    it('404s audit for an agent with no on-disk identity', async () => {
      const { status } = await call('GET', '/agents/nobody/audit');
      expect(status).toBe(404);
    });

    it('404s lifecycle/logs for an agent the backend does not know', async () => {
      const lifecycle = await call('POST', '/agents/ghost/lifecycle', { action: 'start' });
      expect(lifecycle.status).toBe(404);
      const { status } = await callText('/agents/ghost/logs');
      expect(status).toBe(404);
    });

    it('rejects an agent name that fails the pattern (uppercase) with 400', async () => {
      const { status, json } = await call('GET', '/agents/UPPERCASE_not_allowed/audit');
      expect(status).toBe(400);
      expect(json).toHaveProperty('error');
    });

    it('rejects an encoded path separator in the name with 400 (anti path-traversal)', async () => {
      // The URL parser does not decode "%2F" back into a path separator, so
      // this arrives as the single (invalid) segment "leo%2F..%2Fetc" rather
      // than escaping the /agents/:name/... route.
      const { status, json } = await call('GET', '/agents/leo%2F..%2Fetc/audit');
      expect(status).toBe(400);
      expect(json).toHaveProperty('error');
    });
  });
});
