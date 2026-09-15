/**
 * Real tests: a real SQLite file in a temp dir and a real
 * {@link FileEventJournal} (real HMAC, real fsync). No mocks anywhere — the
 * only injected seam is the clock, a constructor parameter of {@link Company}
 * itself, used to place spend rows in different UTC days/months.
 */

import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileEventJournal, type AuditEvent } from '@aziz/core';

import {
  AGENT_MAX_TASK_PRIORITY,
  Company,
  CompanyAccessError,
  CompanyConflictError,
  CompanyValidationError,
  type Actor,
  type CompanyOptions,
} from './company.js';

const HUMAN: Actor = { name: 'aziz', kind: 'human' };
const LEO: Actor = { name: 'leo', kind: 'agent' };
const MIA: Actor = { name: 'mia', kind: 'agent' };

let dir: string;
let dbPath: string;
let journal: FileEventJournal;
let clock: Date;
const opened: Company[] = [];

function openCompany(overrides: Partial<CompanyOptions> = {}): Company {
  const company = new Company({
    dbPath,
    journal,
    now: () => clock,
    ...overrides,
  });
  opened.push(company);
  return company;
}

async function events(type?: string): Promise<AuditEvent[]> {
  return type === undefined ? journal.read() : journal.read({ type });
}

/** goal -> project -> task, the shape every task test needs. */
async function seed(company: Company, assignee: string | null = LEO.name) {
  const goal = await company.createGoal(HUMAN, {
    title: 'Ship v2',
    why: 'The agent must give itself work',
  });
  const project = await company.createProject(HUMAN, {
    goalId: goal.id,
    title: 'Company OS',
  });
  const task = await company.createTask(HUMAN, {
    projectId: project.id,
    title: 'Write the engine',
    description: 'SQLite + journal',
    assignee,
    priority: 5,
  });
  return { goal, project, task };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-company-'));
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
// Hierarchy and ancestry
// ---------------------------------------------------------------------------

describe('goals, projects, tasks', () => {
  it('creates a goal and journals it without leaking the why into the event', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'Ship v2', why: 'because autonomy' });

    expect(goal.id).toMatch(/^goal_[0-9a-f]{12}$/);
    expect(goal.status).toBe('active');
    expect(company.getGoal(goal.id)).toEqual(goal);
    expect(company.listGoals()).toEqual([goal]);

    const created = await events('company.goal.created');
    expect(created).toHaveLength(1);
    expect(created[0]?.data).toEqual({ goal: goal.id, title: 'Ship v2' });
  });

  it('rejects an empty goal title', async () => {
    const company = openCompany();
    await expect(company.createGoal(HUMAN, { title: '  ', why: 'x' })).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });

  it('refuses a project under an unknown goal', async () => {
    const company = openCompany();
    await expect(
      company.createProject(HUMAN, { goalId: 'goal_deadbeef0000', title: 'Nope' }),
    ).rejects.toThrow(/unknown goal/);
  });

  it('refuses a task without an existing project', async () => {
    const company = openCompany();
    await expect(
      company.createTask(HUMAN, { projectId: 'proj_deadbeef0000', title: 'Orphan' }),
    ).rejects.toThrow(/unknown project/);
    expect(await events('company.task.created')).toHaveLength(0);
  });

  it('exposes the full ancestry of a task (goal.why + project.title)', async () => {
    const company = openCompany();
    const { goal, project, task } = await seed(company);

    const ancestry = company.taskAncestry(task.id);
    expect(ancestry.goal).toEqual({ title: goal.title, why: goal.why });
    expect(ancestry.project).toEqual({ title: project.title });
    expect(ancestry.task).toEqual(task);
  });

  it('throws on the ancestry of an unknown task', async () => {
    const company = openCompany();
    await seed(company);
    expect(() => company.taskAncestry('task_000000000000')).toThrow(CompanyValidationError);
  });

  it('defaults a new task to backlog, priority 0, empty description', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    const task = await company.createTask(HUMAN, { projectId: project.id, title: 'T' });

    expect(task.status).toBe('backlog');
    expect(task.priority).toBe(0);
    expect(task.description).toBe('');
    expect(task.assignee).toBeNull();
    expect(task.created_by).toBe(HUMAN.name);
  });

  it('rejects a non-integer priority', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    await expect(
      company.createTask(HUMAN, { projectId: project.id, title: 'T', priority: 1.5 }),
    ).rejects.toThrow(/integer/);
  });

  it('lists tasks filtered by assignee and status, highest priority first', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    const low = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'low',
      assignee: LEO.name,
      priority: 1,
    });
    const high = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'high',
      assignee: LEO.name,
      priority: 9,
    });
    await company.createTask(HUMAN, { projectId: project.id, title: 'other', assignee: MIA.name });

    expect(company.listTasks({ assignee: LEO.name }).map((t) => t.id)).toEqual([high.id, low.id]);
    expect(company.listTasks({ status: 'backlog' })).toHaveLength(3);
    expect(company.listTasks({ projectId: project.id })).toHaveLength(3);
  });

  it('reassigns a task and journals both sides of the move', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    const moved = await company.assignTask(HUMAN, task.id, MIA.name);

    expect(moved.assignee).toBe(MIA.name);
    expect(company.getTask(task.id)?.assignee).toBe(MIA.name);
    const assigned = await events('company.task.assigned');
    expect(assigned[0]?.data).toEqual({ task: task.id, from: LEO.name, to: MIA.name });
  });

  it('changes a task priority and journals both sides of the change', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    const updated = await company.setTaskPriority(HUMAN, task.id, 42);

    expect(updated.priority).toBe(42);
    expect(company.getTask(task.id)?.priority).toBe(42);
    const priorityEvents = await events('company.task.priority');
    expect(priorityEvents[0]?.data).toEqual({ task: task.id, from: task.priority, to: 42 });
  });

  it('rejects a non-integer priority update', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await expect(company.setTaskPriority(HUMAN, task.id, 1.5)).rejects.toThrow(/integer/);
  });

  it('refuses an unknown task on a priority update', async () => {
    const company = openCompany();
    await expect(company.setTaskPriority(HUMAN, 'task_deadbeef0000', 1)).rejects.toThrow(
      /unknown task/,
    );
  });

  it('refuses an agent changing a task priority, and journals the denial', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await expect(company.setTaskPriority(LEO, task.id, 10)).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    expect(await events('company.access.denied')).toHaveLength(1);
  });

  it('closes a goal through its status transition', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const done = await company.setGoalStatus(HUMAN, goal.id, 'done');

    expect(done.status).toBe('done');
    expect(company.listGoals({ status: 'done' })).toHaveLength(1);
    expect(company.listGoals({ status: 'active' })).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Edit, cancel ("delete"), reopen -- no physical deletion anywhere: the
// journal stays append-only and "delete" IS the terminal `cancelled` status.
// ---------------------------------------------------------------------------

describe('edit, cancel and reopen', () => {
  it('edits a goal title/why, leaving an omitted field untouched', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const renamed = await company.updateGoal(HUMAN, goal.id, { title: 'G2' });
    expect(renamed.title).toBe('G2');
    expect(renamed.why).toBe('W');
    const reworded = await company.updateGoal(HUMAN, goal.id, { why: 'W2' });
    expect(reworded.title).toBe('G2');
    expect(reworded.why).toBe('W2');
    const updated = await events('company.goal.updated');
    expect(updated).toHaveLength(2);
  });

  it('refuses an agent editing a goal', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await expect(company.updateGoal(LEO, goal.id, { title: 'mine' })).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
  });

  it('edits a project title', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const renamed = await company.updateProject(HUMAN, project.id, { title: 'P2' });
    expect(renamed.title).toBe('P2');
  });

  it('edits a task title/description, leaving an omitted field untouched', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    const renamed = await company.updateTask(HUMAN, task.id, { title: 'T2' });
    expect(renamed.title).toBe('T2');
    expect(renamed.description).toBe(task.description);
    const redescribed = await company.updateTask(HUMAN, task.id, { description: 'new desc' });
    expect(redescribed.title).toBe('T2');
    expect(redescribed.description).toBe('new desc');
  });

  it('cancels a goal (terminal status, not a physical delete) and journals the reason', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const cancelled = await company.cancelGoal(HUMAN, goal.id, 'plus besoin');

    expect(cancelled.status).toBe('cancelled');
    expect(company.getGoal(goal.id)?.status).toBe('cancelled');
    expect(company.listGoals({ status: 'active' })).toHaveLength(0);
    const events_ = await events('company.goal.cancelled');
    expect(events_[0]?.data).toEqual({ goal: goal.id, from: 'active', reason: 'plus besoin' });
  });

  it('incident 2026-09-14 -- cancels a goal in a company.sqlite whose CHECK predates "cancelled"', async () => {
    // A file written by an older AZIZ: three-value CHECK on goals and
    // projects, one active goal, one active project, one task under it.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE goals (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, why TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'done', 'abandoned')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals (id), title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'done', 'abandoned')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO goals VALUES ('goal_old', 'G', 'W', 'active', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');
      INSERT INTO projects VALUES ('proj_old', 'goal_old', 'P', 'active', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z');
    `);
    legacy.close();

    const company = openCompany();
    const ddl = (table: string): string => {
      const db = new DatabaseSync(dbPath);
      try {
        return (
          db
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(table) as { sql: string }
        ).sql;
      } finally {
        db.close();
      }
    };
    expect(ddl('goals')).toContain("'cancelled'");
    expect(ddl('projects')).toContain("'cancelled'");

    // Rows and ids survived the rebuild, and the cascade now goes through.
    expect(company.getGoal('goal_old')?.status).toBe('active');
    const cancelled = await company.cancelGoal(HUMAN, 'goal_old', 'plus besoin');
    expect(cancelled.status).toBe('cancelled');
    expect(company.getProject('proj_old')?.status).toBe('cancelled');

    // Reopening is idempotent: a second open finds nothing left to rebuild.
    expect(openCompany().getGoal('goal_old')?.status).toBe('cancelled');
  });

  it('refuses an agent cancelling a goal', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await expect(company.cancelGoal(LEO, goal.id)).rejects.toBeInstanceOf(CompanyAccessError);
  });

  it('refuses cancelling an already-terminal goal', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await company.setGoalStatus(HUMAN, goal.id, 'done');
    await expect(company.cancelGoal(HUMAN, goal.id)).rejects.toBeInstanceOf(CompanyValidationError);
  });

  it('reopens a cancelled goal back to active, humans only', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await company.cancelGoal(HUMAN, goal.id);

    await expect(company.reopenGoal(LEO, goal.id)).rejects.toBeInstanceOf(CompanyAccessError);

    const reopened = await company.reopenGoal(HUMAN, goal.id);
    expect(reopened.status).toBe('active');
    expect(await events('company.goal.reopened')).toHaveLength(1);
  });

  it('refuses reopening a goal that is not cancelled', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await expect(company.reopenGoal(HUMAN, goal.id)).rejects.toBeInstanceOf(CompanyValidationError);
  });

  it('cancelling a goal cascades to its open projects and open tasks, each with its own event and a note on the task', async () => {
    const company = openCompany();
    const goal = await company.createGoal(HUMAN, { title: 'Ship v2', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    const openTask = await company.createTask(HUMAN, { projectId: project.id, title: 'open' });
    const doneTask = await company.createTask(HUMAN, { projectId: project.id, title: 'done' });
    for (const next of ['ready', 'in_progress', 'review', 'done'] as const) {
      await company.updateTaskStatus(HUMAN, doneTask.id, next);
    }

    const cancelled = await company.cancelGoal(HUMAN, goal.id, 'scope cut');

    expect(cancelled.status).toBe('cancelled');
    expect(company.getProject(project.id)?.status).toBe('cancelled');
    expect(company.getTask(openTask.id)?.status).toBe('cancelled');
    // A task already `done` (terminal) is left alone by the cascade.
    expect(company.getTask(doneTask.id)?.status).toBe('done');

    const projectCancelled = await events('company.project.cancelled');
    expect(projectCancelled).toHaveLength(1);
    expect(projectCancelled[0]?.data).toMatchObject({ project: project.id, cascaded: true });
    expect(projectCancelled[0]?.data['reason']).toContain('Ship v2');

    const taskCancelled = await events('company.task.cancelled');
    expect(taskCancelled).toHaveLength(1);
    expect(taskCancelled[0]?.data).toMatchObject({ task: openTask.id, cascaded: true });

    const notes = company.listTaskNotes(openTask.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note).toContain('Ship v2');
  });

  it('cancels a project directly and cascades to its open tasks', async () => {
    const company = openCompany();
    const { project, task } = await seed(company);
    const cancelled = await company.cancelProject(HUMAN, project.id, 'not needed');

    expect(cancelled.status).toBe('cancelled');
    expect(company.getTask(task.id)?.status).toBe('cancelled');
    const notes = company.listTaskNotes(task.id);
    expect(notes[0]?.note).toContain(project.title);
  });

  it('refuses an agent cancelling a project', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    await expect(company.cancelProject(LEO, project.id)).rejects.toBeInstanceOf(CompanyAccessError);
  });

  it('reopens a cancelled project back to active', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    await company.cancelProject(HUMAN, project.id);
    const reopened = await company.reopenProject(HUMAN, project.id);
    expect(reopened.status).toBe('active');
  });

  it('cancels a task from any non-terminal status, humans only', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await company.updateTaskStatus(HUMAN, task.id, 'ready');
    await company.updateTaskStatus(HUMAN, task.id, 'in_progress');

    await expect(company.cancelTask(LEO, task.id)).rejects.toBeInstanceOf(CompanyAccessError);

    const cancelled = await company.cancelTask(HUMAN, task.id, 'obsolete');
    expect(cancelled.status).toBe('cancelled');
    expect(company.listTaskNotes(task.id)[0]?.note).toBe('obsolete');
  });

  it('refuses cancelling an already-terminal task', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    for (const next of ['ready', 'in_progress', 'review', 'done'] as const) {
      await company.updateTaskStatus(HUMAN, task.id, next);
    }
    await expect(company.cancelTask(HUMAN, task.id)).rejects.toBeInstanceOf(CompanyValidationError);
  });

  it('reopens a cancelled task back to backlog', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await company.cancelTask(HUMAN, task.id);

    await expect(company.reopenTask(LEO, task.id)).rejects.toBeInstanceOf(CompanyAccessError);

    const reopened = await company.reopenTask(HUMAN, task.id);
    expect(reopened.status).toBe('backlog');
    expect(await events('company.task.reopened')).toHaveLength(1);
  });

  it('refuses reopening a task that is not cancelled', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await expect(company.reopenTask(HUMAN, task.id)).rejects.toBeInstanceOf(CompanyValidationError);
  });

  it('a cancelled task disappears from the open listTasks filter but stays queryable directly', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await company.cancelTask(HUMAN, task.id);
    expect(company.listTasks({ status: 'cancelled' })).toHaveLength(1);
    expect(company.getTask(task.id)?.status).toBe('cancelled');
  });
});

// ---------------------------------------------------------------------------
// Task status machine
// ---------------------------------------------------------------------------

describe('task status transitions', () => {
  it('walks the full happy path backlog -> ready -> in_progress -> review -> done', async () => {
    const company = openCompany();
    const { task } = await seed(company);

    for (const next of ['ready', 'in_progress', 'review', 'done'] as const) {
      const updated = await company.updateTaskStatus(HUMAN, task.id, next);
      expect(updated.status).toBe(next);
    }
    expect(company.getTask(task.id)?.status).toBe('done');
    expect(await events('company.task.status')).toHaveLength(4);
  });

  it('refuses to skip a step', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await expect(company.updateTaskStatus(HUMAN, task.id, 'in_progress')).rejects.toThrow(
      /invalid task transition backlog -> in_progress/,
    );
    expect(company.getTask(task.id)?.status).toBe('backlog');
  });

  it('refuses to move a done task anywhere', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    for (const next of ['ready', 'in_progress', 'review', 'done'] as const) {
      await company.updateTaskStatus(HUMAN, task.id, next);
    }
    await expect(company.updateTaskStatus(HUMAN, task.id, 'ready')).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });

  it('blocks from every active state and returns to ready', async () => {
    const company = openCompany();
    const { project } = await seed(company);

    for (const path of [
      [] as const,
      ['ready'] as const,
      ['ready', 'in_progress'] as const,
      ['ready', 'in_progress', 'review'] as const,
    ]) {
      const task = await company.createTask(HUMAN, { projectId: project.id, title: 'w' });
      for (const step of path) {
        await company.updateTaskStatus(HUMAN, task.id, step);
      }
      const blocked = await company.updateTaskStatus(HUMAN, task.id, 'blocked', 'waiting on CI');
      expect(blocked.status).toBe('blocked');
      const back = await company.updateTaskStatus(HUMAN, task.id, 'ready');
      expect(back.status).toBe('ready');
    }
  });

  it('refuses to jump from blocked straight back to in_progress', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await company.updateTaskStatus(HUMAN, task.id, 'ready');
    await company.updateTaskStatus(HUMAN, task.id, 'blocked');
    await expect(company.updateTaskStatus(HUMAN, task.id, 'in_progress')).rejects.toThrow(
      /invalid task transition blocked -> in_progress/,
    );
  });

  it('records the note passed alongside a status change', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await company.updateTaskStatus(HUMAN, task.id, 'ready', 'groomed');

    const notes = company.listTaskNotes(task.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.note).toBe('groomed');
    expect(notes[0]?.author).toBe(HUMAN.name);
    const status = await events('company.task.status');
    expect(status[0]?.data['note']).toBe(true);
  });

  it('rejects an empty standalone note', async () => {
    const company = openCompany();
    const { task } = await seed(company);
    await expect(company.addTaskNote(HUMAN, task.id, '   ')).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });
});

// ---------------------------------------------------------------------------
// Concurrent writers — two real SQLite connections on the same file, no mock.
// ---------------------------------------------------------------------------

describe('concurrent status transitions', () => {
  it('the loser of a race sees a conflict, not a silently overwritten status', async () => {
    const companyA = openCompany();
    const { task } = await seed(companyA);
    await companyA.updateTaskStatus(HUMAN, task.id, 'ready');

    // A second, independent connection to the SAME company.sqlite file — the
    // shape of two separate agent-host processes racing on shared state.
    const companyB = openCompany();

    const [a, b] = await Promise.allSettled([
      companyA.updateTaskStatus(HUMAN, task.id, 'in_progress'),
      companyB.updateTaskStatus(HUMAN, task.id, 'in_progress'),
    ]);

    const settled = [a, b];
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [rejection] = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejection?.reason).toBeInstanceOf(CompanyConflictError);

    // The winner's write landed exactly once; the journal tells a true story
    // (one from:ready->in_progress transition, not two contradictory ones).
    expect(companyA.getTask(task.id)?.status).toBe('in_progress');
    expect(await events('company.task.status')).toHaveLength(2); // backlog->ready, ready->in_progress
  });

  it('the loser of a race on a goal sees a conflict, not a silently overwritten status', async () => {
    const companyA = openCompany();
    const goal = await companyA.createGoal(HUMAN, { title: 'G', why: 'W' });
    const companyB = openCompany();

    const [a, b] = await Promise.allSettled([
      companyA.setGoalStatus(HUMAN, goal.id, 'done'),
      companyB.setGoalStatus(HUMAN, goal.id, 'abandoned'),
    ]);

    const settled = [a, b];
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const [rejection] = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejection?.reason).toBeInstanceOf(CompanyConflictError);
  });
});

// ---------------------------------------------------------------------------
// Org chart
// ---------------------------------------------------------------------------

describe('org chart', () => {
  it('adds members with an existing manager', async () => {
    const company = openCompany();
    const boss = await company.addMember(HUMAN, { name: 'aziz', role: 'ceo', kind: 'human' });
    const leo = await company.addMember(HUMAN, {
      name: 'leo',
      role: 'engineer',
      kind: 'agent',
      manager: boss.name,
    });

    expect(leo.manager).toBe('aziz');
    expect(company.listMembers().map((m) => m.name)).toEqual(['aziz', 'leo']);
    expect(company.getMember('leo')?.kind).toBe('agent');
    expect(await events('company.member.added')).toHaveLength(2);
  });

  it('refuses a duplicate name and an unknown manager', async () => {
    const company = openCompany();
    await company.addMember(HUMAN, { name: 'leo', role: 'engineer', kind: 'agent' });
    await expect(
      company.addMember(HUMAN, { name: 'leo', role: 'other', kind: 'agent' }),
    ).rejects.toThrow(/already exists/);
    await expect(
      company.addMember(HUMAN, { name: 'mia', role: 'engineer', kind: 'agent', manager: 'ghost' }),
    ).rejects.toThrow(/unknown manager/);
  });
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

describe('budgets and spend', () => {
  it('sets a budget, journals the caps, and starts with everything remaining', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', {
      per_task_usd: 1,
      per_day_usd: 10,
      per_month_usd: 100,
    });

    expect(company.remaining('leo')).toEqual({ task: 1, day: 10, month: 100 });
    const set = await events('company.budget.set');
    expect(set[0]?.data).toEqual({
      agent: 'leo',
      per_task_usd: 1,
      per_day_usd: 10,
      per_month_usd: 100,
    });
  });

  it('returns null remaining for an agent with no budget', () => {
    const company = openCompany();
    expect(company.remaining('nobody')).toBeNull();
    expect(company.getBudget('nobody')).toBeNull();
  });

  it('subtracts recorded spend from the day and month windows', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 2, per_day_usd: 5, per_month_usd: 50 });
    const { task } = await seed(company);
    await company.recordSpend(HUMAN, 'leo', 1.25, task.id);

    expect(company.spentToday('leo')).toBeCloseTo(1.25);
    expect(company.spentThisMonth('leo')).toBeCloseTo(1.25);
    expect(company.remaining('leo')).toEqual({ task: 2, day: 3.75, month: 48.75 });
    const spend = await events('company.spend.recorded');
    expect(spend[0]?.data).toEqual({ agent: 'leo', usd: 1.25, task: task.id });
  });

  it('caps the per-task allowance by what is left today', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 5, per_day_usd: 6, per_month_usd: 100 });
    await company.recordSpend(HUMAN, 'leo', 4);

    expect(company.remaining('leo')).toEqual({ task: 2, day: 2, month: 96 });
  });

  it('never reports a negative remaining, even when spend exceeds the cap', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 2, per_month_usd: 3 });
    await company.recordSpend(HUMAN, 'leo', 10);

    expect(company.remaining('leo')).toEqual({ task: 0, day: 0, month: 0 });
  });

  it("yesterday's spend does not count against today", async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 5, per_month_usd: 50 });

    clock = new Date('2026-03-14T23:59:59.000Z');
    await company.recordSpend(HUMAN, 'leo', 4);
    expect(company.spentToday('leo')).toBeCloseTo(4);

    clock = new Date('2026-03-15T00:00:01.000Z');
    expect(company.spentToday('leo')).toBe(0);
    // Same calendar month, so the month window still sees it.
    expect(company.spentThisMonth('leo')).toBeCloseTo(4);
    expect(company.remaining('leo')).toEqual({ task: 1, day: 5, month: 46 });
  });

  it("last month's spend does not count against this month", async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 5, per_month_usd: 50 });

    clock = new Date('2026-02-28T10:00:00.000Z');
    await company.recordSpend(HUMAN, 'leo', 30);
    expect(company.spentThisMonth('leo')).toBeCloseTo(30);

    clock = new Date('2026-03-01T00:00:00.000Z');
    expect(company.spentThisMonth('leo')).toBe(0);
    expect(company.remaining('leo')).toEqual({ task: 1, day: 5, month: 50 });
  });

  it('sums several spend rows within the same day and lists them in order', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 3, per_day_usd: 10, per_month_usd: 100 });
    clock = new Date('2026-03-15T08:00:00.000Z');
    await company.recordSpend(HUMAN, 'leo', 1);
    clock = new Date('2026-03-15T09:00:00.000Z');
    await company.recordSpend(HUMAN, 'leo', 2);

    expect(company.spentToday('leo')).toBeCloseTo(3);
    expect(company.listSpend('leo').map((row) => row.usd)).toEqual([1, 2]);
  });

  it('replaces an existing budget rather than duplicating it', async () => {
    const company = openCompany();
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 2, per_month_usd: 3 });
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 4, per_day_usd: 5, per_month_usd: 6 });

    expect(company.getBudget('leo')?.per_day_usd).toBe(5);
    expect(company.remaining('leo')).toEqual({ task: 4, day: 5, month: 6 });
  });

  it('rejects a negative cap and a negative spend', async () => {
    const company = openCompany();
    await expect(
      company.setBudget(HUMAN, 'leo', { per_task_usd: -1, per_day_usd: 1, per_month_usd: 1 }),
    ).rejects.toBeInstanceOf(CompanyValidationError);
    await expect(company.recordSpend(HUMAN, 'leo', -0.5)).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
  });

  it('records spend at an explicit, past ts instead of "now" (aziz cost backfill)', async () => {
    const company = openCompany();
    clock = new Date('2026-03-15T12:00:00.000Z');
    const backfilledTs = '2026-01-01T00:00:00.000Z';
    const row = await company.recordSpend(HUMAN, 'leo', 0.5, null, backfilledTs);

    expect(row.ts).toBe(backfilledTs);
    expect(company.listSpend('leo')).toEqual([row]);
  });
});

// ---------------------------------------------------------------------------
// Versioned config
// ---------------------------------------------------------------------------

/** Minimal valid `agent.yaml` v2, as accepted by `parseAgentConfig`. */
function agentYaml(name: string): string {
  return `
version: 2
name: ${name}
role: assistant
tier: fast
identity:
  first_name: Mini
  handle: ${name}
  display_name: Mini
  title: Assistant
  bio: ""
  email: ${name}@example.com
  timezone: UTC
  language: en
  git:
    name: Mini Bot
persona: ""
workspace:
  volume: ${name}-workspace
autonomy:
  level: supervised
  presence:
    active_hours: "00:00-23:59"
    max_proactive_per_hour: 0
    status_emoji: ":zzz:"
policy:
  ask_timeout: 1h
capabilities:
  thinking: off
  browser: false
  code_exec: false
  subagents: off
  workflows: off
  skill_acquisition: off
  account_request: off
  self_improvement: off
memory:
  backend: claude-mem
  nightly_retro: "0 4 * * *"
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: 10
  budget_usd:
    per_task: 0.5
    per_day: 5
    per_month: 50
`;
}

describe('versioned config', () => {
  it('stores a validated revision and journals only its id, author and comment', async () => {
    const company = openCompany();
    const yaml = agentYaml('leo');
    const rev = await company.reviseConfig(HUMAN, 'leo', yaml, 'aziz', 'raise the timeout');

    expect(rev.id).toMatch(/^rev_[0-9a-f]{12}$/);
    expect(company.getRevision(rev.id)?.yaml).toBe(yaml);

    const revised = await events('company.config.revised');
    expect(revised[0]?.data).toEqual({
      agent: 'leo',
      revision: rev.id,
      author: 'aziz',
      comment: 'raise the timeout',
    });
    expect(JSON.stringify(revised[0]?.data)).not.toContain('version: 2');
  });

  it('rejects a revision the schema refuses, and stores nothing', async () => {
    const company = openCompany();
    const broken = agentYaml('leo').replace('tier: fast', 'tier: turbo');

    await expect(company.reviseConfig(HUMAN, 'leo', broken, 'aziz', 'oops')).rejects.toBeInstanceOf(
      CompanyValidationError,
    );
    expect(company.listRevisions('leo')).toEqual([]);
    expect(await events('company.config.revised')).toHaveLength(0);
  });

  it('rejects a revision that is not YAML at all', async () => {
    const company = openCompany();
    await expect(
      company.reviseConfig(HUMAN, 'leo', 'version: [2\n  bad', 'aziz', 'oops'),
    ).rejects.toThrow(/invalid agent\.yaml/);
  });

  it('is append-only: revisions accumulate, newest first, scoped per agent', async () => {
    const company = openCompany();
    clock = new Date('2026-03-15T10:00:00.000Z');
    const first = await company.reviseConfig(HUMAN, 'leo', agentYaml('leo'), 'aziz', 'first');
    clock = new Date('2026-03-15T11:00:00.000Z');
    const second = await company.reviseConfig(HUMAN, 'leo', agentYaml('leo'), 'aziz', 'second');
    await company.reviseConfig(HUMAN, 'mia', agentYaml('mia'), 'aziz', 'mia only');

    expect(company.listRevisions('leo').map((r) => r.id)).toEqual([second.id, first.id]);
    expect(company.listRevisions('mia')).toHaveLength(1);
    // listRevisions is metadata only — the YAML body stays out of listings.
    expect(company.listRevisions('leo')[0]).not.toHaveProperty('yaml');
    // The old revision remains readable, which is what a CLI rollback needs.
    expect(company.getRevision(first.id)?.comment).toBe('first');
    expect(company.getRevision('rev_000000000000')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Access control (revision 2, §2)
// ---------------------------------------------------------------------------

describe('access control', () => {
  it('lets an agent move a task assigned to itself', async () => {
    const company = openCompany();
    const { task } = await seed(company, LEO.name);
    const updated = await company.updateTaskStatus(LEO, task.id, 'ready', 'picked it up');

    expect(updated.status).toBe('ready');
    expect(company.listTaskNotes(task.id)[0]?.author).toBe(LEO.name);
    expect(await events('company.access.denied')).toHaveLength(0);
  });

  it("refuses an agent moving another agent's task, and journals the denial", async () => {
    const company = openCompany();
    const { task } = await seed(company, MIA.name);

    await expect(company.updateTaskStatus(LEO, task.id, 'ready')).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    expect(company.getTask(task.id)?.status).toBe('backlog');

    const denied = await events('company.access.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]?.agent).toBe(LEO.name);
    expect(denied[0]?.data).toMatchObject({
      actor: LEO.name,
      actorKind: 'agent',
      action: 'task.status',
      task: task.id,
    });
  });

  it('refuses an agent annotating an unassigned task', async () => {
    const company = openCompany();
    const { task } = await seed(company, null);
    await expect(company.addTaskNote(LEO, task.id, 'mine now')).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    expect(company.listTaskNotes(task.id)).toEqual([]);
  });

  it('lets an agent create a task in an existing project by default', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const task = await company.createTask(LEO, { projectId: project.id, title: 'self-assigned' });

    expect(task.created_by).toBe(LEO.name);
    expect(await events('company.access.denied')).toHaveLength(0);
  });

  it('lets an agent create a task assigned to ITSELF', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const task = await company.createTask(LEO, {
      projectId: project.id,
      title: 'mine',
      assignee: LEO.name,
    });
    expect(task.assignee).toBe(LEO.name);
    expect(await events('company.access.denied')).toHaveLength(0);
  });

  it('refuses an agent creating a task assigned to a COLLEAGUE', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const before = company.listTasks({ projectId: project.id }).length;

    // Creating work pre-assigned to someone else is `task.assign` with an
    // extra step, and assignment is a human decision.
    const error = await company
      .createTask(LEO, { projectId: project.id, title: 'for mia', assignee: MIA.name })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CompanyAccessError);
    expect((error as CompanyAccessError).action).toBe('task.create');
    expect(company.listTasks({ projectId: project.id })).toHaveLength(before);

    const denied = await events('company.access.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]?.data).toMatchObject({ actor: LEO.name, action: 'task.create' });
  });

  it('lets an agent create a task at exactly the priority cap', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const task = await company.createTask(LEO, {
      projectId: project.id,
      title: 'urgent-ish',
      priority: AGENT_MAX_TASK_PRIORITY,
    });
    expect(task.priority).toBe(AGENT_MAX_TASK_PRIORITY);
  });

  it('refuses an agent creating a task ABOVE the priority cap, and journals it', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const before = company.listTasks({ projectId: project.id }).length;

    // Priority is what the autonomy loop sorts on: an unbounded one would
    // put the agent's own work permanently ahead of the human backlog.
    const error = await company
      .createTask(LEO, {
        projectId: project.id,
        title: 'me first',
        priority: AGENT_MAX_TASK_PRIORITY + 1,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CompanyAccessError);
    expect((error as CompanyAccessError).action).toBe('task.create');
    expect(company.listTasks({ projectId: project.id })).toHaveLength(before);
    expect(await events('company.access.denied')).toHaveLength(1);
  });

  it('leaves a HUMAN free to assign anyone at any priority', async () => {
    const company = openCompany();
    const { project } = await seed(company);
    const task = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'boss work',
      assignee: MIA.name,
      priority: 10_000,
    });
    expect(task.assignee).toBe(MIA.name);
    expect(task.priority).toBe(10_000);
    expect(await events('company.access.denied')).toHaveLength(0);
  });

  it('refuses agent task creation when the option is off', async () => {
    const company = openCompany({ allowAgentTaskCreate: false });
    const { project } = await seed(company);

    const error = await company
      .createTask(LEO, { projectId: project.id, title: 'nope' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CompanyAccessError);
    expect((error as CompanyAccessError).action).toBe('task.create');
    expect(company.listTasks({ projectId: project.id })).toHaveLength(1);
  });

  it('refuses every governance mutation coming from an agent', async () => {
    const company = openCompany();
    const { goal, task } = await seed(company);

    await expect(company.createGoal(LEO, { title: 'mine', why: 'why' })).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    await expect(
      company.createProject(LEO, { goalId: goal.id, title: 'p' }),
    ).rejects.toBeInstanceOf(CompanyAccessError);
    await expect(company.setGoalStatus(LEO, goal.id, 'done')).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    await expect(company.assignTask(LEO, task.id, LEO.name)).rejects.toBeInstanceOf(
      CompanyAccessError,
    );
    await expect(
      company.addMember(LEO, { name: 'x', role: 'r', kind: 'agent' }),
    ).rejects.toBeInstanceOf(CompanyAccessError);

    expect(company.listGoals()).toHaveLength(1);
    expect(company.listMembers()).toEqual([]);
    expect(await events('company.access.denied')).toHaveLength(5);
  });

  it('refuses an agent touching budgets, spend or its own config', async () => {
    const company = openCompany();

    await expect(
      company.setBudget(LEO, 'leo', { per_task_usd: 99, per_day_usd: 99, per_month_usd: 99 }),
    ).rejects.toBeInstanceOf(CompanyAccessError);
    await expect(company.recordSpend(LEO, 'leo', 0)).rejects.toBeInstanceOf(CompanyAccessError);
    await expect(
      company.reviseConfig(LEO, 'leo', agentYaml('leo'), 'leo', 'more power'),
    ).rejects.toBeInstanceOf(CompanyAccessError);

    expect(company.getBudget('leo')).toBeNull();
    expect(company.listSpend('leo')).toEqual([]);
    expect(company.listRevisions('leo')).toEqual([]);
    const denied = await events('company.access.denied');
    expect(denied.map((e) => e.data['action'])).toEqual([
      'budget.set',
      'spend.record',
      'config.revise',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Persistence and journal integrity
// ---------------------------------------------------------------------------

describe('persistence and journal', () => {
  it('survives a close/reopen of the SQLite file', async () => {
    const first = openCompany();
    const { goal, project, task } = await seed(first);
    await first.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 2, per_month_usd: 3 });
    await first.recordSpend(HUMAN, 'leo', 0.5, task.id);
    await first.addMember(HUMAN, { name: 'leo', role: 'engineer', kind: 'agent' });
    const rev = await first.reviseConfig(HUMAN, 'leo', agentYaml('leo'), 'aziz', 'v1');
    first.close();

    const second = openCompany();
    expect(second.getGoal(goal.id)?.title).toBe('Ship v2');
    expect(second.listProjects({ goalId: goal.id }).map((p) => p.id)).toEqual([project.id]);
    expect(second.taskAncestry(task.id).goal.why).toBe('The agent must give itself work');
    expect(second.remaining('leo')).toEqual({ task: 1, day: 1.5, month: 2.5 });
    expect(second.getMember('leo')?.role).toBe('engineer');
    expect(second.getRevision(rev.id)?.author).toBe('aziz');
  });

  it('keeps the journal chain intact across every kind of mutation', async () => {
    const company = openCompany();
    const { goal, task } = await seed(company);
    await company.updateTaskStatus(HUMAN, task.id, 'ready');
    await company.addTaskNote(HUMAN, task.id, 'note');
    await company.setGoalStatus(HUMAN, goal.id, 'done');
    await company.addMember(HUMAN, { name: 'leo', role: 'engineer', kind: 'agent' });
    await company.setBudget(HUMAN, 'leo', { per_task_usd: 1, per_day_usd: 2, per_month_usd: 3 });
    await company.recordSpend(HUMAN, 'leo', 0.25, task.id);
    await company.reviseConfig(HUMAN, 'leo', agentYaml('leo'), 'aziz', 'v1');
    await company.updateTaskStatus(LEO, task.id, 'blocked', 'blocked by CI').catch(() => undefined);

    expect(await journal.verify()).toBeNull();
    const types = (await events()).map((e) => e.type);
    expect(types).toEqual([
      'company.goal.created',
      'company.project.created',
      'company.task.created',
      'company.task.status',
      'company.task.note',
      'company.goal.status',
      'company.member.added',
      'company.budget.set',
      'company.spend.recorded',
      'company.config.revised',
      'company.task.status',
    ]);
  });

  it('timestamps every row and event from the injected clock', async () => {
    const company = openCompany();
    clock = new Date('2026-07-04T06:30:00.000Z');
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });

    expect(goal.created_at).toBe('2026-07-04T06:30:00.000Z');
    const created = await events('company.goal.created');
    expect(created[0]?.ts).toBe('2026-07-04T06:30:00.000Z');
  });
});
