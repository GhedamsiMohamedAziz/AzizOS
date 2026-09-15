/**
 * Lot « Tâches ++ » on the CLI side: `aziz task due|block|unblock`, the
 * supervisor's overdue sweep, and `aziz report weekly`.
 *
 * Everything real: a real `$AZIZ_HOME` tmpdir, a real `Company` (SQLite plus
 * an HMAC-signed `FileEventJournal`), real agent journals and a real
 * `memory.sqlite` written through `SqliteMemoryBackend`. No mocks — the only
 * thing captured is `console.log`, which is the command's output, not a seam.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteMemoryBackend } from '@aziz/memory';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerCompanyCommands } from './commands/company.js';
import {
  buildWeeklyReport,
  registerReportCommand,
  renderWeeklyMarkdown,
} from './commands/report.js';
import { OVERDUE_SWEEP_LIMIT, sweepOverdueTasks } from './commands/watch.js';
import { COMPANY_JOURNAL_FILE, humanActor, openCompany } from './company-store.js';
import { agentPaths } from './home.js';
import type { Company } from '@aziz/company';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-tasks-plus-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerCompanyCommands(program);
  registerReportCommand(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await buildTestProgram().parseAsync(args, { from: 'user' });
}

async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    return logSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

/** goal -> project, created through the real engine. */
async function seedProject(): Promise<string> {
  const company = await openCompany(azizHome);
  try {
    const goal = await company.createGoal(humanActor(), { title: 'Objectif', why: 'parce que' });
    const project = await company.createProject(humanActor(), {
      goalId: goal.id,
      title: 'Projet',
    });
    return project.id;
  } finally {
    company.close();
  }
}

async function withCompany<T>(body: (company: Company) => Promise<T> | T): Promise<T> {
  const company = await openCompany(azizHome);
  try {
    return await body(company);
  } finally {
    company.close();
  }
}

/** The company journal's raw NDJSON lines, as written on disk. */
async function companyEvents(type: string): Promise<Array<Record<string, unknown>>> {
  const { readFile } = await import('node:fs/promises');
  const text = await readFile(join(azizHome, COMPANY_JOURNAL_FILE), 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event['type'] === type);
}

describe('aziz task due', () => {
  it('sets, shows and clears a deadline', async () => {
    const projectId = await seedProject();
    const created = await captureLogs(async () => {
      await run(['task', 'add', 'Avec echeance', '--project', projectId, '--due', '2026-03-20']);
    });
    expect(created).toContain('echeance : 2026-03-20T00:00:00.000Z');
    const taskId = /Tache creee : (task_[0-9a-f]{12})/.exec(created)?.[1] ?? '';
    expect(taskId).not.toBe('');

    const moved = await captureLogs(async () => {
      await run(['task', 'due', taskId, '2026-04-01']);
    });
    expect(moved).toContain('2026-04-01T00:00:00.000Z');
    expect(await withCompany((c) => c.getTask(taskId)?.due_at)).toBe('2026-04-01T00:00:00.000Z');

    const cleared = await captureLogs(async () => {
      await run(['task', 'due', taskId, 'none']);
    });
    expect(cleared).toContain('echeance retiree');
    expect(await withCompany((c) => c.getTask(taskId)?.due_at)).toBeNull();
  });

  it('refuses a date that is not one, without touching the task', async () => {
    const projectId = await seedProject();
    const taskId = await withCompany(
      async (c) => (await c.createTask(humanActor(), { projectId, title: 'T' })).id,
    );
    await expect(run(['task', 'due', taskId, 'jeudi'])).rejects.toThrow(/ISO-8601/);
    expect(await withCompany((c) => c.getTask(taskId)?.due_at)).toBeNull();
  });
});

