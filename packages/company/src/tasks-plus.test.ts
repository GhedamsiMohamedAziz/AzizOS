/**
 * Lot « Tâches ++ » (§1 échéances, §2 dépendances) against a REAL SQLite file
 * and a REAL {@link FileEventJournal}. Same posture as `company.test.ts`: no
 * mocks anywhere, the clock is the only injected seam because it is already a
 * constructor parameter of {@link Company}.
 *
 * The migration test is the one that matters most: it creates a database with
 * the PRE-lot `tasks` table (no `due_at`, no `overdue_at`, no `task_deps`),
 * puts a real row in it, and then opens a real {@link Company} over it.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileEventJournal, type AuditEvent } from '@aziz/core';

import {
  Company,
  CompanyAccessError,
  CompanyValidationError,
  type Actor,
  type Task,
} from './company.js';

const HUMAN: Actor = { name: 'aziz', kind: 'human' };
const LEO: Actor = { name: 'leo', kind: 'agent' };

let dir: string;
let dbPath: string;
let journal: FileEventJournal;
let clock: Date;
const opened: Company[] = [];

function openCompany(): Company {
  const company = new Company({ dbPath, journal, now: () => clock });
  opened.push(company);
  return company;
}

async function events(type: string): Promise<AuditEvent[]> {
  return journal.read({ type });
}

/** goal -> project, plus a helper that adds tasks under it. */
async function seedProject(company: Company): Promise<string> {
  const goal = await company.createGoal(HUMAN, { title: 'Ship v2', why: 'parce que' });
  const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'Company OS' });
  return project.id;
}

