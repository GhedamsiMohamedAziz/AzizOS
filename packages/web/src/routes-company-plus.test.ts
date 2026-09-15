/**
 * Lot « Tâches ++ » routes, end to end: a real {@link DashboardServer} on a
 * real port, the REAL `AdminActions` from `@aziz/cli`, a real `company.sqlite`
 * seeded through the real `Company`. No mocks.
 *
 * What is proven here is what the server DECIDES: the payload the board and
 * the timeline receive, the refusal of a cycle as a business error rather than
 * a 500, the audit line every mutation leaves, and the role each route is
 * scored at (a viewer reads the timeline, a viewer does not move a deadline).
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAdminActions } from '@aziz/cli';
import { createDashboardUser } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DashboardServer, type CompanyApiResponse } from './dashboard-server.js';
import { matchesCompanyPlus } from './routes-company-plus.js';
import type { CompanyTimelineApiResponse } from './routes-company-plus.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-tasks-plus-web-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

interface RawResponse {
  status: number;
  body: string;
}

function raw(
  port: number,
  path: string,
  method: string,
  body?: string,
  token?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: `127.0.0.1:${String(port)}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token !== undefined) headers['x-aziz-token'] = token;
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

function get(server: DashboardServer, path: string): Promise<RawResponse> {
  const sep = path.includes('?') ? '&' : '?';
  return raw(server.port, `${path}${sep}token=${server.token}`, 'GET');
}

function post(server: DashboardServer, path: string, payload: unknown): Promise<RawResponse> {
  return raw(
    server.port,
    `${path}?token=${server.token}`,
    'POST',
    JSON.stringify(payload),
    undefined,
  );
}

async function getJson<T>(server: DashboardServer, path: string): Promise<T> {
  const res = await get(server, path);
  expect(res.status, `${path} -> ${res.body}`).toBe(200);
  return JSON.parse(res.body) as T;
}

async function auditLines(): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const text = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> });
}

async function startServer(port: number): Promise<DashboardServer> {
  const server = new DashboardServer({ azizHome, port, admin: buildAdminActions(azizHome) });
  await server.start();
  return server;
}

/** goal -> project -> two tasks, all through the real admin routes. */
async function seed(server: DashboardServer): Promise<{
  projectId: string;
  first: string;
  second: string;
}> {
  const goal = JSON.parse(
    (await post(server, '/api/admin/company/goal', { title: 'Objectif', why: 'parce que' })).body,
  ) as { id: string };
  const project = JSON.parse(
    (await post(server, '/api/admin/company/project', { goalId: goal.id, title: 'Projet' })).body,
  ) as { id: string };
  const first = JSON.parse(
    (
      await post(server, '/api/admin/company/task', {
        projectId: project.id,
        title: 'Socle',
        priority: 10,
      })
    ).body,
  ) as { id: string };
  const second = JSON.parse(
    (
      await post(server, '/api/admin/company/task', {
        projectId: project.id,
        title: 'Dessus',
        priority: 20,
        dueAt: '2026-03-20',
      })
    ).body,
  ) as { id: string };
  return { projectId: project.id, first: first.id, second: second.id };
}

