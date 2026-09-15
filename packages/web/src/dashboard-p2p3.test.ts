/**
 * Lot « P2/P3 », end to end: real agents created by the real CLI, real
 * journals written by `@aziz/core`'s `FileEventJournal`, a real
 * `DashboardServer` bound to a real port, and the REAL `AdminActions` from
 * `@aziz/cli`. No mocks.
 *
 * Kept in its own file rather than appended to `dashboard-server.test.ts`
 * (already 6700 lines): four independent chantiers landing in one suite would
 * make every future failure a bisect through unrelated features.
 *
 * WHAT IS NOT TESTED HERE, and why: `POST /api/admin/watch/start` really
 * spawns a supervisor process, so the start/stop pair is exercised by the
 * Playwright suite against a temporary `$AZIZ_HOME` (`admin-flows.spec.ts`)
 * rather than inside a vitest worker that would leak a detached process on a
 * failed assertion. What IS proven here is everything that decides WHETHER
 * and HOW it would run: the route's existence, its authorization, its audit
 * entry, its refusal shape, and the mode/interval facts the UI acts on.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey } from '@aziz/agent-host';
import { AgeFileVault, FileEventJournal, parseAgentConfig, readWatchConfig } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildAdminActions, buildProgram } from '@aziz/cli';

import { webAgentPaths } from './agents.js';
import {
  DashboardServer,
  type ApprovalsHistoryApiResponse,
  type ConfigSummaryApiResponse,
  type JournalPageApiResponse,
  type ThreadsApiResponse,
  type WatchApiResponse,
} from './dashboard-server.js';

let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await promisify(execFile)('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-p2p3-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

async function createAgent(name: string): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP (loud): ssh-keygen not on PATH -- cannot create a real agent.');
    return false;
  }
  const program = buildProgram();
  const prev = process.env.AZIZ_HOME;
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
    if (prev === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = prev;
  }
  return true;
}

async function openAgentJournal(name: string): Promise<FileEventJournal> {
  const paths = webAgentPaths(azizHome, name);
  const identity = (await readFile(paths.ageKey, 'utf8')).trim();
  const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
  return FileEventJournal.create({
    filePath: paths.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });
}

interface RawResponse {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

function raw(port: number, path: string, method: string, body?: string): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${String(port)}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function get(server: DashboardServer, path: string): Promise<RawResponse> {
  const sep = path.includes('?') ? '&' : '?';
  return raw(server.port, `${path}${sep}token=${server.token}`, 'GET');
}

async function getJson<T>(server: DashboardServer, path: string): Promise<T> {
  const res = await get(server, path);
  expect(res.status, `${path} -> ${res.body}`).toBe(200);
  return JSON.parse(res.body) as T;
}

function post(server: DashboardServer, path: string, payload: unknown): Promise<RawResponse> {
  const sep = path.includes('?') ? '&' : '?';
  return raw(server.port, `${path}${sep}token=${server.token}`, 'POST', JSON.stringify(payload));
}

/** The dashboard's own audit trail, as raw NDJSON lines. */
async function auditLines(): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const text = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
}

/** A server with the REAL admin actions injected. */
async function startServer(port: number): Promise<DashboardServer> {
  const server = new DashboardServer({ azizHome, port, admin: buildAdminActions(azizHome) });
  await server.start();
  return server;
}

// ---------------------------------------------------------------------------
// §1 -- contrôle du superviseur
// ---------------------------------------------------------------------------

