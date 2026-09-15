/**
 * DashboardServer: the findings of the dashboard audit.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import {
  DashboardServer,
  type ApprovalHistoryEntry,
  type HealthzResponse,
} from './dashboard-server.js';

import {
  setupDashboardHome,
  openTestCompany,
  azizHome,
  createAgent,
  get,
  getJson,
  openAgentJournal,
  rawRequest,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: approvals orphaned by a dead host (audit bug 2)', () => {
  it('reports a pending approval as expired once the host that asked is gone', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    // A real `approval.requested` with no resolving event, exactly what a host
    // killed mid-question leaves behind. No host pidfile is written, so the
    // agent's host is genuinely not alive.
    await journal.append({
      ts: new Date(Date.now() - 60_000).toISOString(),
      agent: 'leo',
      type: 'approval.requested',
      data: { id: 'orphan-1', tool: 'Bash', reason: 'shell', timeoutMs: 1_800_000 },
    });

    const server = new DashboardServer({ azizHome, port: 44610 });
    await server.start();
    try {
      const history = await getJson<{ entries: ApprovalHistoryEntry[] }>(
        server,
        '/api/approvals/history',
      );
      const entry = history.entries.find((e) => e.id === 'orphan-1');
      expect(entry).toBeDefined();
      expect(entry?.outcome).toBe('expired');

      // And the live view agrees: nothing is awaiting a human decision, which
      // is what the overview KPI counts.
      const live = await getJson<Array<{ agent: string; status: string; pending: unknown[] }>>(
        server,
        '/api/approvals',
      );
      expect(live.every((h) => h.pending.length === 0)).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: truncated really reflects the limit (audit bug 3)', () => {
  it('flags /api/threads, /api/timeline and /api/journal/search when limit drops rows', async () => {
    if (!(await createAgent('leo'))) return;
    const journal = await openAgentJournal('leo');
    // Three distinct threads, each a real session with a real marker event.
    for (const id of ['T1', 'T2', 'T3']) {
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'message.in',
        data: {
          messageId: `m-${id}`,
          channelId: 'C1',
          threadId: id,
          userId: 'U1',
          kind: 'mention',
          textLength: 4,
        },
      });
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'session.start',
        data: { messageId: `m-${id}`, threadId: id, sessionId: null, resumed: false },
      });
    }

    const server = new DashboardServer({ azizHome, port: 44611 });
    await server.start();
    try {
      const capped = await getJson<{ threads: unknown[]; truncated: boolean }>(
        server,
        '/api/threads?agent=leo&limit=2',
      );
      expect(capped.threads).toHaveLength(2);
      expect(capped.truncated).toBe(true);

      const whole = await getJson<{ threads: unknown[]; truncated: boolean }>(
        server,
        '/api/threads?agent=leo&limit=50',
      );
      expect(whole.threads).toHaveLength(3);
      expect(whole.truncated).toBe(false);

      const timeline = await getJson<{ events: unknown[]; truncated: boolean }>(
        server,
        '/api/timeline?agent=leo&limit=1',
      );
      expect(timeline.events).toHaveLength(1);
      expect(timeline.truncated).toBe(true);

      const search = await getJson<{ hits: unknown[]; truncated: boolean }>(
        server,
        '/api/journal/search?agent=leo&q=session&limit=1',
      );
      expect(search.hits).toHaveLength(1);
      expect(search.truncated).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: fleet health (audit bug 5)', () => {
  it('is degraded, not ok, while a configured agent has no live host', async () => {
    if (!(await createAgent('leo'))) return;
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });

    const server = new DashboardServer({ azizHome, port: 44612 });
    await server.start();
    try {
      const { status, body } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      // One agent, no host: `down` is reserved for "nothing is supervised".
      expect(status).toBe(503);
      const health = JSON.parse(body) as HealthzResponse;
      expect(health.agents.dead).toBe(1);
      expect(health.status).not.toBe('ok');
    } finally {
      await server.stop();
    }
  });

  it('counts a recent critical alert as degrading', async () => {
    const alerts = FileEventJournal.create({
      filePath: join(azizHome, 'alerts.ndjson'),
      hmacKey: randomBytes(32),
    });
    await alerts.append({
      ts: new Date().toISOString(),
      agent: 'alerts',
      type: 'alert.emitted',
      data: { severity: 'critical', kind: 'budget.exceeded', title: 't', detail: 'd' },
    });
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });

    const server = new DashboardServer({ azizHome, port: 44613 });
    await server.start();
    try {
      const { body } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      const health = JSON.parse(body) as HealthzResponse;
      expect(health.recentCriticalAlerts).toBe(1);
      expect(health.status).toBe('degraded');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: watch per-agent roll-up (audit bug 6)', () => {
  it('excludes the supervisor itself from perAgent', async () => {
    const watchJournal = FileEventJournal.create({
      filePath: join(azizHome, 'watch-audit.ndjson'),
      hmacKey: randomBytes(32),
    });
    await watchJournal.append({
      ts: new Date().toISOString(),
      agent: 'watch',
      type: 'watch.started',
      // `buildWatchSummary` reads the agent off the event DATA (that is how
      // `aziz watch` journals it), so the supervisor's own name lives here.
      data: { agent: 'watch', intervalMs: 15_000, agents: 1 },
    });
    await watchJournal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'watch.restarted',
      data: { agent: 'leo', pid: 4242, attempt: 1 },
    });

    const server = new DashboardServer({ azizHome, port: 44614 });
    await server.start();
    try {
      const watch = await getJson<{
        events: Array<{ agent: string }>;
        perAgent: Array<{ agent: string }>;
      }>(server, '/api/watch');
      expect(watch.perAgent.map((p) => p.agent)).toEqual(['leo']);
      // The supervisor's own events still belong in the feed.
      expect(watch.events.some((e) => e.agent === 'watch')).toBe(true);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: budgets and costs share one window (audit bug 7)', () => {
  it('shows a spend recorded now in BOTH /api/costs and /api/budgets.daySpentUsd', async () => {
    if (!(await createAgent('leo'))) return;
    const { company, human } = openTestCompany(azizHome);
    try {
      await company.recordSpend(human, 'leo', 12.25);
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 44615 });
    await server.start();
    try {
      const today = new Date().toISOString().slice(0, 10);
      const costs = await getJson<{
        totals: Array<{ agent: string; day: string; usd: number }>;
      }>(server, '/api/costs');
      const todayRow = costs.totals.find((t) => t.agent === 'leo' && t.day === today);
      expect(todayRow?.usd).toBeCloseTo(12.25, 6);

      const budgets = await getJson<{
        agents: Array<{ agent: string; daySpentUsd: number; monthSpentUsd: number }>;
      }>(server, '/api/budgets');
      const leo = budgets.agents.find((a) => a.agent === 'leo');
      // The whole point of the fix: one spend, one window, one number.
      expect(leo?.daySpentUsd).toBeCloseTo(todayRow?.usd ?? -1, 6);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: finished tasks are served (audit bug 10)', () => {
  it('returns done tasks only under ?include=done', async () => {
    const { company, human } = openTestCompany(azizHome);
    let taskId: string;
    try {
      const goal = await company.createGoal(human, { title: 'g', why: 'w' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'p' });
      const task = await company.createTask(human, { projectId: project.id, title: 'finie' });
      taskId = task.id;
      for (const next of ['ready', 'in_progress', 'review', 'done'] as const) {
        await company.updateTaskStatus(human, task.id, next);
      }
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 44616 });
    await server.start();
    try {
      const open = await getJson<{ tasks: Array<{ id: string; status: string }> }>(
        server,
        '/api/company',
      );
      expect(open.tasks.some((t) => t.id === taskId)).toBe(false);

      const withDone = await getJson<{ tasks: Array<{ id: string; status: string }> }>(
        server,
        '/api/company?include=done',
      );
      const done = withDone.tasks.find((t) => t.id === taskId);
      expect(done?.status).toBe('done');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: honest 404s (audit bug 10)', () => {
  it('answers 404 for a thread that does not exist', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 44617 });
    await server.start();
    try {
      const { status } = await get(server, '/api/threads/detail?agent=leo&thread=nope');
      expect(status).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('answers 404 for /api/admin/skills on an unknown agent instead of inventing a lockPath', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 44618,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { status, body } = await get(server, '/api/admin/skills?agent=ghost');
      expect(status).toBe(404);
      expect(body).not.toContain('lockPath');
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Lot « P1 produit » — budgets éditables, journal d'audit lisible, historique
// du prompt système, note mémoire manuelle, « en ce moment », rotation du
// jeton, acquittement d'alertes.
//
// Same rules as everything above: real agents created by the real CLI, a real
// `company.sqlite`, real journals, a real server on a real port, and
// `buildAdminActions` — the exact object `aziz dashboard` injects. No mocks.
// ---------------------------------------------------------------------------

/** Open the real company ledger for a temp home, the way `aziz budget` does. */