describe('deadlines over HTTP', () => {
  it('creates a task with a deadline, moves it, clears it, and audits each step', async () => {
    const server = await startServer(39860);
    try {
      const { second } = await seed(server);

      let board = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(board.tasks.find((t) => t.id === second)?.dueAt).toBe('2026-03-20T00:00:00.000Z');

      expect(
        (await post(server, '/api/admin/company/task-due', { taskId: second, dueAt: '2026-04-02' }))
          .status,
      ).toBe(200);
      board = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(board.tasks.find((t) => t.id === second)?.dueAt).toBe('2026-04-02T00:00:00.000Z');

      expect(
        (await post(server, '/api/admin/company/task-due', { taskId: second, dueAt: null })).status,
      ).toBe(200);
      board = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(board.tasks.find((t) => t.id === second)?.dueAt).toBeNull();

      const audited = (await auditLines()).filter((l) => l.type === 'admin.company.task.due');
      expect(audited).toHaveLength(2);
    } finally {
      await server.stop();
    }
  });

  it('400s on a missing taskId, on a bad dueAt type, and on a date that is not one', async () => {
    const server = await startServer(39861);
    try {
      const { second } = await seed(server);
      expect((await post(server, '/api/admin/company/task-due', { dueAt: null })).status).toBe(400);
      expect(
        (await post(server, '/api/admin/company/task-due', { taskId: second, dueAt: 42 })).status,
      ).toBe(400);
      const bad = await post(server, '/api/admin/company/task-due', {
        taskId: second,
        dueAt: 'jeudi',
      });
      expect(bad.status).toBe(400);
      expect(bad.body).toContain('ISO-8601');
    } finally {
      await server.stop();
    }
  });
});