describe('aziz task block / unblock', () => {
  it('declares an edge, reports what is pending, and removes it', async () => {
    const projectId = await seedProject();
    const [a, b] = await withCompany(async (c) => [
      (await c.createTask(humanActor(), { projectId, title: 'Socle' })).id,
      (await c.createTask(humanActor(), { projectId, title: 'Dessus' })).id,
    ]);

    const blocked = await captureLogs(async () => {
      await run(['task', 'block', b, '--by', a]);
    });
    expect(blocked).toContain('en attente de');
    expect(blocked).toContain(a);
    expect(await withCompany((c) => c.listTaskDependencies(b))).toEqual([a]);

    // `aziz task show` names the dependency and says it is still pending.
    const shown = await captureLogs(async () => {
      await run(['task', 'show', b]);
    });
    expect(shown).toContain('Dependances :');
    expect(shown).toContain('EN ATTENTE');

    const removed = await captureLogs(async () => {
      await run(['task', 'unblock', b, '--by', a]);
    });
    expect(removed).toContain('retiree');
    expect(await withCompany((c) => c.listTaskDependencies(b))).toEqual([]);
  });

  it('refuses a cycle', async () => {
    const projectId = await seedProject();
    const [a, b] = await withCompany(async (c) => [
      (await c.createTask(humanActor(), { projectId, title: 'A' })).id,
      (await c.createTask(humanActor(), { projectId, title: 'B' })).id,
    ]);
    await run(['task', 'block', b, '--by', a]);
    await expect(run(['task', 'block', a, '--by', b])).rejects.toThrow(/cycle/);
  });
});

