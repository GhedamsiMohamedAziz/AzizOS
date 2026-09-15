/**
 * DashboardServer: costs, company, setup status, budgets, claude, watch, healthz, token on new sections.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { AgeFileVault, FileEventJournal } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { webAgentPaths } from './agents.js';
import { DashboardServer, readJournalTailWindow } from './dashboard-server.js';

import {
  setupDashboardHome,
  azizHome,
  createAgent,
  get,
  getJson,
  openAgentJournal,
  pathExistsOnDisk,
  rawRequest,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: /api/costs', () => {
  it('reports unavailable when no company.sqlite exists', async () => {
    const server = new DashboardServer({ azizHome, port: 46120 });
    await server.start();
    try {
      const costs = await getJson<{ available: boolean }>(server, '/api/costs');
      expect(costs.available).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('aggregates real ledger rows by agent/day', async () => {
    const dbPath = join(azizHome, 'company.sqlite');
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    const company = new Company({ dbPath, journal });
    try {
      const human = { name: 'aziz', kind: 'human' as const };
      await company.recordSpend(human, 'leo', 1.5);
      await company.recordSpend(human, 'leo', 2.25);
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 46130 });
    await server.start();
    try {
      const costs = await getJson<{
        available: boolean;
        totals: Array<{ agent: string; day: string; usd: number }>;
        grandTotalUsd: number;
      }>(server, '/api/costs');
      expect(costs.available).toBe(true);
      expect(costs.totals).toHaveLength(1);
      expect(costs.totals[0]!.agent).toBe('leo');
      expect(costs.grandTotalUsd).toBeCloseTo(3.75, 6);
    } finally {
      await server.stop();
    }
  });

  it('opens company.sqlite read-only: querying it creates no -wal/-shm file on a closed database', async () => {
    const dbPath = join(azizHome, 'company.sqlite');
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    const company = new Company({ dbPath, journal });
    try {
      const human = { name: 'aziz', kind: 'human' as const };
      await company.recordSpend(human, 'leo', 1.5);
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 46135 });
    await server.start();
    try {
      await getJson(server, '/api/costs');
      await getJson(server, '/api/costs');

      expect(await pathExistsOnDisk(`${dbPath}-wal`)).toBe(false);
      expect(await pathExistsOnDisk(`${dbPath}-shm`)).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/company', () => {
  const human = { name: 'aziz', kind: 'human' as const };

  it('reports unavailable when no company.sqlite exists', async () => {
    const server = new DashboardServer({ azizHome, port: 46150 });
    await server.start();
    try {
      const company = await getJson<{ available: boolean }>(server, '/api/company');
      expect(company.available).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('sees rows still living in the WAL of a company held OPEN by a live writer', async () => {
    // The incident this guards: three live hosts held company.sqlite open,
    // every goal/task the CLI wrote sat un-checkpointed in -wal, and the
    // immutable-mode reader showed an empty company forever. With a -wal
    // present on disk the dashboard must switch to a plain read-only open
    // that reads through the WAL — and must not create any NEW side file.
    const dbPath = join(azizHome, 'company.sqlite');
    const journal = FileEventJournal.create({
      filePath: join(azizHome, 'company-audit.ndjson'),
      hmacKey: randomBytes(32),
    });
    const company = new Company({ dbPath, journal });
    try {
      const goal = await company.createGoal(human, { title: 'But vivant', why: 'wal' });
      const project = await company.createProject(human, { goalId: goal.id, title: 'Projet WAL' });
      await company.createTask(human, {
        projectId: project.id,
        title: 'tâche WAL',
        assignee: 'leo',
      });
      expect(await pathExistsOnDisk(`${dbPath}-wal`)).toBe(true);

      const server = new DashboardServer({ azizHome, port: 46155 });
      await server.start();
      try {
        const result = await getJson<{
          available: boolean;
          goals: unknown[];
          tasks: Array<{ title: string }>;
        }>(server, '/api/company');
        expect(result.available).toBe(true);
        expect(result.goals).toHaveLength(1);
        expect(result.tasks.map((t) => t.title)).toContain('tâche WAL');
      } finally {
        await server.stop();
      }
    } finally {
      company.close();
    }
  });

  it('lists real active goals, projects, and non-finished tasks (including backlog, excluding done), grouped by project', async () => {
    const dbPath = join(azizHome, 'company.sqlite');
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    const company = new Company({ dbPath, journal });
    let goalId: string;
    let projectId: string;
    let backlogTaskId: string;
    try {
      const goal = await company.createGoal(human, { title: 'Lancer AZIZ', why: 'phase 6' });
      goalId = goal.id;
      const project = await company.createProject(human, { goalId: goal.id, title: 'Dashboard' });
      projectId = project.id;
      const backlogTask = await company.createTask(human, {
        projectId: project.id,
        title: 'tâche en backlog',
        assignee: 'leo',
      });
      backlogTaskId = backlogTask.id;
      const readyTask = await company.createTask(human, {
        projectId: project.id,
        title: 'tâche prête',
        assignee: 'leo',
      });
      await company.updateTaskStatus(human, readyTask.id, 'ready');
      const doneTask = await company.createTask(human, {
        projectId: project.id,
        title: 'tâche finie',
        assignee: 'leo',
      });
      await company.updateTaskStatus(human, doneTask.id, 'ready');
      await company.updateTaskStatus(human, doneTask.id, 'in_progress');
      await company.updateTaskStatus(human, doneTask.id, 'review');
      await company.updateTaskStatus(human, doneTask.id, 'done');
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 46160 });
    await server.start();
    try {
      const result = await getJson<{
        available: boolean;
        goals: Array<{ id: string; title: string; why: string; status: string }>;
        projects: Array<{ id: string; title: string; goalId: string; status: string }>;
        tasks: Array<{ id: string; projectId: string; title: string; status: string }>;
      }>(server, '/api/company');
      expect(result.available).toBe(true);
      expect(result.goals).toEqual([
        { id: goalId, title: 'Lancer AZIZ', why: 'phase 6', status: 'active' },
      ]);
      expect(result.projects).toEqual([
        { id: projectId, title: 'Dashboard', goalId, status: 'active' },
      ]);
      // The backlog and ready tasks are both non-finished; only the done task is excluded.
      expect(result.tasks).toHaveLength(2);
      expect(result.tasks.find((t) => t.id === backlogTaskId)).toMatchObject({
        projectId,
        title: 'tâche en backlog',
        status: 'backlog',
      });
      expect(result.tasks.find((t) => t.title === 'tâche prête')).toMatchObject({
        projectId,
        status: 'ready',
      });

      // Same read-only/immutable open as /api/costs: no -wal/-shm left behind.
      expect(await pathExistsOnDisk(`${dbPath}-wal`)).toBe(false);
      expect(await pathExistsOnDisk(`${dbPath}-shm`)).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/setup-status', () => {
  it('reports everything incomplete on a fresh $AZIZ_HOME', async () => {
    const server = new DashboardServer({ azizHome, port: 46170 });
    await server.start();
    try {
      const status = await getJson<{
        agentCreated: boolean;
        slackConnected: boolean;
        githubConnected: boolean;
        firstTaskAssigned: boolean;
        complete: boolean;
      }>(server, '/api/setup-status');
      expect(status).toEqual({
        agentCreated: false,
        slackConnected: false,
        githubConnected: false,
        firstTaskAssigned: false,
        complete: false,
      });
    } finally {
      await server.stop();
    }
  });

  it('flips each field on as the real agent, vault, and company state fill in, never leaking a token', async () => {
    if (!(await createAgent('leo'))) return;

    const server = new DashboardServer({ azizHome, port: 46172 });
    await server.start();
    try {
      let status = await getJson<{
        agentCreated: boolean;
        slackConnected: boolean;
        githubConnected: boolean;
        firstTaskAssigned: boolean;
        complete: boolean;
      }>(server, '/api/setup-status');
      expect(status).toEqual({
        agentCreated: true,
        slackConnected: false,
        githubConnected: false,
        firstTaskAssigned: false,
        complete: false,
      });

      const paths = webAgentPaths(azizHome, 'leo');
      const identity = (await readFile(paths.ageKey, 'utf8')).trim();
      const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
      await vault.set('SLACK_BOT_TOKEN', 'xoxb-000');
      await vault.set('SLACK_APP_TOKEN', 'xapp-000');
      await vault.set('GITHUB_PAT', 'ghp_000');

      const { body } = await get(server, '/api/setup-status');
      expect(body).not.toContain('xoxb-000');
      expect(body).not.toContain('xapp-000');
      expect(body).not.toContain('ghp_000');
      status = JSON.parse(body) as typeof status;
      expect(status.slackConnected).toBe(true);
      expect(status.githubConnected).toBe(true);
      expect(status.firstTaskAssigned).toBe(false);
      expect(status.complete).toBe(false);

      const dbPath = join(azizHome, 'company.sqlite');
      const journal = FileEventJournal.create({
        filePath: join(azizHome, 'company-audit.ndjson'),
        hmacKey: randomBytes(32),
      });
      const company = new Company({ dbPath, journal });
      const human = { name: 'aziz', kind: 'human' as const };
      try {
        const goal = await company.createGoal(human, { title: 'Onboarding', why: 'phase 9' });
        const project = await company.createProject(human, { goalId: goal.id, title: 'Setup' });
        await company.createTask(human, {
          projectId: project.id,
          title: 'premiere tache',
          assignee: 'leo',
        });
      } finally {
        company.close();
      }

      status = await getJson<typeof status>(server, '/api/setup-status');
      expect(status).toEqual({
        agentCreated: true,
        slackConnected: true,
        githubConnected: true,
        firstTaskAssigned: true,
        complete: true,
      });
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/budgets', () => {
  it('reports unavailable when no company.sqlite exists', async (ctx) => {
    if (!(await createAgent('leo')))
      ctx.skip('ssh-keygen indisponible : impossible de créer un agent réel');
    const server = new DashboardServer({ azizHome, port: 46170 });
    await server.start();
    try {
      const budgets = await getJson<{ available: boolean }>(server, '/api/budgets');
      expect(budgets.available).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('aggregates real spend against real agent.yaml caps over the UTC day/month, and flags an agent with no readable agent.yaml as sans plafond', async (ctx) => {
    if (!(await createAgent('leo')))
      ctx.skip('ssh-keygen indisponible : impossible de créer un agent réel');
    // A second agent directory with no agent.yaml at all: unparseable, so "sans plafond".
    await mkdir(join(azizHome, 'agents', 'nox'), { recursive: true });

    const dbPath = join(azizHome, 'company.sqlite');
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    const company = new Company({ dbPath, journal });
    try {
      const human = { name: 'aziz', kind: 'human' as const };
      await company.recordSpend(human, 'leo', 2);
      await company.recordSpend(human, 'leo', 3.5);
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 46180 });
    await server.start();
    try {
      const result = await getJson<{
        available: boolean;
        agents: Array<{
          agent: string;
          hasCap: boolean;
          dayCapUsd: number | null;
          monthCapUsd: number | null;
          daySpentUsd: number;
          monthSpentUsd: number;
        }>;
      }>(server, '/api/budgets');
      expect(result.available).toBe(true);
      const leo = result.agents.find((a) => a.agent === 'leo');
      expect(leo).toBeDefined();
      // The CLI's default agent.yaml template (packages/cli/src/templates.ts): per_day 10, per_month 100.
      expect(leo).toMatchObject({ hasCap: true, dayCapUsd: 10, monthCapUsd: 100 });
      expect(leo!.daySpentUsd).toBeCloseTo(5.5, 6);
      expect(leo!.monthSpentUsd).toBeCloseTo(5.5, 6);

      const nox = result.agents.find((a) => a.agent === 'nox');
      expect(nox).toMatchObject({
        hasCap: false,
        dayCapUsd: null,
        monthCapUsd: null,
        daySpentUsd: 0,
        monthSpentUsd: 0,
      });

      // Same read-only/immutable open as /api/costs: no -wal/-shm left behind.
      expect(await pathExistsOnDisk(`${dbPath}-wal`)).toBe(false);
      expect(await pathExistsOnDisk(`${dbPath}-shm`)).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('reports enforced (budgets table) caps/remaining, distinct from the declared agent.yaml ones', async (ctx) => {
    if (!(await createAgent('leo')))
      ctx.skip('ssh-keygen indisponible : impossible de créer un agent réel');
    // A second agent WITH a declared agent.yaml cap but NO enforced row.
    if (!(await createAgent('nox')))
      ctx.skip('ssh-keygen indisponible : impossible de créer un agent réel');

    const dbPath = join(azizHome, 'company.sqlite');
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    const company = new Company({ dbPath, journal });
    try {
      const human = { name: 'aziz', kind: 'human' as const };
      await company.setBudget(human, 'leo', {
        per_task_usd: 1,
        per_day_usd: 5,
        per_month_usd: 50,
      });
      await company.recordSpend(human, 'leo', 2);
    } finally {
      company.close();
    }

    const server = new DashboardServer({ azizHome, port: 46185 });
    await server.start();
    try {
      const result = await getJson<{
        available: boolean;
        agents: Array<{
          agent: string;
          enforced: {
            hasRow: boolean;
            dayCapUsd: number | null;
            monthCapUsd: number | null;
            dayRemainingUsd: number | null;
            monthRemainingUsd: number | null;
          };
        }>;
      }>(server, '/api/budgets');

      const leoEnforced = result.agents.find((a) => a.agent === 'leo');
      expect(leoEnforced?.enforced).toMatchObject({
        hasRow: true,
        dayCapUsd: 5,
        monthCapUsd: 50,
      });
      expect(leoEnforced!.enforced.dayRemainingUsd).toBeCloseTo(3, 6);
      expect(leoEnforced!.enforced.monthRemainingUsd).toBeCloseTo(48, 6);

      const noxEnforced = result.agents.find((a) => a.agent === 'nox');
      // `taskCapUsd` joined this block with the editable budgets (lot « P1
      // produit » §1); an agent with no row still has NOTHING enforced.
      expect(noxEnforced?.enforced).toEqual({
        hasRow: false,
        taskCapUsd: null,
        dayCapUsd: null,
        monthCapUsd: null,
        dayRemainingUsd: null,
        monthRemainingUsd: null,
      });
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/claude', () => {
  it('reports unavailable when the HUD cache directory does not exist', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 46400,
      claudeHudCacheDir: join(azizHome, 'no-such-dir'),
    });
    await server.start();
    try {
      const result = await getJson<{ available: boolean }>(server, '/api/claude');
      expect(result).toEqual({ available: false });
    } finally {
      await server.stop();
    }
  });

  it('reads the freshest real stdin.<session>.json and counts active sessions', async () => {
    // Real files on a real filesystem, in the exact shape Claude Code feeds
    // its statusline (verified against a live capture on 2026-09-07).
    const cacheDir = join(azizHome, 'hud-cache');
    await mkdir(cacheDir, { recursive: true });
    const snapshot = {
      session_id: 'aaaa',
      session_name: 'Construction AZIZ',
      model: { id: 'claude-fable-5', display_name: 'Fable 5' },
      version: '2.1.251',
      cost: { total_cost_usd: 12.345, total_duration_ms: 5_400_000 },
      context_window: { used_percentage: 31, remaining_percentage: 69 },
      rate_limits: {
        five_hour: { used_percentage: 28.4, resets_at: Math.floor(Date.now() / 1000) + 3600 },
        seven_day: { used_percentage: 61, resets_at: Math.floor(Date.now() / 1000) + 86_400 },
      },
    };
    await writeFile(join(cacheDir, 'stdin.aaaa.json'), JSON.stringify(snapshot));
    // An older, stale second session: still counted only if fresh — give it
    // an mtime far in the past so it is excluded from activeSessions.
    await writeFile(join(cacheDir, 'stdin.bbbb.json'), JSON.stringify({ model: {} }));
    const old = new Date(Date.now() - 60 * 60 * 1000);
    const { utimes } = await import('node:fs/promises');
    await utimes(join(cacheDir, 'stdin.bbbb.json'), old, old);

    const server = new DashboardServer({ azizHome, port: 46410, claudeHudCacheDir: cacheDir });
    await server.start();
    try {
      const result = await getJson<{
        available: boolean;
        model: string;
        version: string;
        sessionName: string;
        contextUsedPct: number;
        sessionMinutes: number;
        sessionCostUsd: number;
        fiveHour: { usedPct: number; resetsAt: string };
        sevenDay: { usedPct: number; resetsAt: string };
        activeSessions: number;
      }>(server, '/api/claude');
      expect(result.available).toBe(true);
      expect(result.model).toBe('Fable 5');
      expect(result.version).toBe('2.1.251');
      expect(result.sessionName).toBe('Construction AZIZ');
      expect(result.contextUsedPct).toBe(31);
      expect(result.sessionMinutes).toBe(90);
      expect(result.sessionCostUsd).toBe(12.35);
      expect(result.fiveHour.usedPct).toBe(28);
      expect(result.sevenDay.usedPct).toBe(61);
      expect(new Date(result.fiveHour.resetsAt).getTime()).toBeGreaterThan(Date.now());
      expect(result.activeSessions).toBe(1);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /api/watch', () => {
  it('drops the leading line fragment when the tail window starts mid-file (start > 0)', async () => {
    const journalPath = join(azizHome, 'watch-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    for (let i = 0; i < 5; i += 1) {
      await journal.append({
        ts: new Date(Date.now() - (5 - i) * 1000).toISOString(),
        agent: 'watch',
        type: 'watch.restarted',
        data: { agent: 'leo', pid: 1000 + i },
      });
    }
    const full = await readFile(journalPath, 'utf8');
    const wholeFile = await readJournalTailWindow(journalPath, full.length + 1);
    expect(wholeFile).toHaveLength(5);

    // A window smaller than the file necessarily starts mid-line: the head
    // fragment must be discarded, and every surviving line must be complete.
    const lastLineLength = full.trimEnd().split('\n').pop()!.length + 1;
    const tail = await readJournalTailWindow(journalPath, lastLineLength + 10);
    expect(tail.length).toBeGreaterThanOrEqual(1);
    expect(tail.length).toBeLessThan(5);
    for (const line of tail) {
      expect(line.type).toBe('watch.restarted');
      expect((line.data as { agent: string }).agent).toBe('leo');
    }
    expect(tail[tail.length - 1]!.seq).toBe(wholeFile[wholeFile.length - 1]!.seq);
  });

  it('reports "never launched" when watch-audit.ndjson does not exist', async () => {
    const server = new DashboardServer({ azizHome, port: 46190 });
    await server.start();
    try {
      const watch = await getJson<{
        launched: boolean;
        supervisor: { alive: boolean; pid: number | null };
        events: unknown[];
        perAgent: unknown[];
      }>(server, '/api/watch');
      // `toMatchObject`, not `toEqual`: the payload also carries the
      // supervisor CONTROL facts (mode, plist path, configured interval),
      // which are machine-dependent (this developer's box really has the
      // launchd service installed; CI does not). What this test is about is
      // the "never launched" verdict, and it stays exact.
      expect(watch).toMatchObject({
        launched: false,
        supervisor: { alive: false, pid: null },
        events: [],
        perAgent: [],
      });
    } finally {
      await server.stop();
    }
  });

  it('reports launched:true from a real live watch.pid alone, before any event is journaled', async () => {
    // A real, live pid: this very test process. No watch-audit.ndjson at all.
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });

    const server = new DashboardServer({ azizHome, port: 46195 });
    await server.start();
    try {
      const watch = await getJson<{
        launched: boolean;
        supervisor: { alive: boolean; pid: number | null };
        events: unknown[];
        perAgent: unknown[];
      }>(server, '/api/watch');
      expect(watch.launched).toBe(true);
      expect(watch.supervisor).toEqual({ alive: true, pid: process.pid });
      expect(watch.events).toEqual([]);
      expect(watch.perAgent).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('reads a real watch-audit.ndjson (real FileEventJournal, real 32-byte HMAC key): last 20 events and a per-agent summary', async () => {
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });

    const journal = FileEventJournal.create({
      filePath: join(azizHome, 'watch-audit.ndjson'),
      hmacKey: randomBytes(32),
    });
    for (let i = 0; i < 25; i += 1) {
      await journal.append({
        ts: new Date(Date.now() - (25 - i) * 1000).toISOString(),
        agent: 'watch',
        type: 'watch.restarted',
        data: { agent: 'leo', pid: 1000 + i },
      });
    }
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'watch',
      type: 'watch.unhealthy',
      data: { agent: 'nox', journalAgeMs: 999_999, heartbeatAgeMs: 999_999 },
    });

    const server = new DashboardServer({ azizHome, port: 46200 });
    await server.start();
    try {
      const result = await getJson<{
        launched: boolean;
        supervisor: { alive: boolean; pid: number | null };
        events: Array<{ seq: number; type: string; agent: string; detail: string }>;
        perAgent: Array<{ agent: string; lastEvent: { type: string } }>;
      }>(server, '/api/watch');
      expect(result.launched).toBe(true);
      expect(result.supervisor).toEqual({ alive: true, pid: process.pid });
      expect(result.events).toHaveLength(20);
      // Newest first.
      expect(result.events[0]!.type).toBe('watch.unhealthy');
      expect(result.events[0]!.agent).toBe('nox');
      expect(result.events[0]!.detail).toContain('journalAgeMs');

      const leoSummary = result.perAgent.find((p) => p.agent === 'leo');
      const noxSummary = result.perAgent.find((p) => p.agent === 'nox');
      expect(leoSummary?.lastEvent.type).toBe('watch.restarted');
      expect(noxSummary?.lastEvent.type).toBe('watch.unhealthy');
    } finally {
      await server.stop();
    }
  });

  it('reports launched:true with no events when watch-audit.ndjson exists but is empty', async () => {
    await writeFile(join(azizHome, 'watch-audit.ndjson'), '');

    const server = new DashboardServer({ azizHome, port: 46205 });
    await server.start();
    try {
      const watch = await getJson<{ launched: boolean; events: unknown[] }>(server, '/api/watch');
      expect(watch.launched).toBe(true);
      expect(watch.events).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('renders complete events and silently ignores a torn (newline-less) last line', async () => {
    const journalPath = join(azizHome, 'watch-audit.ndjson');
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'watch',
      type: 'watch.restarted',
      data: { agent: 'leo', pid: 4242 },
    });
    // Written directly to the test's own file, never to a file a live watcher
    // owns -- no mono-writer violation. A truncated JSON fragment with no
    // trailing newline, exactly what an in-progress append looks like.
    await appendFile(journalPath, '{"seq":2,"ts":"2026-01-0');

    const server = new DashboardServer({ azizHome, port: 46207 });
    await server.start();
    try {
      const watch = await getJson<{
        launched: boolean;
        events: Array<{ seq: number; type: string; agent: string }>;
      }>(server, '/api/watch');
      expect(watch.launched).toBe(true);
      expect(watch.events).toHaveLength(1);
      expect(watch.events[0]).toMatchObject({ seq: 1, type: 'watch.restarted', agent: 'leo' });
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: /healthz', () => {
  it('is reachable with NO token at all (unlike every other route), still Host-checked', async () => {
    const server = new DashboardServer({ azizHome, port: 46220 });
    await server.start();
    try {
      const { status } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      // No `?token=` on the request, and it is still answered (not 401).
      expect(status).not.toBe(401);
    } finally {
      await server.stop();
    }
  });

  it('403s a /healthz request with a bad Host header (anti DNS-rebinding still applies)', async () => {
    const server = new DashboardServer({ azizHome, port: 46221 });
    await server.start();
    try {
      const { status } = await rawRequest(server.port, '/healthz', { host: 'evil.example.com' });
      expect(status).toBe(403);
    } finally {
      await server.stop();
    }
  });

  it('503s "down" when the supervisor is dead, even with no agents at all', async () => {
    const server = new DashboardServer({ azizHome, port: 46222 });
    await server.start();
    try {
      const { status, body } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(status).toBe(503);
      const parsed = JSON.parse(body) as { status: string; supervisor: { alive: boolean } };
      expect(parsed.status).toBe('down');
      expect(parsed.supervisor.alive).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('200s "ok" when the supervisor is alive and there are no agents to supervise yet', async () => {
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });
    const server = new DashboardServer({ azizHome, port: 46223 });
    await server.start();
    try {
      const { status, body } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(status).toBe(200);
      const parsed = JSON.parse(body) as {
        status: string;
        agents: { total: number; alive: number };
      };
      expect(parsed.status).toBe('ok');
      expect(parsed.agents).toEqual({ total: 0, alive: 0, suspended: 0, unhealthy: 0, dead: 0 });
    } finally {
      await server.stop();
    }
  });

  it('200s "ok" with a real agent whose host is alive and journal fresh, and reports the last real alert', async () => {
    if (!(await createAgent('healthzleo'))) return;
    const paths = webAgentPaths(azizHome, 'healthzleo');
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    const journal = await openAgentJournal('healthzleo');
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'healthzleo',
      type: 'host.started',
      data: {},
    });
    await writeFile(join(paths.stateDir, 'heartbeat'), '');
    await writeFile(join(azizHome, 'watch.pid'), `${String(process.pid)}\n`, { mode: 0o600 });

    // A real alert, written exactly like `emitAlert` would (hash-chained,
    // its own HMAC key) so `/healthz` can report it as `lastAlert`.
    const alertsJournal = FileEventJournal.create({
      filePath: join(azizHome, 'alerts.ndjson'),
      hmacKey: randomBytes(32),
    });
    await alertsJournal.append({
      ts: new Date().toISOString(),
      agent: 'alerts',
      type: 'alert.emitted',
      data: {
        severity: 'warn',
        kind: 'watch.unhealthy',
        agent: 'healthzleo',
        title: 't',
        detail: 'd',
        dedupeKey: 'k',
      },
    });

    const server = new DashboardServer({ azizHome, port: 46224 });
    await server.start();
    try {
      const { status, body } = await rawRequest(server.port, '/healthz', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(status).toBe(200);
      const parsed = JSON.parse(body) as {
        status: string;
        agents: { total: number; alive: number; suspended: number; unhealthy: number };
        lastAlert?: { severity: string; kind: string };
      };
      expect(parsed.status).toBe('ok');
      expect(parsed.agents).toEqual({ total: 1, alive: 1, suspended: 0, unhealthy: 0, dead: 0 });
      expect(parsed.lastAlert).toMatchObject({ severity: 'warn', kind: 'watch.unhealthy' });
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: new sections require the token', () => {
  it('401s /api/company, /api/budgets, and /api/watch without a valid token', async () => {
    const server = new DashboardServer({ azizHome, port: 46210 });
    await server.start();
    try {
      for (const path of [
        '/api/company',
        '/api/setup-status',
        '/api/budgets',
        '/api/watch',
        '/api/threads?agent=leo',
        '/api/threads/detail?agent=leo&thread=T1',
        '/api/threads/export?agent=leo&thread=T1',
        '/api/timeline?agent=leo',
        '/api/journal/search?q=x',
      ]) {
        const noToken = await rawRequest(server.port, path, {
          host: `127.0.0.1:${String(server.port)}`,
        });
        expect(noToken.status).toBe(401);
      }
    } finally {
      await server.stop();
    }
  });
});