describe('dependencies over HTTP', () => {
  it('declares an edge, shows it on the board and in the detail, then removes it', async () => {
    const server = await startServer(39862);
    try {
      const { first, second } = await seed(server);

      expect(
        (
          await post(server, '/api/admin/company/task-block', {
            taskId: second,
            blockedBy: first,
          })
        ).status,
      ).toBe(200);

      const board = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(board.tasks.find((t) => t.id === second)?.blockedBy).toEqual([first]);
      // The blocker itself is blocked by nothing.
      expect(board.tasks.find((t) => t.id === first)?.blockedBy).toEqual([]);

      const detail = await getJson<{
        blockedBy?: Array<{ taskId: string; title: string; pending: boolean }>;
        blocks?: Array<{ taskId: string }>;
      }>(server, `/api/admin/company/task?id=${second}`);
      expect(detail.blockedBy).toEqual([
        { taskId: first, title: 'Socle', status: 'backlog', pending: true },
      ]);

      const reverse = await getJson<{ blocks?: Array<{ taskId: string }> }>(
        server,
        `/api/admin/company/task?id=${first}`,
      );
      expect(reverse.blocks?.map((b) => b.taskId)).toEqual([second]);

      expect(
        (
          await post(server, '/api/admin/company/task-unblock', {
            taskId: second,
            blockedBy: first,
          })
        ).status,
      ).toBe(200);
      const after = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(after.tasks.find((t) => t.id === second)?.blockedBy).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('refuses a cycle as a 400 carrying the engine’s own reason, and audits the refusal', async () => {
    const server = await startServer(39863);
    try {
      const { first, second } = await seed(server);
      await post(server, '/api/admin/company/task-block', { taskId: second, blockedBy: first });

      const cycle = await post(server, '/api/admin/company/task-block', {
        taskId: first,
        blockedBy: second,
      });
      expect(cycle.status).toBe(400);
      expect(cycle.body).toContain('cycle');

      const refused = (await auditLines()).filter(
        (l) => l.type === 'admin.company.task.blocked_by.refused',
      );
      expect(refused).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it('400s without blockedBy', async () => {
    const server = await startServer(39864);
    try {
      const { second } = await seed(server);
      expect((await post(server, '/api/admin/company/task-block', { taskId: second })).status).toBe(
        400,
      );
    } finally {
      await server.stop();
    }
  });
});

describe('GET /api/company/timeline', () => {
  it('answers available:false on a home with no company database', async () => {
    const server = await startServer(39865);
    try {
      const timeline = await getJson<CompanyTimelineApiResponse>(server, '/api/company/timeline');
      expect(timeline.available).toBe(false);
      expect(timeline.tasks).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('returns the bars, the edges and the server’s own now, filtered by project', async () => {
    const server = await startServer(39866);
    try {
      const { projectId, first, second } = await seed(server);
      await post(server, '/api/admin/company/task-block', { taskId: second, blockedBy: first });

      const all = await getJson<CompanyTimelineApiResponse>(server, '/api/company/timeline');
      expect(all.available).toBe(true);
      expect(all.project).toBeNull();
      expect(all.tasks.map((t) => t.id).sort()).toEqual([first, second].sort());
      expect(all.dependencies).toEqual([{ taskId: second, blockedBy: first }]);
      expect(all.projects.map((p) => p.id)).toEqual([projectId]);
      expect(Number.isFinite(new Date(all.now).getTime())).toBe(true);
      // Nothing is finished yet, so no bar has a right edge of its own.
      expect(all.tasks.every((t) => t.endedAt === null)).toBe(true);
      expect(all.tasks.find((t) => t.id === second)?.dueAt).toBe('2026-03-20T00:00:00.000Z');

      const filtered = await getJson<CompanyTimelineApiResponse>(
        server,
        `/api/company/timeline?project=${projectId}`,
      );
      expect(filtered.project).toBe(projectId);
      expect(filtered.tasks).toHaveLength(2);

      const empty = await getJson<CompanyTimelineApiResponse>(
        server,
        '/api/company/timeline?project=proj_inexistant',
      );
      expect(empty.tasks).toEqual([]);
      expect(empty.dependencies).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});

describe('roles', () => {
  it('lets a viewer read the timeline and refuses it every mutation', async () => {
    const server = await startServer(39867);
    try {
      const { first, second } = await seed(server);
      const created = await createDashboardUser(azizHome, {
        name: 'viewer',
        role: 'viewer',
        createdBy: 'root',
      });
      expect(created.ok).toBe(true);
      const token = created.token as string;

      const read = await raw(server.port, '/api/company/timeline', 'GET', undefined, token);
      expect(read.status).toBe(200);

      for (const [path, payload] of [
        ['/api/admin/company/task-due', { taskId: second, dueAt: '2026-05-01' }],
        ['/api/admin/company/task-block', { taskId: second, blockedBy: first }],
        ['/api/admin/company/task-unblock', { taskId: second, blockedBy: first }],
      ] as const) {
        const res = await raw(server.port, path, 'POST', JSON.stringify(payload), token);
        expect(res.status, path).toBe(403);
      }
    } finally {
      await server.stop();
    }
  });

  it('404s the mutations when the server runs without admin actions', async () => {
    const server = new DashboardServer({ azizHome, port: 39868 });
    await server.start();
    try {
      const res = await post(server, '/api/admin/company/task-due', {
        taskId: 'task_x',
        dueAt: null,
      });
      expect(res.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('GET /api/company/report-weekly', () => {
  it('serves the same aggregation `aziz report weekly --json` prints', async () => {
    const server = await startServer(39869);
    try {
      await seed(server);
      const report = await getJson<{
        totals: { tasks_created: number; cost_usd: number };
        agents: unknown[];
        overdue_open: Array<{ title: string; due_at: string; status: string }>;
      }>(server, '/api/company/report-weekly');
      // Two tasks created just now, nothing finished, nothing spent.
      expect(report.totals.tasks_created).toBe(2);
      expect(report.totals.cost_usd).toBe(0);
      // « Dessus » carries a 2026-03-20 deadline and is still open, so it is
      // debt the report has to name — "open and already late", not "went late
      // this week" (nothing announced it: no supervisor ran here).
      expect(
        report.overdue_open.map((t) => ({
          title: t.title,
          due_at: t.due_at,
          status: t.status,
        })),
      ).toEqual([{ title: 'Dessus', due_at: '2026-03-20T00:00:00.000Z', status: 'backlog' }]);
    } finally {
      await server.stop();
    }
  });

  it('404s when the server runs without admin actions', async () => {
    const server = new DashboardServer({ azizHome, port: 39870 });
    await server.start();
    try {
      expect((await get(server, '/api/company/report-weekly')).status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('a company.sqlite written by an OLDER AZIZ', () => {
  /**
   * The dashboard reads a database it never migrates: the `ALTER TABLE` only
   * runs when a `Company` (CLI, host) opens the file. Before this lot's
   * guards, selecting `due_at` on such a file threw, the enclosing catch
   * answered "available, but empty", and the operator got a BLANK board.
   */
  async function writeLegacyCompany(): Promise<void> {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(azizHome, 'company.sqlite'));
    db.exec(`
      CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, why TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, title TEXT NOT NULL,
        status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
        description TEXT NOT NULL, assignee TEXT, status TEXT NOT NULL, priority INTEGER NOT NULL,
        created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO goals VALUES ('goal_old','Ancien','pourquoi','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
      INSERT INTO projects VALUES ('proj_old','goal_old','Projet','active','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
      INSERT INTO tasks VALUES ('task_old','proj_old','Ancienne tache','desc','leo','ready',7,'aziz','2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z');
    `);
    db.close();
  }

  it('still serves the board, with no deadline and no dependency', async () => {
    await writeLegacyCompany();
    const server = await startServer(39871);
    try {
      const board = await getJson<CompanyApiResponse>(server, '/api/company');
      expect(board.available).toBe(true);
      expect(board.tasks).toHaveLength(1);
      expect(board.tasks[0]).toMatchObject({
        id: 'task_old',
        title: 'Ancienne tache',
        dueAt: null,
        blockedBy: [],
      });
    } finally {
      await server.stop();
    }
  });

  it('still draws the timeline, with no arrows', async () => {
    await writeLegacyCompany();
    const server = await startServer(39872);
    try {
      const timeline = await getJson<CompanyTimelineApiResponse>(server, '/api/company/timeline');
      expect(timeline.available).toBe(true);
      expect(timeline.tasks).toHaveLength(1);
      expect(timeline.tasks[0]?.dueAt).toBeNull();
      expect(timeline.dependencies).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});

describe('the router hook itself', () => {
  /**
   * REGRESSION (this lot): the dispatch was first written as an
   * unconditional `await routeCompanyPlus(...)` at the top of `route()`. That
   * inserts a microtask hop before every OTHER handler, and
   * `dashboard-server.ts` documents that a `GET`/`DELETE` carrying a body plus
   * a slow handler trips Node's own bad-request handling on the socket — it
   * turned three `405`s into `400`s in `dashboard-server.test.ts`. The match
   * is synchronous now, and this pins it.
   */
  it('matches only this lot’s routes, and never anything else', () => {
    expect(matchesCompanyPlus(['api', 'company', 'timeline'], 'GET')).toBe(true);
    expect(matchesCompanyPlus(['api', 'company', 'report-weekly'], 'GET')).toBe(true);
    for (const action of ['task-due', 'task-block', 'task-unblock']) {
      expect(matchesCompanyPlus(['api', 'admin', 'company', action], 'POST')).toBe(true);
      // A wrong method still matches, so the handler can answer 405 rather
      // than letting the path fall through to "route inconnue".
      expect(matchesCompanyPlus(['api', 'admin', 'company', action], 'GET')).toBe(true);
    }

    // Everything the rest of the server owns must NOT be intercepted.
    for (const segments of [
      ['api', 'company'],
      ['api', 'admin', 'company', 'goal'],
      ['api', 'admin', 'company', 'task'],
      ['api', 'admin', 'company', 'task-status'],
      ['api', 'admin', 'memory', 'pin'],
      ['api', 'agents'],
      ['healthz'],
      [],
    ]) {
      expect(matchesCompanyPlus(segments, 'GET'), segments.join('/')).toBe(false);
      expect(matchesCompanyPlus(segments, 'POST'), segments.join('/')).toBe(false);
    }
  });

  it('still answers 405 on a known path hit with the wrong method', async () => {
    const server = await startServer(39873);
    try {
      expect((await get(server, '/api/admin/company/task-due')).status).toBe(405);
      expect((await get(server, '/api/admin/company/task-block')).status).toBe(405);
    } finally {
      await server.stop();
    }
  });
});