describe('the supervisor’s overdue sweep', () => {
  it('journals task.overdue exactly once per deadline, over many ticks', async () => {
    const projectId = await seedProject();
    const taskId = await withCompany(
      async (c) =>
        (
          await c.createTask(humanActor(), {
            projectId,
            title: 'En retard',
            assignee: 'leo',
            dueAt: '2026-01-01',
          })
        ).id,
    );

    const now = new Date('2026-03-15T12:00:00.000Z').getTime();
    expect(await sweepOverdueTasks(azizHome, now)).toEqual([taskId]);
    expect(await sweepOverdueTasks(azizHome, now)).toEqual([]);
    expect(await sweepOverdueTasks(azizHome, now + 60_000)).toEqual([]);

    const events = await companyEvents('company.task.overdue');
    expect(events).toHaveLength(1);
    expect(events[0]?.['data']).toMatchObject({
      task: taskId,
      assignee: 'leo',
      due_at: '2026-01-01T00:00:00.000Z',
    });
  });

  it('is bounded: one tick announces at most OVERDUE_SWEEP_LIMIT tasks', async () => {
    const projectId = await seedProject();
    await withCompany(async (c) => {
      for (let i = 0; i < OVERDUE_SWEEP_LIMIT + 3; i += 1) {
        await c.createTask(humanActor(), {
          projectId,
          title: `Tache ${String(i)}`,
          dueAt: '2026-01-01',
        });
      }
    });

    const now = new Date('2026-03-15T12:00:00.000Z').getTime();
    expect(await sweepOverdueTasks(azizHome, now)).toHaveLength(OVERDUE_SWEEP_LIMIT);
    expect(await sweepOverdueTasks(azizHome, now)).toHaveLength(3);
    expect(await sweepOverdueTasks(azizHome, now)).toHaveLength(0);
  });

  it('does nothing at all on a home with no company database', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'aziz-no-company-'));
    try {
      expect(await sweepOverdueTasks(empty, Date.now())).toEqual([]);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe('aziz report weekly', () => {
  /**
   * A week of REAL data: a task finished, a task created, a task announced
   * late, a merged PR in an agent's own journal, a spend row in the ledger,
   * and a lesson in that agent's memory.
   */
  async function seedWeek(now: Date): Promise<{ projectId: string; lateId: string }> {
    const projectId = await seedProject();
    const lateId = await withCompany(async (company) => {
      const done = await company.createTask(humanActor(), {
        projectId,
        title: 'Terminee',
        assignee: 'leo',
      });
      for (const status of ['ready', 'in_progress', 'review', 'done'] as const) {
        await company.updateTaskStatus(humanActor(), done.id, status);
      }
      const late = await company.createTask(humanActor(), {
        projectId,
        title: 'En retard',
        assignee: 'leo',
        dueAt: '2026-01-01',
      });
      await company.markTaskOverdue(humanActor(), late.id);
      await company.recordSpend(humanActor(), 'leo', 1.25, done.id, now.toISOString());
      return late.id;
    });

    const paths = agentPaths(azizHome, 'leo');
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(
      paths.journal,
      `${JSON.stringify({
        ts: now.toISOString(),
        agent: 'leo',
        type: 'task.completed_by_merge',
        data: { taskId: 'task_merged', url: 'https://github.com/org/repo/pull/42' },
      })}\n`,
      'utf8',
    );

    const memory = new SqliteMemoryBackend(join(paths.stateDir, 'memory.sqlite'));
    try {
      await memory.note('lessons', 'ci-flake', 'Relancer la CI avant de rouvrir une issue.');
    } finally {
      memory.close();
    }

    return { projectId, lateId };
  }

  it('aggregates the week from the real journals, the real ledger and the real memory', async () => {
    const now = new Date();
    const { lateId } = await seedWeek(now);
    // The report's `until` is its OWN instant: seeding takes milliseconds, and
    // an event written a millisecond after `now` is outside a window that ends
    // at `now`. Reporting from a moment after the seed is what a real run does.
    const report = await buildWeeklyReport(azizHome, new Date(Date.now() + 1000));
    const leo = report.agents.find((row) => row.agent === 'leo');
    expect(leo).toBeDefined();
    expect(leo?.tasks_done).toBe(1);
    expect(leo?.tasks_created).toBe(2);
    expect(leo?.tasks_overdue).toBe(1);
    expect(leo?.prs_merged).toBe(1);
    expect(leo?.cost_usd).toBeCloseTo(1.25, 5);

    expect(report.totals.tasks_done).toBe(1);
    expect(report.totals.cost_usd).toBeCloseTo(1.25, 5);
    expect(report.prs_merged).toEqual([
      {
        agent: 'leo',
        task: 'task_merged',
        url: 'https://github.com/org/repo/pull/42',
        at: now.toISOString(),
      },
    ]);
    expect(report.overdue_open.map((t) => t.task)).toEqual([lateId]);
    expect(report.lessons.map((l) => l.key)).toEqual(['ci-flake']);
  });

  it('prints ONLY the JSON with --json, so a workflow step can parse it whole', async () => {
    const now = new Date();
    await seedWeek(now);
    const output = await captureLogs(async () => {
      await run(['report', 'weekly', '--json']);
    });
    const parsed = JSON.parse(output) as { totals: { tasks_done: number } };
    expect(parsed.totals.tasks_done).toBe(1);
  });

  it('renders a readable Markdown report', async () => {
    const now = new Date();
    await seedWeek(now);
    const markdown = renderWeeklyMarkdown(
      await buildWeeklyReport(azizHome, new Date(Date.now() + 1000)),
    );
    expect(markdown).toContain('# Rapport de la semaine');
    expect(markdown).toContain('| agent | terminées | créées | en retard | PR | coût |');
    expect(markdown).toContain('leo');
    expect(markdown).toContain('## Leçons de la semaine');
    expect(markdown).toContain('Relancer la CI');
  });

  it('reports an empty week without inventing anything', async () => {
    await seedProject();
    const report = await buildWeeklyReport(azizHome, new Date());
    expect(report.totals).toEqual({
      tasks_done: 0,
      tasks_created: 0,
      tasks_overdue: 0,
      prs_merged: 0,
      cost_usd: 0,
    });
    expect(renderWeeklyMarkdown(report)).toContain('_Aucune activité sur la période._');
  });
});

describe('the workflow event bus', () => {
  it('turns the two new company events into `task.overdue` / `task.unblocked`', async () => {
    const { normaliseCompanyEvent } = await import('./workflows/event-bus.js');

    expect(
      normaliseCompanyEvent({
        seq: 1,
        ts: '2026-03-15T12:00:00.000Z',
        agent: 'system:watch',
        type: 'company.task.overdue',
        data: { task: 'task_1', assignee: 'leo', due_at: '2026-03-01T00:00:00.000Z' },
        prevHash: '0'.repeat(64),
        hash: '0'.repeat(64),
      }),
    ).toMatchObject({
      type: 'task.overdue',
      // The event is ABOUT the assignee, so that is the agent a `filters:`
      // clause matches on — not the supervisor that noticed the date.
      agent: 'leo',
      data: { task: 'task_1' },
    });

    expect(
      normaliseCompanyEvent({
        seq: 2,
        ts: '2026-03-15T12:00:00.000Z',
        agent: 'aziz',
        type: 'company.task.unblocked',
        data: { task: 'task_2', blocked_by: 'task_1' },
        prevHash: '0'.repeat(64),
        hash: '0'.repeat(64),
      }),
    ).toMatchObject({ type: 'task.unblocked', data: { task: 'task_2', blocked_by: 'task_1' } });

    // Anything else on the company journal is still not a workflow event.
    expect(
      normaliseCompanyEvent({
        seq: 3,
        ts: '2026-03-15T12:00:00.000Z',
        agent: 'aziz',
        type: 'company.task.due',
        data: { task: 'task_2' },
        prevHash: '0'.repeat(64),
        hash: '0'.repeat(64),
      }),
    ).toBeNull();
  });
});