async function addTask(
  company: Company,
  projectId: string,
  title: string,
  extra: { dueAt?: string; assignee?: string | null; priority?: number } = {},
): Promise<Task> {
  return company.createTask(HUMAN, {
    projectId,
    title,
    assignee: extra.assignee ?? LEO.name,
    priority: extra.priority ?? 5,
    ...(extra.dueAt !== undefined ? { dueAt: extra.dueAt } : {}),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-tasks-plus-'));
  dbPath = join(dir, 'company.sqlite');
  journal = FileEventJournal.create({
    filePath: join(dir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  clock = new Date('2026-03-15T12:00:00.000Z');
});

afterEach(async () => {
  while (opened.length > 0) {
    try {
      opened.pop()?.close();
    } catch {
      // already closed by the test
    }
  }
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

describe('migration on an existing database', () => {
  it('adds the new columns to a pre-lot `tasks` table without touching its rows', async () => {
    // A database exactly as an older AZIZ wrote it: no `due_at`, no
    // `overdue_at`, no `task_deps` table at all.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, why TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','done','abandoned','cancelled')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals (id),
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active','done','abandoned','cancelled')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects (id),
        title TEXT NOT NULL, description TEXT NOT NULL, assignee TEXT,
        status TEXT NOT NULL CHECK (status IN
          ('backlog','ready','in_progress','review','done','blocked','cancelled')),
        priority INTEGER NOT NULL, created_by TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    `);
    legacy
      .prepare(
        `INSERT INTO goals (id, title, why, status, created_at, updated_at)
         VALUES ('goal_old', 'Ancien', 'pourquoi', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO projects (id, goal_id, title, status, created_at, updated_at)
         VALUES ('proj_old', 'goal_old', 'Projet', 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run();
    legacy
      .prepare(
        `INSERT INTO tasks (id, project_id, title, description, assignee, status, priority,
                            created_by, created_at, updated_at)
         VALUES ('task_old', 'proj_old', 'Ancienne tache', 'desc', 'leo', 'ready', 7,
                 'aziz', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
      )
      .run();
    legacy.close();

    const company = openCompany();
    const task = company.getTask('task_old');
    expect(task?.title).toBe('Ancienne tache');
    expect(task?.priority).toBe(7);
    // The new columns exist and default to "nothing declared".
    expect(task?.due_at).toBeNull();
    expect(task?.overdue_at).toBeNull();
    // …and the new table is there too, so a dependency can be declared on a
    // task that predates the whole feature.
    const other = await addTask(company, 'proj_old', 'Nouvelle');
    await company.blockTask(HUMAN, other.id, 'task_old');
    expect(company.listTaskDependencies(other.id)).toEqual(['task_old']);

    // Idempotent: opening the same file again must not fail on a duplicate
    // column, which is exactly what a non-guarded ALTER would do.
    const again = openCompany();
    expect(again.getTask('task_old')?.due_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

describe('deadlines', () => {
  it('normalises a deadline to ISO-8601 UTC and journals the change', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const task = await addTask(company, projectId, 'Avec echeance', { dueAt: '2026-03-20' });
    expect(task.due_at).toBe('2026-03-20T00:00:00.000Z');

    const moved = await company.setTaskDueAt(HUMAN, task.id, '2026-03-25T17:00:00+02:00');
    expect(moved.due_at).toBe('2026-03-25T15:00:00.000Z');
    expect(company.getTask(task.id)?.due_at).toBe('2026-03-25T15:00:00.000Z');

    const journaled = await events('company.task.due');
    expect(journaled).toHaveLength(1);
    expect(journaled[0]?.data).toMatchObject({
      task: task.id,
      from: '2026-03-20T00:00:00.000Z',
      to: '2026-03-25T15:00:00.000Z',
    });
  });

  it('clears a deadline with null, and refuses a date that is not one', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const task = await addTask(company, projectId, 'Tache', { dueAt: '2026-03-20' });

    expect((await company.setTaskDueAt(HUMAN, task.id, null)).due_at).toBeNull();
    await expect(company.setTaskDueAt(HUMAN, task.id, 'jeudi prochain')).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });

  it('refuses an agent setting a deadline, and journals the refusal', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const task = await addTask(company, projectId, 'Tache');

    await expect(company.setTaskDueAt(LEO, task.id, '2026-03-20')).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    const denied = await events('company.access.denied');
    expect(denied.at(-1)?.data).toMatchObject({ action: 'task.due', actor: 'leo' });
  });

  it('announces a missed deadline exactly ONCE, and again after the date moves', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const task = await addTask(company, projectId, 'En retard', { dueAt: '2026-03-14' });

    expect(company.listOverdueTasks().map((t) => t.id)).toEqual([task.id]);
    expect(await company.markTaskOverdue(HUMAN, task.id)).toBe(true);
    // Second sweep: nothing left to announce, and no second event.
    expect(company.listOverdueTasks()).toEqual([]);
    expect(await company.markTaskOverdue(HUMAN, task.id)).toBe(false);
    expect(await events('company.task.overdue')).toHaveLength(1);

    // A deadline that MOVES is a new deadline: it earns its own event when it
    // is missed in turn.
    await company.setTaskDueAt(HUMAN, task.id, '2026-03-15T00:00:00.000Z');
    expect(company.listOverdueTasks().map((t) => t.id)).toEqual([task.id]);
    expect(await company.markTaskOverdue(HUMAN, task.id)).toBe(true);
    expect(await events('company.task.overdue')).toHaveLength(2);
  });

  it('never announces a finished or cancelled task, nor one without a deadline', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const undated = await addTask(company, projectId, 'Sans date');
    const cancelled = await addTask(company, projectId, 'Annulee', { dueAt: '2026-03-01' });
    await company.cancelTask(HUMAN, cancelled.id, 'plus la peine');

    expect(company.listOverdueTasks()).toEqual([]);
    await expect(company.markTaskOverdue(HUMAN, undated.id)).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });
});

// ---------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------

describe('dependencies', () => {
  it('declares an edge, reports what is still blocking, and is idempotent', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const first = await addTask(company, projectId, 'Socle');
    const second = await addTask(company, projectId, 'Dessus');

    await company.blockTask(HUMAN, second.id, first.id);
    await company.blockTask(HUMAN, second.id, first.id);

    expect(company.listTaskDependencies(second.id)).toEqual([first.id]);
    expect(company.listTaskDependents(first.id)).toEqual([second.id]);
    expect(company.blockingTasks(second.id).map((t) => t.id)).toEqual([first.id]);
    // One edge, one event: the second declaration changed nothing.
    expect(await events('company.task.blocked_by')).toHaveLength(1);
  });

  it('refuses a self-edge and any edge that would close a cycle', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const a = await addTask(company, projectId, 'A');
    const b = await addTask(company, projectId, 'B');
    const c = await addTask(company, projectId, 'C');

    await expect(company.blockTask(HUMAN, a.id, a.id)).rejects.toBeInstanceOf(
      CompanyValidationError,
    );

    await company.blockTask(HUMAN, b.id, a.id);
    await company.blockTask(HUMAN, c.id, b.id);
    // c -> b -> a; declaring a -> c would close the loop.
    await expect(company.blockTask(HUMAN, a.id, c.id)).rejects.toThrow(/cycle/);
    expect(company.listTaskDependencies(a.id)).toEqual([]);
  });

  it('emits task.unblocked and an automatic note when the LAST dependency is done', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const first = await addTask(company, projectId, 'Socle');
    const second = await addTask(company, projectId, 'Toit');
    const blocked = await addTask(company, projectId, 'Emmenagement');
    await company.blockTask(HUMAN, blocked.id, first.id);
    await company.blockTask(HUMAN, blocked.id, second.id);

    const walkToDone = async (id: string): Promise<void> => {
      for (const status of ['ready', 'in_progress', 'review', 'done'] as const) {
        await company.updateTaskStatus(HUMAN, id, status);
      }
    };

    await walkToDone(first.id);
    // One of two done: still blocked, still silent.
    expect(company.blockingTasks(blocked.id).map((t) => t.id)).toEqual([second.id]);
    expect(await events('company.task.unblocked')).toHaveLength(0);

    await walkToDone(second.id);
    expect(company.blockingTasks(blocked.id)).toEqual([]);
    const unblocked = await events('company.task.unblocked');
    expect(unblocked).toHaveLength(1);
    expect(unblocked[0]?.data).toMatchObject({ task: blocked.id, blocked_by: second.id });

    const notes = company.listTaskNotes(blocked.id);
    expect(notes.at(-1)?.note).toContain('débloquée');
    expect(notes.at(-1)?.note).toContain('Toit');
  });

  it('releases a dependent when its last blocker is CANCELLED, not only when it is done', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const blocker = await addTask(company, projectId, 'Abandonnee');
    const blocked = await addTask(company, projectId, 'La suite');
    await company.blockTask(HUMAN, blocked.id, blocker.id);

    await company.cancelTask(HUMAN, blocker.id, 'hors sujet');
    expect(company.blockingTasks(blocked.id)).toEqual([]);
    expect(await events('company.task.unblocked')).toHaveLength(1);
  });

  it('releases a dependent when its blocker is cancelled BY CASCADE (project cancelled)', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'Ship v2', why: 'parce que' });
    const doomed = await company.createProject(HUMAN, { goalId: goal.id, title: 'Abandonne' });
    const other = await company.createProject(HUMAN, { goalId: goal.id, title: 'Continue' });
    const blocker = await addTask(company, doomed.id, 'Socle');
    // The dependent lives in ANOTHER project: cancelling `doomed` must not
    // leave it silently stuck for ever.
    const blocked = await addTask(company, other.id, 'La suite');
    await company.blockTask(HUMAN, blocked.id, blocker.id);

    await company.cancelProject(HUMAN, doomed.id, 'hors sujet');

    expect(company.blockingTasks(blocked.id)).toEqual([]);
    const unblocked = await events('company.task.unblocked');
    expect(unblocked).toHaveLength(1);
    expect(unblocked[0]?.data).toMatchObject({ task: blocked.id, blocked_by: blocker.id });
    expect(company.getTask(blocked.id)?.status).toBe('backlog');
  });

  it('removes an edge on unblock, silently — no unblocked event for a planning change', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const blocker = await addTask(company, projectId, 'Socle');
    const blocked = await addTask(company, projectId, 'Dessus');
    await company.blockTask(HUMAN, blocked.id, blocker.id);

    expect(await company.unblockTask(HUMAN, blocked.id, blocker.id)).toBe(true);
    expect(await company.unblockTask(HUMAN, blocked.id, blocker.id)).toBe(false);
    expect(company.blockingTasks(blocked.id)).toEqual([]);
    expect(await events('company.task.unblocked')).toHaveLength(0);
    expect(await events('company.task.unblocked_by')).toHaveLength(1);
  });

  it('refuses an agent declaring a dependency', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const a = await addTask(company, projectId, 'A');
    const b = await addTask(company, projectId, 'B');

    await expect(company.blockTask(LEO, b.id, a.id)).rejects.toBeInstanceOf(CompanyAccessError);
    await expect(company.unblockTask(LEO, b.id, a.id)).rejects.toBeInstanceOf(CompanyAccessError);
  });

  it('lists every edge at once for the timeline', async () => {
    const company = openCompany();
    const projectId = await seedProject(company);
    const a = await addTask(company, projectId, 'A');
    const b = await addTask(company, projectId, 'B');
    await company.blockTask(HUMAN, b.id, a.id);

    expect(company.listAllTaskDependencies()).toEqual([
      { task_id: b.id, blocked_by: a.id, created_at: clock.toISOString() },
    ]);
  });
});
