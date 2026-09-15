/**
 * DashboardServer: binding and auth, /api/agents, journals, threads, approvals.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { join } from 'node:path';

import { HostApprovalGate, HostSocketServer } from '@aziz/agent-host';
import { type FileEventJournal, writeLock } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { buildProgram } from '@aziz/cli';

import { webAgentPaths } from './agents.js';
import { DashboardAlreadyRunningError, DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  azizHome,
  createAgent,
  get,
  getJson,
  openAgentJournal,
  rawRequest,
  unusedHostHandlers,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: binding and auth', () => {
  it('binds literally to 127.0.0.1, and picks the next port when it is occupied by something else (M2)', async () => {
    // A plain TCP listener standing in for "some other process already has
    // this port" -- NOT a dashboard, so it holds no instance lock. The
    // port-retry loop exists for exactly this case.
    const occupier = createNetServer();
    await new Promise<void>((resolve) => occupier.listen(45000, '127.0.0.1', resolve));
    const server = new DashboardServer({ azizHome, port: 45000 });
    try {
      await server.start();
      expect(server.port).toBe(45001);
      expect(server.url).toContain('127.0.0.1');
    } finally {
      await server.stop();
      await new Promise<void>((resolve) => occupier.close(() => resolve()));
    }
  });

  it('M2: a second DashboardServer on the SAME azizHome refuses, rather than silently falling back to another port', async () => {
    const a = new DashboardServer({ azizHome, port: 45001 });
    await a.start();
    try {
      const b = new DashboardServer({ azizHome, port: 45001 });
      await expect(b.start()).rejects.toThrow(DashboardAlreadyRunningError);
      // The port-retry loop never even ran: `b` never bound anything.
      expect(() => b.port).toThrow();
    } finally {
      await a.stop();
    }
  });

  it('M2: stop() releases the instance lock, so a fresh DashboardServer can start afterwards', async () => {
    const a = new DashboardServer({ azizHome, port: 45002 });
    await a.start();
    await a.stop();

    const b = new DashboardServer({ azizHome, port: 45002 });
    await b.start();
    try {
      expect(b.port).toBe(45002);
    } finally {
      await b.stop();
    }
  });

  it('M2 : un verrou orphelin (detenteur mort) est reclame plutot que refuse', async () => {
    // Le verrou est un FICHIER depuis `locks.ts`, plus un repertoire portant un
    // `pid` : ce test ecrit donc un vrai verrou nommant un vrai pid mort.
    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    await writeLock(join(azizHome, 'dashboard.lock'), dead.pid ?? 999_999_999);

    const server = new DashboardServer({ azizHome, port: 45003 });
    try {
      await server.start();
      expect(server.port).toBe(45003);
    } finally {
      await server.stop();
    }
  });

  it('401s any request missing (or with a wrong) token', async () => {
    const server = new DashboardServer({ azizHome, port: 45010 });
    await server.start();
    try {
      const noToken = await rawRequest(server.port, '/api/agents', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(noToken.status).toBe(401);

      const wrongToken = await rawRequest(server.port, '/api/agents?token=nope', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(wrongToken.status).toBe(401);
    } finally {
      await server.stop();
    }
  });

  it('403s a request whose Host header is not 127.0.0.1[:port] or localhost[:port] (anti DNS-rebinding)', async () => {
    const server = new DashboardServer({ azizHome, port: 45020 });
    await server.start();
    try {
      const evil = await rawRequest(server.port, `/api/agents?token=${server.token}`, {
        host: 'evil.example.com',
      });
      expect(evil.status).toBe(403);

      const ok = await rawRequest(server.port, `/api/agents?token=${server.token}`, {
        host: `localhost:${String(server.port)}`,
      });
      expect(ok.status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it('sets no-store/nosniff/no-referrer on every response, HTML and JSON alike', async () => {
    const server = new DashboardServer({ azizHome, port: 45035 });
    await server.start();
    try {
      const html = await rawRequest(server.port, `/?token=${server.token}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(html.resHeaders['cache-control']).toBe('no-store');
      expect(html.resHeaders['x-content-type-options']).toBe('nosniff');
      expect(html.resHeaders['referrer-policy']).toBe('no-referrer');

      const json = await rawRequest(server.port, `/api/agents?token=${server.token}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(json.resHeaders['cache-control']).toBe('no-store');
      expect(json.resHeaders['x-content-type-options']).toBe('nosniff');
      expect(json.resHeaders['referrer-policy']).toBe('no-referrer');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/agents', () => {
  it('reports a fresh agent: valid config, host not started, journal empty', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 45040 });
    await server.start();
    try {
      const agents = await getJson<
        Array<{
          name: string;
          config: string;
          host: { alive: boolean };
          verify: { status: string };
        }>
      >(server, '/api/agents');
      expect(agents).toHaveLength(1);
      expect(agents[0]).toMatchObject({
        name: 'leo',
        config: 'valide',
        host: { alive: false },
        verify: { status: 'empty' },
      });
    } finally {
      await server.stop();
    }
  });

  it('reports "ok" integrity for a real, intact journal', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    for (let i = 0; i < 3; i += 1) {
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'session.started',
        data: {},
      });
    }

    const server = new DashboardServer({ azizHome, port: 45050 });
    await server.start();
    try {
      const agents = await getJson<Array<{ name: string; verify: { status: string } }>>(
        server,
        '/api/agents',
      );
      expect(agents[0]!.verify.status).toBe('ok');
    } finally {
      await server.stop();
    }
  });

  it('detects a tampered journal as broken, without mutating the file on disk', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    for (let i = 0; i < 3; i += 1) {
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'session.started',
        data: { i },
      });
    }
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.journal, 'utf8');
    const rawLines = before.split('\n').filter((l) => l.length > 0);
    const tampered = JSON.parse(rawLines[1]!) as Record<string, unknown>;
    (tampered['data'] as Record<string, unknown>)['i'] = 999;
    rawLines[1] = JSON.stringify(tampered);
    await writeFile(paths.journal, `${rawLines.join('\n')}\n`);
    const tamperedContent = await readFile(paths.journal, 'utf8');

    const server = new DashboardServer({ azizHome, port: 45060 });
    await server.start();
    try {
      const agents = await getJson<
        Array<{ name: string; verify: { status: string; brokenAtSeq?: number } }>
      >(server, '/api/agents');
      expect(agents[0]!.verify).toEqual({ status: 'broken', brokenAtSeq: 2 });

      // Absolute read-only: the dashboard must never have rewritten the file.
      const afterContent = await readFile(paths.journal, 'utf8');
      expect(afterContent).toBe(tamperedContent);
    } finally {
      await server.stop();
    }
  });

  it('never crashes on a torn (in-progress-append) last journal line', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'session.started',
      data: {},
    });
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.journal, 'utf8');
    await writeFile(paths.journal, `${before}{"seq":2,"ts":"2026-01-0`);

    const server = new DashboardServer({ azizHome, port: 45070 });
    await server.start();
    try {
      const { status } = await get(server, '/api/agents');
      expect(status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/journal/<agent>', () => {
  it('lists recent events with type/ts/size, truncates long previews, and never crashes on unknown data', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    const scriptPayload = '<script>alert(1)</script>';
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'note',
      data: { text: 'x'.repeat(1000) },
    });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'note',
      data: { text: scriptPayload },
    });

    const server = new DashboardServer({ azizHome, port: 45080 });
    await server.start();
    try {
      const page = await getJson<{
        events: Array<{
          seq: number;
          type: string;
          ts: string;
          sizeBytes: number;
          preview: string;
        }>;
        total: number;
        truncated: boolean;
      }>(server, '/api/journal/leo?limit=50');
      const events = page.events;
      expect(events).toHaveLength(2);
      expect(page.total).toBe(2);
      expect(page.truncated).toBe(false);
      expect(events[0]!.seq).toBe(2); // newest first
      const longOne = events.find((e) => e.sizeBytes > 500);
      expect(longOne).toBeDefined();
      expect(longOne!.preview.length).toBeLessThan(320);
      // Journal text only ever travels as JSON: the server templates NO
      // dynamic data into the HTML it serves (that is the React bundle's
      // index.html, byte for byte plus a nonce).
      expect(JSON.stringify(events)).toContain(scriptPayload.slice(0, 16));
    } finally {
      await server.stop();
    }
  });

  it('rejects an invalid agent name (400), never crashes', async () => {
    const server = new DashboardServer({ azizHome, port: 45090 });
    await server.start();
    try {
      const { status } = await get(server, '/api/journal/..%2f..%2fetc');
      expect(status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/threads, /api/timeline, /api/journal/search (phase 8)', () => {
  interface ThreadSummaryView {
    threadId: string;
    kind: string;
    channelId?: string;
    turns: number;
    toolCalls: number;
    approvals: { requested: number; granted: number; denied: number; expired: number };
    costUsd: number;
    lastOutcome: string;
    title: string;
  }

  /**
   * Two real threads (a Slack thread `T1` with two turns, one resumed, and
   * an autonomy task thread), three iterations, one approval
   * requested+granted, real costs -- written through the REAL production
   * journal writer, same fixture shape as `journal-threads.test.ts`'s.
   */
  async function seedThreadsFixture(journal: FileEventJournal): Promise<void> {
    const ts = (s: number) => new Date(2026, 0, 2, 0, 0, s).toISOString();
    let s = 0;
    const append = (type: string, data: Record<string, unknown>) =>
      journal.append({ ts: ts(s++), agent: 'leo', type, data });

    await append('message.in', {
      messageId: 'm1',
      channelId: 'C1',
      threadId: 'T1',
      userId: 'U1',
      kind: 'mention',
      textLength: 10,
    });
    await append('session.start', {
      messageId: 'm1',
      threadId: 'T1',
      sessionId: null,
      resumed: false,
    });
    await append('tool.call', { messageId: 'm1', tool: 'Bash', inputKeys: ['command'] });
    await append('approval.requested', {
      id: 'a1',
      tool: 'Bash',
      reason: 'shell',
      inputKeys: ['command'],
      timeoutMs: 60000,
    });
    await append('approval.granted', { id: 'a1', tool: 'Bash' });
    await append('session.usage', { messageId: 'm1', sessionId: 's1', costUsd: 0.05, turns: 1 });
    await append('slack.message.out', {
      channelId: 'C1',
      threadId: 'T1',
      text: 'Voici la reponse',
      length: 17,
      fallback: false,
      voicePasses: 1,
    });
    await append('session.done', { messageId: 'm1', threadId: 'T1', sessionId: 's1' });

    await append('session.start', {
      messageId: 'm2',
      threadId: 'T1',
      sessionId: 's1',
      resumed: true,
    });
    await append('tool.call', { messageId: 'm2', tool: 'Read', inputKeys: ['file_path'] });
    await append('session.usage', { messageId: 'm2', sessionId: 's1', costUsd: 0.02, turns: 1 });
    await append('session.failed', {
      messageId: 'm2',
      threadId: 'T1',
      sessionId: 's1',
      reason: 'error',
    });

    await append('session.start', {
      messageId: 'task:abc:attempt:1',
      threadId: 'task:abc:attempt:1',
      sessionId: null,
      resumed: false,
    });
    await append('tool.call', {
      messageId: 'task:abc:attempt:1',
      tool: 'Write',
      inputKeys: ['file_path'],
    });
    await append('session.usage', {
      messageId: 'task:abc:attempt:1',
      sessionId: 's2',
      costUsd: 0.1,
      turns: 1,
    });
    await append('session.done', {
      messageId: 'task:abc:attempt:1',
      threadId: 'task:abc:attempt:1',
      sessionId: 's2',
    });
  }

  it('GET /api/threads aggregates counters, cost and outcome correctly', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);

    const server = new DashboardServer({ azizHome, port: 45300 });
    await server.start();
    try {
      const result = await getJson<{ threads: ThreadSummaryView[]; truncated: boolean }>(
        server,
        '/api/threads?agent=leo',
      );
      expect(result.truncated).toBe(false);
      expect(result.threads).toHaveLength(2);
      const t1 = result.threads.find((t) => t.threadId === 'T1')!;
      expect(t1.kind).toBe('slack');
      expect(t1.turns).toBe(2);
      expect(t1.toolCalls).toBe(2);
      expect(t1.approvals).toEqual({ requested: 1, granted: 1, denied: 0, expired: 0 });
      expect(t1.costUsd).toBeCloseTo(0.07, 6);
      expect(t1.lastOutcome).toBe('failed');
      const task = result.threads.find((t) => t.threadId === 'task:abc:attempt:1')!;
      expect(task.kind).toBe('task');
      expect(task.lastOutcome).toBe('done');
    } finally {
      await server.stop();
    }
  });

  it('GET /api/threads 400s without ?agent', async () => {
    const server = new DashboardServer({ azizHome, port: 45301 });
    await server.start();
    try {
      const { status } = await get(server, '/api/threads');
      expect(status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/threads/detail returns the ordered events and foldable iterations for one thread', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);

    const server = new DashboardServer({ azizHome, port: 45302 });
    await server.start();
    try {
      const detail = await getJson<{
        threadId: string;
        events: Array<{ type: string }>;
        iterations: Array<{ outcome: string; sessionId: string | null }>;
        totals: { turns: number; toolCalls: number; costUsd: number };
      }>(server, '/api/threads/detail?agent=leo&thread=T1');
      expect(detail.threadId).toBe('T1');
      expect(detail.events.length).toBeGreaterThan(0);
      expect(detail.iterations).toHaveLength(2);
      expect(detail.iterations[0]!.outcome).toBe('done');
      expect(detail.iterations[1]!.outcome).toBe('failed');
      expect(detail.totals.turns).toBe(2);
      expect(detail.totals.toolCalls).toBe(2);
      expect(detail.totals.costUsd).toBeCloseTo(0.07, 6);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/threads/detail 400s without ?agent or ?thread', async () => {
    const server = new DashboardServer({ azizHome, port: 45303 });
    await server.start();
    try {
      expect((await get(server, '/api/threads/detail?agent=leo')).status).toBe(400);
      expect((await get(server, '/api/threads/detail?thread=T1')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/threads/export returns exact NDJSON as an attachment', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);
    const rawJournal = await readFile(paths.journal, 'utf8');
    const rawLines = rawJournal.split('\n').filter((l) => l.length > 0);
    const expected = rawLines
      .filter(
        (l) =>
          (JSON.parse(l) as { data: Record<string, unknown> }).data['messageId'] ===
          'task:abc:attempt:1',
      )
      .join('\n');

    const server = new DashboardServer({ azizHome, port: 45304 });
    await server.start();
    try {
      const { status, body, resHeaders } = await get(
        server,
        '/api/threads/export?agent=leo&thread=task:abc:attempt:1',
      );
      expect(status).toBe(200);
      expect(resHeaders['content-type']).toContain('application/x-ndjson');
      expect(String(resHeaders['content-disposition'])).toContain('attachment');
      expect(body.trimEnd()).toBe(expected);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/timeline returns marker events only, filterable by ?types', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);

    const server = new DashboardServer({ azizHome, port: 45305 });
    await server.start();
    try {
      const all = await getJson<{ events: Array<{ type: string }>; truncated: boolean }>(
        server,
        '/api/timeline?agent=leo',
      );
      expect(all.events.some((e) => e.type === 'tool.call')).toBe(false);
      expect(all.events.some((e) => e.type === 'session.done')).toBe(true);

      const filtered = await getJson<{ events: Array<{ type: string }> }>(
        server,
        '/api/timeline?agent=leo&types=approval.requested,approval.granted',
      );
      expect(filtered.events.length).toBeGreaterThan(0);
      expect(filtered.events.every((e) => e.type.startsWith('approval.'))).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/timeline 400s without ?agent', async () => {
    const server = new DashboardServer({ azizHome, port: 45306 });
    await server.start();
    try {
      expect((await get(server, '/api/timeline')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('GET /api/journal/search finds a match in data AND in type, scoped to one agent', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);

    const server = new DashboardServer({ azizHome, port: 45307 });
    await server.start();
    try {
      const byData = await getJson<{ hits: Array<{ type: string }>; truncated: boolean }>(
        server,
        '/api/journal/search?agent=leo&q=BASH',
      );
      expect(byData.hits.some((h) => h.type === 'tool.call')).toBe(true);

      const byType = await getJson<{ hits: Array<{ type: string; agent: string }> }>(
        server,
        '/api/journal/search?agent=leo&q=approval.granted',
      );
      expect(byType.hits).toHaveLength(1);
      expect(byType.hits[0]!.type).toBe('approval.granted');
      expect(byType.hits[0]!.agent).toBe('leo');
    } finally {
      await server.stop();
    }
  });

  it('GET /api/journal/search scans every agent when ?agent is omitted', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('nova'))) return;
    await seedThreadsFixture(await openAgentJournal('leo'));
    const novaJournal = await openAgentJournal('nova');
    await novaJournal.append({
      ts: new Date().toISOString(),
      agent: 'nova',
      type: 'note',
      data: { text: 'unique-nova-marker' },
    });

    const server = new DashboardServer({ azizHome, port: 45308 });
    await server.start();
    try {
      const result = await getJson<{ hits: Array<{ agent: string }> }>(
        server,
        '/api/journal/search?q=unique-nova-marker',
      );
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]!.agent).toBe('nova');
    } finally {
      await server.stop();
    }
  });

  it('GET /api/journal/search 400s without ?q', async () => {
    const server = new DashboardServer({ azizHome, port: 45309 });
    await server.start();
    try {
      expect((await get(server, '/api/journal/search')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('includes archived (rotated) history in /api/threads and /api/threads/export', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    await seedThreadsFixture(journal);

    const prevHome = process.env.AZIZ_HOME;
    process.env.AZIZ_HOME = azizHome;
    try {
      const program = buildProgram();
      await program.parseAsync(['journal', 'rotate', 'leo', '--reason', 'test'], { from: 'user' });
    } finally {
      if (prevHome === undefined) delete process.env.AZIZ_HOME;
      else process.env.AZIZ_HOME = prevHome;
    }

    // A fresh chain now exists at the same path -- add one more event to it
    // (a continuation of the SAME thread `T1`, post-rotation).
    const freshJournal = await openAgentJournal('leo');
    await freshJournal.append({
      ts: new Date(2026, 0, 3).toISOString(),
      agent: 'leo',
      type: 'session.start',
      data: { messageId: 'm3', threadId: 'T1', sessionId: 's1', resumed: true },
    });

    const server = new DashboardServer({ azizHome, port: 45310 });
    await server.start();
    try {
      const result = await getJson<{ threads: ThreadSummaryView[] }>(
        server,
        '/api/threads?agent=leo',
      );
      const t1 = result.threads.find((t) => t.threadId === 'T1')!;
      // 2 turns from the archived chain + 1 from the fresh one.
      expect(t1.turns).toBe(3);

      const { status, body } = await get(server, '/api/threads/export?agent=leo&thread=T1');
      expect(status).toBe(200);
      expect(body).toContain('"messageId":"m1"');
      expect(body).toContain('"messageId":"m3"');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/approvals', () => {
  async function startRealHost(
    name: string,
  ): Promise<{ gate: HostApprovalGate; server: HostSocketServer; token: string }> {
    const paths = webAgentPaths(azizHome, name);
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    // Two tokens since threat model C2: the dashboard reads the OPERATOR one.
    const token = randomUUID();
    await writeFile(paths.hostToken, `${randomUUID()}\n`, { mode: 0o600 });
    await writeFile(paths.operatorToken, `${token}\n`, { mode: 0o600 });

    const journal = await openAgentJournal(name);
    const gate = new HostApprovalGate({
      journal,
      agent: name,
      notify: () => Promise.resolve(),
      defaultTimeoutMs: 60_000,
    });
    const socketServer = new HostSocketServer({
      socketPath: paths.socket,
      modelToken: `model-${token}`,
      operatorToken: token,
      handlers: {
        onSlackReply: () => Promise.resolve(undefined),
        onSlackReact: () => Promise.resolve(undefined),
        onSlackStatus: () => Promise.resolve(undefined),
        onApprove: () => Promise.resolve(undefined),
        onMemoryNote: () => Promise.resolve(undefined),
        onTaskUpdate: () => Promise.resolve(undefined),
        onTaskNote: () => Promise.resolve(undefined),
        onSkillAcquire: () => Promise.resolve(undefined),
        onAccountRequest: () => Promise.resolve(undefined),
        onApprovalsList: () => gate.pending(),
        onApprovalsResolve: () => Promise.resolve({ ok: false }),
        onAuditNote: () => Promise.resolve({ ok: true }),
        ...unusedHostHandlers(),
      },
    });
    await socketServer.start();
    return { gate, server: socketServer, token };
  }

  it('lists a real pending approval with its remaining TTL', async () => {
    if (!(await createAgent('leo'))) return;
    const { gate, server: hostServer } = await startRealHost('leo');
    try {
      // Never awaited: this approval intentionally stays pending for the test.
      void gate.request({
        agent: 'leo',
        tool: 'Bash',
        input: { cmd: 'ls' },
        reason: 'test',
        timeoutMs: 60_000,
      });
      // Poll instead of a fixed sleep: under a fully parallel suite run the
      // journal append that precedes registration can take well over 20ms.
      const deadline = Date.now() + 5_000;
      while ((await gate.pending()).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const server = new DashboardServer({ azizHome, port: 45100 });
      await server.start();
      try {
        const result = await getJson<
          Array<{ agent: string; status: string; pending: Array<{ tool: string; ttlMs: number }> }>
        >(server, '/api/approvals');
        expect(result).toHaveLength(1);
        expect(result[0]!.status).toBe('ok');
        expect(result[0]!.pending).toHaveLength(1);
        expect(result[0]!.pending[0]!.tool).toBe('Bash');
        expect(result[0]!.pending[0]!.ttlMs).toBeGreaterThan(0);
        expect(result[0]!.pending[0]!.ttlMs).toBeLessThanOrEqual(60_000);
      } finally {
        await server.stop();
      }
    } finally {
      gate.dispose();
      await hostServer.stop();
    }
  });

  it('reports a dead host (no socket) as stopped', async () => {
    if (!(await createAgent('leo'))) return;
    // No socket, no live host: `lockLiveness` on a missing pidfile is already
    // false, which is exactly "stopped".
    const server = new DashboardServer({ azizHome, port: 45110 });
    await server.start();
    try {
      const result = await getJson<Array<{ agent: string; status: string }>>(
        server,
        '/api/approvals',
      );
      expect(result).toEqual([{ agent: 'leo', status: 'stopped', pending: [] }]);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/approvals/history', () => {
  interface HistoryEntry {
    id: string;
    agent: string;
    tool: string;
    requestedAt: string;
    outcome: 'granted' | 'denied' | 'expired' | 'pending';
    resolvedAt?: string;
    ttlMs?: number;
  }

  async function realGate(name: string): Promise<HostApprovalGate> {
    const journal = await openAgentJournal(name);
    return new HostApprovalGate({
      journal,
      agent: name,
      notify: () => Promise.resolve(),
      defaultTimeoutMs: 60_000,
    });
  }

  it('joins requested->outcome for granted/denied/expired/pending, newest first', async () => {
    if (!(await createAgent('leo'))) return;
    // The gate below is a REAL, live gate, so the agent's host must read as
    // alive: a request left pending by a host that is gone is reported
    // `expired` (it can never be answered), and this test is about the
    // still-answerable case.
    const leoPaths = webAgentPaths(azizHome, 'leo');
    await mkdir(leoPaths.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(leoPaths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    const gate = await realGate('leo');
    try {
      const grantedP = gate.request({
        agent: 'leo',
        tool: 'Bash',
        input: { command: 'echo granted' },
        reason: 'r1',
        timeoutMs: 60_000,
      });
      const deniedP = gate.request({
        agent: 'leo',
        tool: 'Write',
        input: { file_path: '/tmp/x' },
        reason: 'r2',
        timeoutMs: 60_000,
      });
      const expiredP = gate.request({
        agent: 'leo',
        tool: 'Read',
        input: { file_path: '/tmp/y' },
        reason: 'r3',
        timeoutMs: 100,
      });
      // Never resolved: intentionally stays pending for the assertion below.
      void gate.request({
        agent: 'leo',
        tool: 'mcp__aziz__x',
        input: {},
        reason: 'r4',
        timeoutMs: 60_000,
      });

      const deadline = Date.now() + 5_000;
      while ((await gate.pending()).length < 4 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const pending = await gate.pending();
      const grantedId = pending.find((p) => p.tool === 'Bash')!.id;
      const deniedId = pending.find((p) => p.tool === 'Write')!.id;

      await gate.resolve(grantedId, true, 'U-human', true);
      await gate.resolve(deniedId, false, 'U-human', true);
      await grantedP;
      await deniedP;
      await expiredP; // resolves to 'expired' on its own after 100ms.

      const server = new DashboardServer({ azizHome, port: 45120 });
      await server.start();
      try {
        const { entries } = await getJson<{ entries: HistoryEntry[]; total: number }>(
          server,
          '/api/approvals/history?agent=leo&limit=50',
        );
        expect(entries).toHaveLength(4);
        // Newest first: each entry's requestedAt is never earlier than the next's
        // (millisecond-resolution timestamps can tie between fast, unawaited requests).
        for (let i = 1; i < entries.length; i += 1) {
          expect(entries[i - 1]!.requestedAt >= entries[i]!.requestedAt).toBe(true);
        }

        const byTool = new Map(entries.map((e) => [e.tool, e]));
        expect(byTool.get('mcp__aziz__x')).toMatchObject({ outcome: 'pending', agent: 'leo' });
        expect(byTool.get('mcp__aziz__x')!.ttlMs).toBeGreaterThan(0);
        expect(byTool.get('Bash')).toMatchObject({ outcome: 'granted', agent: 'leo' });
        expect(byTool.get('Bash')!.resolvedAt).toBeDefined();
        expect(byTool.get('Write')).toMatchObject({ outcome: 'denied', agent: 'leo' });
        expect(byTool.get('Read')).toMatchObject({ outcome: 'expired', agent: 'leo' });
      } finally {
        await server.stop();
      }
    } finally {
      gate.dispose();
    }
  });

  it('aggregates every agent when agent is omitted, and bounds by limit', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mo'))) return;
    const leoGate = await realGate('leo');
    const moGate = await realGate('mo');
    try {
      await leoGate.request({
        agent: 'leo',
        tool: 'Bash',
        input: {},
        reason: 'r',
        timeoutMs: 100,
      });
      await moGate.request({
        agent: 'mo',
        tool: 'Bash',
        input: {},
        reason: 'r',
        timeoutMs: 100,
      });

      const server = new DashboardServer({ azizHome, port: 45121 });
      await server.start();
      try {
        const all = await getJson<{ entries: HistoryEntry[]; total: number }>(
          server,
          '/api/approvals/history?limit=50',
        );
        expect(all.entries.map((e) => e.agent).sort()).toEqual(['leo', 'mo']);
        expect(all.total).toBe(2);

        const capped = await getJson<{ entries: HistoryEntry[]; truncated: boolean }>(
          server,
          '/api/approvals/history?limit=1',
        );
        expect(capped.entries).toHaveLength(1);
        expect(capped.truncated).toBe(true);
      } finally {
        await server.stop();
      }
    } finally {
      leoGate.dispose();
      moGate.dispose();
    }
  });

  it('rejects an invalid agent name (400)', async () => {
    const server = new DashboardServer({ azizHome, port: 45122 });
    await server.start();
    try {
      const { status } = await get(server, '/api/approvals/history?agent=..%2f..%2fetc');
      expect(status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});