describe('P2/P3 §1: GET /api/watch reports the control facts', () => {
  it('reports the mode, the configured interval and no running interval on a cold home', async () => {
    const server = await startServer(39800);
    try {
      const watch = await getJson<WatchApiResponse>(server, '/api/watch');
      expect(watch.launched).toBe(false);
      // ALWAYS the detached process for a throwaway `$AZIZ_HOME`, even on a
      // machine where the launchd service really is installed: that service
      // supervises the operator's own home, and offering `bootout` from a
      // dashboard bound to a different one would stop a different fleet.
      expect(watch.mode).toBe('process');
      expect(watch.plistPath).toContain('dev.aziz.watch.plist');
      expect(watch.configuredIntervalMs).toBe(15_000);
      expect(watch.runningIntervalMs).toBeNull();
      expect(watch.startedAt).toBeNull();
      // Nothing is running, so nothing can owe a restart.
      expect(watch.restartRequired).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('reads back the interval an operator stored, and audits the change', async () => {
    const server = await startServer(39801);
    try {
      const res = await post(server, '/api/admin/watch/interval', { intervalMs: 45_000 });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, intervalMs: 45_000 });

      // On disk, through `@aziz/core`'s own reader -- not re-parsed here.
      expect((await readWatchConfig(azizHome)).intervalMs).toBe(45_000);
      const watch = await getJson<WatchApiResponse>(server, '/api/watch');
      expect(watch.configuredIntervalMs).toBe(45_000);

      const audited = (await auditLines()).find((l) => l.type === 'admin.watch.interval');
      expect(audited?.data).toMatchObject({ intervalMs: 45_000, agent: 'watch' });
    } finally {
      await server.stop();
    }
  });

  it('clamps an out-of-range interval and reports what it STORED', async () => {
    const server = await startServer(39802);
    try {
      const res = await post(server, '/api/admin/watch/interval', { intervalMs: 1 });
      expect(JSON.parse(res.body)).toMatchObject({ ok: true, intervalMs: 5_000 });
    } finally {
      await server.stop();
    }
  });

  it('400s (and audits a refusal) on a missing or unusable intervalMs', async () => {
    const server = await startServer(39803);
    try {
      expect((await post(server, '/api/admin/watch/interval', {})).status).toBe(400);
      expect((await post(server, '/api/admin/watch/interval', { intervalMs: 'x' })).status).toBe(
        400,
      );
      expect((await post(server, '/api/admin/watch/interval', { intervalMs: 0 })).status).toBe(400);
      const refusals = (await auditLines()).filter(
        (l) => l.type === 'admin.watch.interval.refused',
      );
      expect(refusals.length).toBeGreaterThanOrEqual(3);
    } finally {
      await server.stop();
    }
  });

  it('reports restartRequired when a LIVE supervisor booted on a different interval', async () => {
    // A supervisor that is really alive, from this test process's own pid --
    // the same "a pidfile pointing at a live process" trick the watch suite
    // uses -- plus the `watch.started` line a real supervisor writes at boot.
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });
    await writeFile(
      join(azizHome, 'watch-audit.ndjson'),
      `${JSON.stringify({
        seq: 1,
        ts: new Date().toISOString(),
        agent: 'watch',
        type: 'watch.started',
        data: { agent: 'watch', intervalMs: 15_000, agents: [] },
        prevHash: '0'.repeat(64),
        hash: 'x',
        hmac: 'y',
      })}\n`,
      { mode: 0o600 },
    );

    const server = await startServer(39804);
    try {
      const before = await getJson<WatchApiResponse>(server, '/api/watch');
      expect(before.supervisor.alive).toBe(true);
      expect(before.runningIntervalMs).toBe(15_000);
      expect(before.restartRequired).toBe(false);

      await post(server, '/api/admin/watch/interval', { intervalMs: 60_000 });
      const after = await getJson<WatchApiResponse>(server, '/api/watch');
      expect(after.configuredIntervalMs).toBe(60_000);
      expect(after.runningIntervalMs).toBe(15_000);
      // The whole point: the change is stored but NOT applied.
      expect(after.restartRequired).toBe(true);
      expect(after.startedAt).not.toBeNull();
    } finally {
      await server.stop();
    }
  });

  it('answers 404 on an unknown /api/admin/watch/<action>', async () => {
    const server = await startServer(39805);
    try {
      expect((await post(server, '/api/admin/watch/kickstart', {})).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// §2 -- filtres, pagination, export
// ---------------------------------------------------------------------------

describe('P2/P3 §2: /api/journal/<agent> filters, pages and exports', () => {
  /** Ten events, alternating type, one per hour, oldest first. */
  async function seed(name: string): Promise<string[]> {
    const journal = await openAgentJournal(name);
    const stamps: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ts = new Date(Date.UTC(2026, 0, 1, i)).toISOString();
      stamps.push(ts);
      await journal.append({
        ts,
        agent: name,
        type: i % 2 === 0 ? 'session.started' : 'session.done',
        data: { i, note: `evenement ${String(i)}` },
      });
    }
    return stamps;
  }

  it('pages newest-first and reports the real total', async () => {
    if (!(await createAgent('leo'))) return;
    await seed('leo');
    const server = await startServer(39810);
    try {
      const first = await getJson<JournalPageApiResponse>(server, '/api/journal/leo?limit=3');
      expect(first.events.map((e) => e.seq)).toEqual([10, 9, 8]);
      expect(first.total).toBe(10);
      expect(first.offset).toBe(0);
      expect(first.truncated).toBe(true);

      const second = await getJson<JournalPageApiResponse>(
        server,
        '/api/journal/leo?limit=3&offset=3',
      );
      expect(second.events.map((e) => e.seq)).toEqual([7, 6, 5]);
      expect(second.offset).toBe(3);

      const last = await getJson<JournalPageApiResponse>(
        server,
        '/api/journal/leo?limit=50&offset=0',
      );
      expect(last.truncated).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('filters by type and by time window, server-side', async () => {
    if (!(await createAgent('leo'))) return;
    const stamps = await seed('leo');
    const server = await startServer(39811);
    try {
      const byType = await getJson<JournalPageApiResponse>(
        server,
        '/api/journal/leo?type=session.done&limit=50',
      );
      expect(byType.total).toBe(5);
      expect(byType.events.every((e) => e.type === 'session.done')).toBe(true);

      // Bounds are INCLUSIVE on both ends: events 2..4 of ten.
      const window = await getJson<JournalPageApiResponse>(
        server,
        `/api/journal/leo?limit=50&since=${encodeURIComponent(stamps[2]!)}&until=${encodeURIComponent(stamps[4]!)}`,
      );
      expect(window.total).toBe(3);

      const both = await getJson<JournalPageApiResponse>(
        server,
        `/api/journal/leo?limit=50&type=session.started&since=${encodeURIComponent(stamps[2]!)}`,
      );
      // Events 2, 4, 6, 8 are `session.started` at or after `stamps[2]`.
      expect(both.total).toBe(4);
    } finally {
      await server.stop();
    }
  });

  it('exports the FILTERED SET, not the page, in both formats', async () => {
    if (!(await createAgent('leo'))) return;
    await seed('leo');
    const server = await startServer(39812);
    try {
      // `limit=1` would give a one-row PAGE; the export must ignore it.
      const ndjson = await get(server, '/api/journal/leo?type=session.done&limit=1&format=ndjson');
      expect(ndjson.status).toBe(200);
      expect(ndjson.headers['content-type']).toContain('application/x-ndjson');
      expect(ndjson.headers['content-disposition']).toContain('journal-leo.ndjson');
      const rows = ndjson.body.split('\n').map((l) => JSON.parse(l) as { type: string });
      expect(rows).toHaveLength(5);
      expect(rows.every((r) => r.type === 'session.done')).toBe(true);

      const csv = await get(server, '/api/journal/leo?limit=1&format=csv');
      expect(csv.headers['content-type']).toContain('text/csv');
      expect(csv.body.split('\n')[0]).toBe('"seq","ts","agent","type","data"');
      expect(csv.body.split('\n')).toHaveLength(11); // header + 10 rows
    } finally {
      await server.stop();
    }
  });
});

describe('P2/P3 §2: /api/threads and /api/journal/search filter, page and export', () => {
  async function seedThreads(name: string): Promise<void> {
    const journal = await openAgentJournal(name);
    const append = async (
      threadId: string,
      type: string,
      ts: string,
      data: Record<string, unknown> = {},
    ): Promise<void> => {
      await journal.append({ ts, agent: name, type, data: { threadId, ...data } });
    };
    await append('task:a:attempt:1', 'session.started', '2026-01-01T00:00:00.000Z');
    await append('task:a:attempt:1', 'session.done', '2026-01-01T00:10:00.000Z', { costUsd: 1 });
    // A Slack thread is recognised by the CHANNEL an inbound message carries,
    // not by the shape of its id (see `classifyKind` in `journal-threads.ts`),
    // so the thread starts the way a real one does: with `message.in`.
    await append('slack:C1:1.1', 'message.in', '2026-01-01T23:59:00.000Z', {
      messageId: 'M1',
      channelId: 'C1',
      text: 'salut',
    });
    await append('slack:C1:1.1', 'session.started', '2026-01-02T00:00:00.000Z', {
      channelId: 'C1',
    });
    await append('slack:C1:1.1', 'session.failed', '2026-01-02T00:10:00.000Z', {
      channelId: 'C1',
      error: 'marqueur-unique-nova',
    });
  }

  it('filters threads by kind, by status and by last-activity window', async () => {
    if (!(await createAgent('leo'))) return;
    await seedThreads('leo');
    const server = await startServer(39820);
    try {
      const all = await getJson<ThreadsApiResponse>(server, '/api/threads?agent=leo&limit=50');
      expect(all.total).toBe(2);

      const tasks = await getJson<ThreadsApiResponse>(
        server,
        '/api/threads?agent=leo&limit=50&type=task',
      );
      expect(tasks.threads.map((t) => t.kind)).toEqual(['task']);

      const failed = await getJson<ThreadsApiResponse>(
        server,
        '/api/threads?agent=leo&limit=50&status=failed',
      );
      expect(failed.threads.map((t) => t.lastOutcome)).toEqual(['failed']);

      // The window matches LAST activity: the Slack thread ended on Jan 2.
      const window = await getJson<ThreadsApiResponse>(
        server,
        '/api/threads?agent=leo&limit=50&since=2026-01-02T00:00:00.000Z',
      );
      expect(window.total).toBe(1);
      expect(window.threads[0]!.kind).toBe('slack');
    } finally {
      await server.stop();
    }
  });

  it('pages threads with offset/limit and reports truncated honestly', async () => {
    if (!(await createAgent('leo'))) return;
    await seedThreads('leo');
    const server = await startServer(39821);
    try {
      const page = await getJson<ThreadsApiResponse>(server, '/api/threads?agent=leo&limit=1');
      expect(page.threads).toHaveLength(1);
      expect(page.total).toBe(2);
      expect(page.truncated).toBe(true);

      const rest = await getJson<ThreadsApiResponse>(
        server,
        '/api/threads?agent=leo&limit=1&offset=1',
      );
      expect(rest.threads).toHaveLength(1);
      expect(rest.truncated).toBe(false);
      expect(rest.threads[0]!.threadId).not.toBe(page.threads[0]!.threadId);
    } finally {
      await server.stop();
    }
  });

  it('exports threads as CSV with a fixed column list', async () => {
    if (!(await createAgent('leo'))) return;
    await seedThreads('leo');
    const server = await startServer(39822);
    try {
      const csv = await get(server, '/api/threads?agent=leo&limit=1&format=csv');
      expect(csv.status).toBe(200);
      const lines = csv.body.split('\n');
      expect(lines[0]).toBe(
        '"threadId","kind","title","turns","toolCalls","costUsd","lastOutcome","firstAt","lastAt"',
      );
      expect(lines).toHaveLength(3); // header + both threads, despite limit=1
    } finally {
      await server.stop();
    }
  });

  it('narrows a journal search by window and pages it', async () => {
    if (!(await createAgent('leo'))) return;
    await seedThreads('leo');
    const server = await startServer(39823);
    try {
      const hit = await getJson<{ hits: unknown[]; total?: number }>(
        server,
        '/api/journal/search?agent=leo&q=marqueur-unique-nova&limit=50',
      );
      expect(hit.total).toBe(1);

      const outside = await getJson<{ hits: unknown[]; total?: number }>(
        server,
        '/api/journal/search?agent=leo&q=marqueur-unique-nova&limit=50&until=2026-01-01T23:59:59.000Z',
      );
      expect(outside.total).toBe(0);

      const exported = await get(
        server,
        '/api/journal/search?agent=leo&q=session&limit=1&format=ndjson',
      );
      expect(exported.status).toBe(200);
      expect(exported.body.split('\n').length).toBeGreaterThan(1);
    } finally {
      await server.stop();
    }
  });
});

describe('P2/P3 §2: /api/approvals/history carries the command and bounds the export', () => {
  /** Two approvals as a real host journals them, including the redacted preview. */
  async function seedApprovals(name: string): Promise<void> {
    const journal = await openAgentJournal(name);
    await journal.append({
      ts: '2026-01-01T00:00:00.000Z',
      agent: name,
      type: 'approval.requested',
      data: {
        id: 'a1',
        tool: 'Bash',
        reason: 'pousser la branche',
        inputKeys: ['command'],
        inputPreview: `command=${'x'.repeat(400)}`,
        timeoutMs: 60_000,
      },
    });
    await journal.append({
      ts: '2026-01-01T00:01:00.000Z',
      agent: name,
      type: 'approval.granted',
      data: { id: 'a1', tool: 'Bash' },
    });
    await journal.append({
      ts: '2026-01-02T00:00:00.000Z',
      agent: name,
      type: 'approval.requested',
      data: { id: 'a2', tool: 'Write', reason: 'ecrire', inputKeys: ['path'], timeoutMs: 1 },
    });
    await journal.append({
      ts: '2026-01-02T00:00:01.000Z',
      agent: name,
      type: 'approval.denied',
      data: { id: 'a2', tool: 'Write' },
    });
  }

  it('returns the full command and reason, newest first, in a paged envelope', async () => {
    if (!(await createAgent('leo'))) return;
    await seedApprovals('leo');
    const server = await startServer(39830);
    try {
      const page = await getJson<ApprovalsHistoryApiResponse>(
        server,
        '/api/approvals/history?agent=leo&limit=50',
      );
      expect(page.total).toBe(2);
      expect(page.entries.map((e) => e.id)).toEqual(['a2', 'a1']);
      const granted = page.entries.find((e) => e.id === 'a1')!;
      expect(granted.outcome).toBe('granted');
      expect(granted.reason).toBe('pousser la branche');
      // The UI shows the command IN FULL (400 chars here) and folds it.
      expect(granted.command).toHaveLength('command='.length + 400);
      // A request journaled before previews existed simply has none.
      expect(page.entries.find((e) => e.id === 'a2')!.command).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  it('filters by outcome and by time window', async () => {
    if (!(await createAgent('leo'))) return;
    await seedApprovals('leo');
    const server = await startServer(39831);
    try {
      const denied = await getJson<ApprovalsHistoryApiResponse>(
        server,
        '/api/approvals/history?limit=50&status=denied',
      );
      expect(denied.entries.map((e) => e.id)).toEqual(['a2']);

      const day1 = await getJson<ApprovalsHistoryApiResponse>(
        server,
        '/api/approvals/history?limit=50&until=2026-01-01T23:59:59.000Z',
      );
      expect(day1.entries.map((e) => e.id)).toEqual(['a1']);
    } finally {
      await server.stop();
    }
  });

  it('TRUNCATES the command at 200 characters in an export, in both formats', async () => {
    if (!(await createAgent('leo'))) return;
    await seedApprovals('leo');
    const server = await startServer(39832);
    try {
      const ndjson = await get(server, '/api/approvals/history?limit=1&format=ndjson');
      const rows = ndjson.body
        .split('\n')
        .map((l) => JSON.parse(l) as { id: string; command?: string });
      // The export is the filtered SET (both rows), not the one-row page.
      expect(rows).toHaveLength(2);
      const exported = rows.find((r) => r.id === 'a1')!;
      // 200 characters plus the ellipsis this codebase truncates with.
      expect(exported.command).toHaveLength(201);
      expect(exported.command!.endsWith('…')).toBe(true);

      const csv = await get(server, '/api/approvals/history?limit=50&format=csv');
      expect(csv.body.split('\n')[0]).toBe(
        '"requestedAt","agent","tool","command","reason","outcome","resolvedAt","id"',
      );
      // The long command never leaves in full, whatever the encoding.
      expect(csv.body).not.toContain('x'.repeat(210));
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// §3 -- réglages mail et annuaire des pairs
// ---------------------------------------------------------------------------

describe('P2/P3 §3: POST /api/admin/mail/settings', () => {
  /** Attach a real `mail:` block to a real `agent.yaml`, the way `aziz connect mail` does. */
  async function connectMailbox(name: string): Promise<void> {
    const paths = webAgentPaths(azizHome, name);
    const yaml = await readFile(paths.agentYaml, 'utf8');
    await writeFile(
      paths.agentYaml,
      `${yaml}\nmail:\n  provider: gmail\n  address: ${name}@example.com\n  allow_senders:\n    - aziz@example.com\n`,
      { mode: 0o600 },
    );
    // Prove the document is still valid before the test acts on it.
    parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  }

  it('patches only the fields provided, keeps comments, and revalidates', async () => {
    if (!(await createAgent('leo'))) return;
    await connectMailbox('leo');
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');
    expect(before).toContain('#'); // the generated document really has comments

    const server = await startServer(39840);
    try {
      const res = await post(server, '/api/admin/mail/settings', {
        agent: 'leo',
        allowSenders: ['@example.org', 'leo@example.com'],
        sendPolicy: 'auto',
        autoSendDomains: ['example.org'],
        pollInterval: '30s',
      });
      expect(res.status, res.body).toBe(200);

      const after = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      expect(after.mail?.allow_senders).toEqual(['@example.org', 'leo@example.com']);
      expect(after.mail?.send_policy).toBe('auto');
      expect(after.mail?.auto_send_domains).toEqual(['example.org']);
      expect(after.mail?.poll_interval).toBe('30s');
      // Untouched by this patch, and still there.
      expect(after.mail?.address).toBe('leo@example.com');
      expect(await readFile(paths.agentYaml, 'utf8')).toContain('#');

      // Read back through the API the UI actually uses.
      const summary = await getJson<ConfigSummaryApiResponse>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(summary.mail).toMatchObject({ sendPolicy: 'auto', pollInterval: '30s' });

      // The audit records WHICH FIELDS changed, never the addresses.
      const entry = (await auditLines()).find((l) => l.type === 'admin.mail.settings.updated');
      expect(entry?.data['fields']).toEqual([
        'allowSenders',
        'autoSendDomains',
        'sendPolicy',
        'pollInterval',
      ]);
      expect(JSON.stringify(entry)).not.toContain('example.org');
    } finally {
      await server.stop();
    }
  });

  it('accepts an EMPTY allow list (which means "hears nobody") but refuses a malformed entry', async () => {
    if (!(await createAgent('leo'))) return;
    await connectMailbox('leo');
    const server = await startServer(39841);
    try {
      expect(
        (await post(server, '/api/admin/mail/settings', { agent: 'leo', allowSenders: [] })).status,
      ).toBe(200);
      const paths = webAgentPaths(azizHome, 'leo');
      expect(parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).mail?.allow_senders).toEqual(
        [],
      );

      const bad = await post(server, '/api/admin/mail/settings', {
        agent: 'leo',
        allowSenders: ['pas-une-adresse'],
      });
      expect(bad.status).toBe(400);
      // Nothing was written: the previous (empty) list survives.
      expect(parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).mail?.allow_senders).toEqual(
        [],
      );
    } finally {
      await server.stop();
    }
  });

  it('refuses an agent with no mail: block, and one that does not exist', async () => {
    if (!(await createAgent('leo'))) return;
    const server = await startServer(39842);
    try {
      const noMail = await post(server, '/api/admin/mail/settings', {
        agent: 'leo',
        sendPolicy: 'auto',
      });
      expect(noMail.status).toBe(400);
      expect(noMail.body).toContain('mail');

      expect(
        (await post(server, '/api/admin/mail/settings', { agent: 'nobody', sendPolicy: 'auto' }))
          .status,
      ).toBe(400);
      expect((await post(server, '/api/admin/mail/settings', {})).status).toBe(400);
      // An empty patch is a refusal, not a silent no-op.
      expect((await post(server, '/api/admin/mail/settings', { agent: 'leo' })).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('P2/P3 §3: POST /api/admin/peers', () => {
  /** What `aziz team link` writes once it has resolved a real `auth.test`. */
  async function linkSlackIdentity(name: string, userId: string): Promise<void> {
    const paths = webAgentPaths(azizHome, name);
    await writeFile(
      join(paths.stateDir, 'slack-identity.json'),
      `${JSON.stringify({ user_id: userId }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  it("surfaces each agent's own Slack id on /api/agents, which is what the picker needs", async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mo'))) return;
    await linkSlackIdentity('mo', 'U0MO');
    const server = await startServer(39850);
    try {
      const agents = await getJson<{ name: string; slackUserId: string | null }[]>(
        server,
        '/api/agents',
      );
      expect(agents.find((a) => a.name === 'mo')!.slackUserId).toBe('U0MO');
      // Never linked: `null`, so the UI can say why it cannot be a peer.
      expect(agents.find((a) => a.name === 'leo')!.slackUserId).toBeNull();
    } finally {
      await server.stop();
    }
  });

  it('resolves names to the ids on disk and replaces the whole list', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mo'))) return;
    if (!(await createAgent('nova'))) return;
    await linkSlackIdentity('mo', 'U0MO');
    await linkSlackIdentity('nova', 'U0NOVA');

    const server = await startServer(39851);
    const paths = webAgentPaths(azizHome, 'leo');
    try {
      expect(
        (await post(server, '/api/admin/peers', { agent: 'leo', peers: ['mo', 'nova'] })).status,
      ).toBe(200);
      let config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      expect(config.slack.peer_agents).toEqual([
        { name: 'mo', user_id: 'U0MO' },
        { name: 'nova', user_id: 'U0NOVA' },
      ]);

      // REPLACES, never merges: removing a peer has to be expressible.
      expect(
        (await post(server, '/api/admin/peers', { agent: 'leo', peers: ['nova'] })).status,
      ).toBe(200);
      config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      expect(config.slack.peer_agents).toEqual([{ name: 'nova', user_id: 'U0NOVA' }]);

      const audited = (await auditLines()).find((l) => l.type === 'admin.peers.updated');
      expect(audited?.data).toMatchObject({ agent: 'leo' });
    } finally {
      await server.stop();
    }
  });

  it('writes the exchange limit alongside, and only when asked', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mo'))) return;
    await linkSlackIdentity('mo', 'U0MO');
    const server = await startServer(39852);
    const paths = webAgentPaths(azizHome, 'leo');
    try {
      await post(server, '/api/admin/peers', { agent: 'leo', peers: ['mo'], exchangeLimit: 12 });
      expect(
        parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).slack.peer_exchange_limit,
      ).toBe(12);

      // Omitted: the stored value survives.
      await post(server, '/api/admin/peers', { agent: 'leo', peers: [] });
      expect(
        parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).slack.peer_exchange_limit,
      ).toBe(12);

      const summary = await getJson<ConfigSummaryApiResponse>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(summary.slack?.peerExchangeLimit).toBe(12);
    } finally {
      await server.stop();
    }
  });

  it('REFUSES a peer whose Slack identity was never resolved, naming it', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mo'))) return;
    const server = await startServer(39853);
    try {
      const res = await post(server, '/api/admin/peers', { agent: 'leo', peers: ['mo'] });
      expect(res.status).toBe(400);
      expect(res.body).toContain('mo');
      expect(res.body).toContain('team link');
      // Nothing written.
      const config = parseAgentConfig(
        await readFile(webAgentPaths(azizHome, 'leo').agentYaml, 'utf8'),
      );
      expect(config.slack.peer_agents).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('refuses an agent naming ITSELF as a peer', async () => {
    if (!(await createAgent('leo'))) return;
    await linkSlackIdentity('leo', 'U0LEO');
    const server = await startServer(39854);
    try {
      const res = await post(server, '/api/admin/peers', { agent: 'leo', peers: ['leo'] });
      expect(res.status).toBe(400);
      expect(res.body).toContain('propre pair');
    } finally {
      await server.stop();
    }
  });

  it('400s without an agent or without a peers array', async () => {
    if (!(await createAgent('leo'))) return;
    const server = await startServer(39855);
    try {
      expect((await post(server, '/api/admin/peers', { peers: [] })).status).toBe(400);
      expect((await post(server, '/api/admin/peers', { agent: 'leo' })).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// §4 -- confort
// ---------------------------------------------------------------------------

describe('P2/P3 §4: GET /api/agents/<name>/avatar', () => {
  it('serves the real avatar.svg under its own restrictive CSP', async () => {
    if (!(await createAgent('leo'))) return;
    const server = await startServer(39860);
    try {
      const res = await get(server, '/api/agents/leo/avatar');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('image/svg+xml');
      expect(res.headers['content-security-policy']).toContain("default-src 'none'");
      expect(res.body).toContain('<svg');
      // Byte for byte what is on disk -- nothing is templated in.
      const onDisk = await readFile(
        join(webAgentPaths(azizHome, 'leo').root, 'avatar.svg'),
        'utf8',
      );
      expect(res.body).toBe(onDisk);
    } finally {
      await server.stop();
    }
  });

  it('404s for an agent with no avatar, 400s on a traversal attempt, and stays token-gated', async () => {
    const server = await startServer(39861);
    try {
      expect((await get(server, '/api/agents/ghost/avatar')).status).toBe(404);
      expect((await get(server, '/api/agents/..%2f..%2fetc/avatar')).status).toBe(400);
      const unauth = await raw(server.port, '/api/agents/leo/avatar', 'GET');
      expect(unauth.status).toBe(401);
    } finally {
      await server.stop();
    }
  });
});

describe('P2/P3 §4: /api/config-summary channel names', () => {
  it('never reaches the network without ?resolveChannels=1, and serves the cache when it can', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const yaml = await readFile(paths.agentYaml, 'utf8');
    // Declare a channel the way `aziz team create` does.
    await writeFile(paths.agentYaml, yaml.replace('  channels: []', '  channels:\n    - C0PROD'), {
      mode: 0o600,
    });
    expect(parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).slack.channels).toEqual([
      'C0PROD',
    ]);

    const server = await startServer(39870);
    try {
      // No cache yet: ids stay ids, and nothing was asked of Slack (the agent
      // has no bot token, so `resolveChannels` could not call out either).
      const cold = await getJson<ConfigSummaryApiResponse>(
        server,
        '/api/config-summary?agent=leo&resolveChannels=1',
      );
      expect(cold.slack?.channels).toEqual(['C0PROD']);
      expect(cold.slack?.channelNames).toBeUndefined();

      // A cache entry, as a previous on-demand resolution would have left it.
      await mkdir(join(azizHome, 'cache'), { recursive: true, mode: 0o700 });
      await writeFile(
        join(azizHome, 'cache', 'slack-channels.json'),
        JSON.stringify({ C0PROD: { name: 'produit', at: Date.now() } }),
        { mode: 0o600 },
      );

      // The POLLED read (no `resolveChannels`) now serves the name for free.
      const warm = await getJson<ConfigSummaryApiResponse>(server, '/api/config-summary?agent=leo');
      expect(warm.slack?.channelNames).toEqual({ C0PROD: 'produit' });
    } finally {
      await server.stop();
    }
  });
});
