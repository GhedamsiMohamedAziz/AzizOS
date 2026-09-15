/**
 * The "company OS" engine (phase 3, lot B).
 *
 * Backed by `node:sqlite` (Node >= 24, no native dependency), in a single
 * `company.sqlite` file injected by the caller. It owns five concerns, all of
 * them journaled:
 *
 * - **Work breakdown**: `goal -> project -> task`, with full
 *   {@link Company.taskAncestry | ancestry} so an agent always sees the *why*
 *   behind the task it picked up (phase 3, decision 1).
 * - **Org chart**: `member { name, role, kind, manager? }`.
 * - **Budgets**: per-agent caps plus an append-only `spend` ledger;
 *   {@link Company.remaining} answers "how much is left" over the UTC
 *   calendar day and month.
 * - **Versioned config**: every `agent.yaml` revision is appended here after
 *   being validated by `parseAgentConfig`. Applying a rollback (rewriting the
 *   file on disk) is deliberately NOT done here — that is the CLI's job
 *   (revision 2, §2); this class only stores and serves the revisions.
 * - **Access control** (revision 2, §2): every mutating method takes an
 *   {@link Actor}. A human may do anything; an agent may only move its own
 *   assigned tasks (and annotate them) and — when
 *   {@link CompanyOptions.allowAgentTaskCreate} is on — create a task in an
 *   existing project. Anything else raises {@link CompanyAccessError} AND
 *   leaves a `company.access.denied` event behind.
 *
 * Every mutation appends to the injected {@link EventJournal}. Events carry
 * identifiers, never payloads: a config revision is journaled as its revision
 * id + author + comment, never as the YAML itself.
 */

import { DatabaseSync } from 'node:sqlite';

import { applySqlitePragmas, parseAgentConfig, type EventJournal } from '@aziz/core';

import {
  AGENT_MAX_TASK_PRIORITY,
  newId,
  requireIsoDate,
  requireNonEmpty,
  requirePositiveAmount,
  SETTLED_TASK_STATUSES,
  startOfUtcDay,
  startOfUtcMonth,
  TASK_TRANSITIONS,
} from './company-rules.js';
import { migrateCompanySchema, SCHEMA } from './company-schema.js';
import {
  CompanyAccessError,
  CompanyConflictError,
  CompanyValidationError,
  type Actor,
  type Budget,
  type CompanyOptions,
  type Goal,
  type GoalStatus,
  type Member,
  type Project,
  type RemainingBudget,
  type Revision,
  type RevisionMeta,
  type SpendRow,
  type Task,
  type TaskAncestry,
  type TaskDependency,
  type TaskNote,
  type TaskStatus,
} from './company-types.js';

// The types, the rules and the schema were split out of this file (ADR-0019,
// plan M6); they stay exported from here so `@aziz/company`'s entry and every
// consumer keep their import path.
export * from './company-types.js';
export { AGENT_MAX_TASK_PRIORITY } from './company-rules.js';

// ---------------------------------------------------------------------------
// Company
// ---------------------------------------------------------------------------

export class Company {
  private readonly db: DatabaseSync;
  private readonly journal: EventJournal;
  private readonly allowAgentTaskCreate: boolean;
  private readonly now: () => Date;

  constructor(options: CompanyOptions) {
    this.journal = options.journal;
    this.allowAgentTaskCreate = options.allowAgentTaskCreate ?? true;
    this.now = options.now ?? ((): Date => new Date());

    this.db = new DatabaseSync(options.dbPath);
    // Same durability posture as the inbox: WAL so readers (CLI `aziz task
    // list`) never block the host's writes, FULL sync so a crash cannot lose
    // an acknowledged mutation, and a busy timeout (via the shared helper) for
    // the CLI/host/dashboard overlap on this file (incident 2026-09-07).
    applySqlitePragmas(this.db, { dbPath: options.dbPath });
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec(SCHEMA);
    migrateCompanySchema(this.db);
  }

  /** Close the underlying connection. */
  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // Goals
  // -------------------------------------------------------------------------

  /** Create a goal (humans only). */
  async createGoal(actor: Actor, input: { title: string; why: string }): Promise<Goal> {
    await this.authorize(actor, 'goal.create');
    const title = requireNonEmpty(input.title, 'goal title');
    const why = requireNonEmpty(input.why, 'goal why');
    const ts = this.nowIso();
    const goal: Goal = {
      id: newId('goal'),
      title,
      why,
      status: 'active',
      created_at: ts,
      updated_at: ts,
    };
    this.db
      .prepare(
        `INSERT INTO goals (id, title, why, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(goal.id, goal.title, goal.why, goal.status, goal.created_at, goal.updated_at);
    await this.emit(actor, 'company.goal.created', { goal: goal.id, title: goal.title });
    return goal;
  }

  /** Change a goal's status (humans only). */
  async setGoalStatus(actor: Actor, goalId: string, status: GoalStatus): Promise<Goal> {
    const goal = this.requireGoal(goalId);
    await this.authorize(actor, 'goal.status');
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run(status, ts, goal.id, goal.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `goal "${goal.id}" is no longer in status "${goal.status}" (concurrent transition)`,
      );
    }
    await this.emit(actor, 'company.goal.status', { goal: goal.id, from: goal.status, to: status });
    return { ...goal, status, updated_at: ts };
  }

  /** Edit a goal's title/why (humans only). An omitted field is left untouched. */
  async updateGoal(
    actor: Actor,
    goalId: string,
    patch: { title?: string; why?: string },
  ): Promise<Goal> {
    await this.authorize(actor, 'goal.update');
    const goal = this.requireGoal(goalId);
    const title =
      patch.title !== undefined ? requireNonEmpty(patch.title, 'goal title') : goal.title;
    const why = patch.why !== undefined ? requireNonEmpty(patch.why, 'goal why') : goal.why;
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE goals SET title = ?, why = ?, updated_at = ? WHERE id = ?')
      .run(title, why, ts, goal.id);
    await this.emit(actor, 'company.goal.updated', {
      goal: goal.id,
      fields: Object.keys(patch),
    });
    return { ...goal, title, why, updated_at: ts };
  }

  /**
   * Cancel a goal (humans only) -- the product's only "delete": the history
   * stays append-only, the entity just moves to a terminal, filterable
   * status. Cascades to every non-terminal project under it, and from each
   * of those to every non-terminal task, each cascade leaving its own
   * journal event AND (for tasks) a note explaining why it moved.
   */
  async cancelGoal(actor: Actor, goalId: string, reason?: string): Promise<Goal> {
    await this.authorize(actor, 'goal.cancel');
    const goal = this.requireGoal(goalId);
    if (goal.status === 'done' || goal.status === 'cancelled') {
      throw new CompanyValidationError(
        `goal "${goal.id}" is already terminal (status: ${goal.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('cancelled', ts, goal.id, goal.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `goal "${goal.id}" is no longer in status "${goal.status}" (concurrent transition)`,
      );
    }
    await this.emit(actor, 'company.goal.cancelled', {
      goal: goal.id,
      from: goal.status,
      reason: reason ?? null,
    });

    const openProjects = this.db
      .prepare("SELECT * FROM projects WHERE goal_id = ? AND status NOT IN ('done', 'cancelled')")
      .all(goal.id) as Project[];
    for (const project of openProjects) {
      await this.cascadeCancelProject(actor, project, `l'objectif "${goal.title}"`);
    }

    return { ...goal, status: 'cancelled', updated_at: ts };
  }

  /** Reopen a cancelled goal back to `active` (humans only, explicit). */
  async reopenGoal(actor: Actor, goalId: string): Promise<Goal> {
    await this.authorize(actor, 'goal.reopen');
    const goal = this.requireGoal(goalId);
    if (goal.status !== 'cancelled') {
      throw new CompanyValidationError(
        `goal "${goal.id}" is not cancelled (status: ${goal.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('active', ts, goal.id, goal.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `goal "${goal.id}" is no longer cancelled (concurrent change)`,
      );
    }
    await this.emit(actor, 'company.goal.reopened', { goal: goal.id, to: 'active' });
    return { ...goal, status: 'active', updated_at: ts };
  }

  getGoal(goalId: string): Goal | null {
    return (
      (this.db.prepare('SELECT * FROM goals WHERE id = ?').get(goalId) as Goal | undefined) ?? null
    );
  }

  listGoals(options?: { status?: GoalStatus }): Goal[] {
    if (options?.status !== undefined) {
      return this.db
        .prepare('SELECT * FROM goals WHERE status = ? ORDER BY created_at ASC, id ASC')
        .all(options.status) as Goal[];
    }
    return this.db.prepare('SELECT * FROM goals ORDER BY created_at ASC, id ASC').all() as Goal[];
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  /** Create a project under an existing goal (humans only). */
  async createProject(actor: Actor, input: { goalId: string; title: string }): Promise<Project> {
    await this.authorize(actor, 'project.create');
    const goal = this.requireGoal(input.goalId);
    const ts = this.nowIso();
    const project: Project = {
      id: newId('proj'),
      goal_id: goal.id,
      title: requireNonEmpty(input.title, 'project title'),
      status: 'active',
      created_at: ts,
      updated_at: ts,
    };
    this.db
      .prepare(
        `INSERT INTO projects (id, goal_id, title, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.goal_id,
        project.title,
        project.status,
        project.created_at,
        project.updated_at,
      );
    await this.emit(actor, 'company.project.created', {
      project: project.id,
      goal: project.goal_id,
      title: project.title,
    });
    return project;
  }

  /** Edit a project's title (humans only). */
  async updateProject(
    actor: Actor,
    projectId: string,
    patch: { title?: string },
  ): Promise<Project> {
    await this.authorize(actor, 'project.update');
    const project = this.requireProject(projectId);
    const title =
      patch.title !== undefined ? requireNonEmpty(patch.title, 'project title') : project.title;
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE projects SET title = ?, updated_at = ? WHERE id = ?')
      .run(title, ts, project.id);
    await this.emit(actor, 'company.project.updated', {
      project: project.id,
      fields: Object.keys(patch),
    });
    return { ...project, title, updated_at: ts };
  }

  /**
   * Cancel a project (humans only) -- the product's only "delete". Cascades
   * to every non-terminal task under it, each cascade leaving its own
   * journal event and a note explaining why it moved.
   */
  async cancelProject(actor: Actor, projectId: string, reason?: string): Promise<Project> {
    await this.authorize(actor, 'project.cancel');
    const project = this.requireProject(projectId);
    if (project.status === 'done' || project.status === 'cancelled') {
      throw new CompanyValidationError(
        `project "${project.id}" is already terminal (status: ${project.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('cancelled', ts, project.id, project.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `project "${project.id}" is no longer in status "${project.status}" (concurrent transition)`,
      );
    }
    await this.emit(actor, 'company.project.cancelled', {
      project: project.id,
      from: project.status,
      reason: reason ?? null,
    });
    await this.cascadeCancelTasksOfProject(actor, project.id, `le projet "${project.title}"`);
    return { ...project, status: 'cancelled', updated_at: ts };
  }

  /** Reopen a cancelled project back to `active` (humans only, explicit). */
  async reopenProject(actor: Actor, projectId: string): Promise<Project> {
    await this.authorize(actor, 'project.reopen');
    const project = this.requireProject(projectId);
    if (project.status !== 'cancelled') {
      throw new CompanyValidationError(
        `project "${project.id}" is not cancelled (status: ${project.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('active', ts, project.id, project.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `project "${project.id}" is no longer cancelled (concurrent change)`,
      );
    }
    await this.emit(actor, 'company.project.reopened', { project: project.id, to: 'active' });
    return { ...project, status: 'active', updated_at: ts };
  }

  getProject(projectId: string): Project | null {
    return (
      (this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
        Project | undefined) ?? null
    );
  }

  listProjects(options?: { goalId?: string }): Project[] {
    if (options?.goalId !== undefined) {
      return this.db
        .prepare('SELECT * FROM projects WHERE goal_id = ? ORDER BY created_at ASC, id ASC')
        .all(options.goalId) as Project[];
    }
    return this.db
      .prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC')
      .all() as Project[];
  }

  // -------------------------------------------------------------------------
  // Tasks
  // -------------------------------------------------------------------------

  /**
   * Create a task. The project MUST already exist — a task without ancestry
   * cannot show an agent why the work matters, which is the whole point of
   * the hierarchy.
   */
  async createTask(
    actor: Actor,
    input: {
      projectId: string;
      title: string;
      description?: string;
      assignee?: string | null;
      priority?: number;
      /** Optional deadline, any form `Date` parses; stored ISO-8601 UTC. */
      dueAt?: string | null;
    },
  ): Promise<Task> {
    const priority = input.priority ?? 0;
    if (!Number.isInteger(priority)) {
      throw new CompanyValidationError(`task priority must be an integer, got ${String(priority)}`);
    }
    // The shape of the task is part of what is authorized, so the checks run
    // BEFORE it: an agent may create work for itself, not for a colleague, and
    // not at a priority that outranks the human backlog.
    await this.authorize(actor, 'task.create', {
      assignee: input.assignee ?? null,
      priority,
    });
    const project = this.getProject(input.projectId);
    if (project === null) {
      throw new CompanyValidationError(`unknown project "${input.projectId}"`);
    }
    const ts = this.nowIso();
    const task: Task = {
      id: newId('task'),
      project_id: project.id,
      title: requireNonEmpty(input.title, 'task title'),
      description: input.description ?? '',
      assignee: input.assignee ?? null,
      status: 'backlog',
      priority,
      created_by: actor.name,
      created_at: ts,
      updated_at: ts,
      due_at:
        input.dueAt === undefined || input.dueAt === null
          ? null
          : requireIsoDate(input.dueAt, 'task due_at'),
      overdue_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO tasks
           (id, project_id, title, description, assignee, status, priority, created_by, created_at, updated_at, due_at, overdue_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.project_id,
        task.title,
        task.description,
        task.assignee,
        task.status,
        task.priority,
        task.created_by,
        task.created_at,
        task.updated_at,
        task.due_at,
        task.overdue_at,
      );
    await this.emit(actor, 'company.task.created', {
      task: task.id,
      project: task.project_id,
      assignee: task.assignee,
      priority: task.priority,
      ...(task.due_at !== null ? { due_at: task.due_at } : {}),
    });
    return task;
  }

  // -------------------------------------------------------------------------
  // Deadlines (lot « Tâches ++ » §1)
  // -------------------------------------------------------------------------

  /**
   * Set or clear a task's deadline (humans only -- a deadline is a commitment
   * to someone, and an agent moving its own would be marking its own homework).
   *
   * `dueAt: null` clears it. Either way `overdue_at` is reset to `null`: a
   * deadline that moved is a NEW deadline, so it earns its own single
   * `task.overdue` event when it is missed in turn, instead of inheriting the
   * "already announced" flag of the one it replaced.
   */
  async setTaskDueAt(actor: Actor, taskId: string, dueAt: string | null): Promise<Task> {
    await this.authorize(actor, 'task.due');
    const task = this.requireTask(taskId);
    const normalised = dueAt === null ? null : requireIsoDate(dueAt, 'task due_at');
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE tasks SET due_at = ?, overdue_at = NULL, updated_at = ? WHERE id = ?')
      .run(normalised, ts, task.id);
    await this.emit(actor, 'company.task.due', {
      task: task.id,
      from: task.due_at,
      to: normalised,
    });
    return { ...task, due_at: normalised, overdue_at: null, updated_at: ts };
  }

  /**
   * Every task whose deadline has passed, that is not finished, and that has
   * not been announced yet -- exactly what the supervisor sweeps to raise
   * `task.overdue` once per deadline. Read-only; the announcement itself is
   * {@link markTaskOverdue}.
   *
   * @param at Instant to compare against; defaults to the injected clock.
   */
  listOverdueTasks(at?: Date): Task[] {
    const now = (at ?? this.now()).toISOString();
    return this.db
      .prepare(
        `SELECT * FROM tasks
          WHERE due_at IS NOT NULL
            AND due_at < ?
            AND overdue_at IS NULL
            AND status NOT IN ('done', 'cancelled')
          ORDER BY due_at ASC, id ASC`,
      )
      .all(now) as Task[];
  }

  /**
   * Announce that a task has missed its deadline: journal `company.task.overdue`
   * and stamp `overdue_at` so it is never announced twice.
   *
   * CAS-guarded on `overdue_at IS NULL`, and the event is emitted ONLY when the
   * stamp actually landed -- two supervisors (or a supervisor and a test)
   * sweeping the same task at the same instant produce one event between them,
   * not one each. Returns whether this call was the one that announced it.
   */
  async markTaskOverdue(actor: Actor, taskId: string): Promise<boolean> {
    await this.authorize(actor, 'task.overdue');
    const task = this.requireTask(taskId);
    if (task.due_at === null) {
      throw new CompanyValidationError(`task "${task.id}" has no due date`);
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE tasks SET overdue_at = ? WHERE id = ? AND overdue_at IS NULL')
      .run(ts, task.id);
    if (result.changes === 0) {
      return false;
    }
    await this.emit(actor, 'company.task.overdue', {
      task: task.id,
      project: task.project_id,
      assignee: task.assignee,
      due_at: task.due_at,
    });
    return true;
  }

  // -------------------------------------------------------------------------
  // Dependencies (lot « Tâches ++ » §2)
  // -------------------------------------------------------------------------

  /**
   * Declare that `taskId` cannot start before `blockedBy` is finished (humans
   * only -- re-planning the order of the work is planning).
   *
   * The edges form a DAG, enforced AT THE WRITE: an edge that would close a
   * cycle is refused here rather than tolerated and detected later, because a
   * cycle in this graph means a set of tasks none of which is ever eligible,
   * and the moment to say so is while the operator is still looking at the
   * form. Adding an edge that already exists is a no-op, not an error.
   */
  async blockTask(actor: Actor, taskId: string, blockedBy: string): Promise<TaskDependency> {
    await this.authorize(actor, 'task.block');
    const task = this.requireTask(taskId);
    const blocker = this.requireTask(blockedBy);
    if (task.id === blocker.id) {
      throw new CompanyValidationError(`task "${task.id}" cannot depend on itself`);
    }
    if (this.dependsOn(blocker.id, task.id)) {
      throw new CompanyValidationError(
        `refusing to block "${task.id}" by "${blocker.id}": it would create a dependency cycle`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('INSERT OR IGNORE INTO task_deps (task_id, blocked_by, created_at) VALUES (?, ?, ?)')
      .run(task.id, blocker.id, ts);
    if (result.changes > 0) {
      await this.emit(actor, 'company.task.blocked_by', {
        task: task.id,
        blocked_by: blocker.id,
      });
    }
    return { task_id: task.id, blocked_by: blocker.id, created_at: ts };
  }

  /**
   * Remove one `blocked_by` edge (humans only). Returns whether an edge was
   * actually there. Removing the LAST unfinished dependency this way is a
   * planning decision, not the blocker finishing, so it deliberately raises no
   * `task.unblocked` event -- that event means "the work you were waiting on
   * is done", and here it simply is not.
   */
  async unblockTask(actor: Actor, taskId: string, blockedBy: string): Promise<boolean> {
    await this.authorize(actor, 'task.unblock');
    const task = this.requireTask(taskId);
    const result = this.db
      .prepare('DELETE FROM task_deps WHERE task_id = ? AND blocked_by = ?')
      .run(task.id, blockedBy);
    const removed = result.changes > 0;
    if (removed) {
      await this.emit(actor, 'company.task.unblocked_by', {
        task: task.id,
        blocked_by: blockedBy,
      });
    }
    return removed;
  }

  /** Every task `taskId` declares a dependency on, oldest edge first. */
  listTaskDependencies(taskId: string): string[] {
    return (
      this.db
        .prepare(
          'SELECT blocked_by FROM task_deps WHERE task_id = ? ORDER BY created_at ASC, blocked_by ASC',
        )
        .all(taskId) as Array<{ blocked_by: string }>
    ).map((row) => row.blocked_by);
  }

  /** Every task that declares a dependency ON `taskId`. */
  listTaskDependents(taskId: string): string[] {
    return (
      this.db
        .prepare(
          'SELECT task_id FROM task_deps WHERE blocked_by = ? ORDER BY created_at ASC, task_id ASC',
        )
        .all(taskId) as Array<{ task_id: string }>
    ).map((row) => row.task_id);
  }

  /**
   * The dependencies of `taskId` that are NOT settled yet -- i.e. the reason
   * it is not eligible for autonomy, and the list its card reads « bloquée
   * par … ». Empty means nothing is in the way.
   */
  blockingTasks(taskId: string): Task[] {
    return this.db
      .prepare(
        `SELECT t.* FROM task_deps d
           JOIN tasks t ON t.id = d.blocked_by
          WHERE d.task_id = ?
            AND t.status NOT IN (${SETTLED_TASK_STATUSES.map(() => '?').join(', ')})
          ORDER BY d.created_at ASC, t.id ASC`,
      )
      .all(taskId, ...SETTLED_TASK_STATUSES) as Task[];
  }

  /**
   * Every edge in the graph, for the callers that need the whole shape at once
   * (the timeline's arrows, a report). Cheap: this table is one row per
   * declared dependency, not per task.
   */
  listAllTaskDependencies(): TaskDependency[] {
    return this.db
      .prepare('SELECT * FROM task_deps ORDER BY created_at ASC, task_id ASC')
      .all() as TaskDependency[];
  }

  /**
   * (Re)assign a task (humans only).
   *
   * KNOWN GAP (2026-09-06, flagged in phase-5 review): this `UPDATE` is not
   * CAS-guarded like {@link updateTaskStatus}/{@link setGoalStatus}. A human
   * reassigning a task while its current assignee is mid-`updateTaskStatus`
   * can land between that call's `authorize` (checked against the
   * now-stale `assignee`) and its `UPDATE` — the transition still succeeds
   * even though the task no longer belongs to that agent. Not fixed here:
   * do not copy this method's shape into new CAS-sensitive code.
   */
  async assignTask(actor: Actor, taskId: string, assignee: string | null): Promise<Task> {
    await this.authorize(actor, 'task.assign', { taskId });
    const task = this.requireTask(taskId);
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE tasks SET assignee = ?, updated_at = ? WHERE id = ?')
      .run(assignee, ts, task.id);
    await this.emit(actor, 'company.task.assigned', {
      task: task.id,
      from: task.assignee,
      to: assignee,
    });
    return { ...task, assignee, updated_at: ts };
  }

  /**
   * Change a task's priority (humans only) -- `AutonomyLoop.selectCandidate`
   * sorts company work by descending priority, so re-ranking it is a human
   * decision, same as {@link assignTask}. Not CAS-guarded: priority is not
   * part of the status machine, so there is no stale read to race against.
   */
  async setTaskPriority(actor: Actor, taskId: string, priority: number): Promise<Task> {
    await this.authorize(actor, 'task.priority', { taskId });
    const task = this.requireTask(taskId);
    if (!Number.isInteger(priority)) {
      throw new CompanyValidationError(`task priority must be an integer, got ${String(priority)}`);
    }
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?')
      .run(priority, ts, task.id);
    await this.emit(actor, 'company.task.priority', {
      task: task.id,
      from: task.priority,
      to: priority,
    });
    return { ...task, priority, updated_at: ts };
  }

  /**
   * Move a task through its lifecycle, optionally recording a note in the
   * same call. Agents may only do this on tasks assigned to them.
   */
  async updateTaskStatus(
    actor: Actor,
    taskId: string,
    status: TaskStatus,
    note?: string,
  ): Promise<Task> {
    const task = this.requireTask(taskId);
    await this.authorize(actor, 'task.status', { taskId, assignee: task.assignee });
    const allowed = TASK_TRANSITIONS[task.status];
    if (!allowed.includes(status)) {
      throw new CompanyValidationError(
        `invalid task transition ${task.status} -> ${status} (allowed: ${allowed.join(', ') || 'none'})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run(status, ts, task.id, task.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `task "${task.id}" is no longer in status "${task.status}" (concurrent transition)`,
      );
    }
    if (note !== undefined) {
      this.insertNote(task.id, actor.name, note, ts);
    }
    await this.emit(actor, 'company.task.status', {
      task: task.id,
      from: task.status,
      to: status,
      ...(note !== undefined ? { note: true } : {}),
    });
    if (status === 'done') {
      await this.announceUnblocked(actor, task.id, task.title);
    }
    return { ...task, status, updated_at: ts };
  }

  /** Append a note to a task. Agents may only annotate their own tasks. */
  async addTaskNote(actor: Actor, taskId: string, note: string): Promise<TaskNote> {
    const task = this.requireTask(taskId);
    await this.authorize(actor, 'task.note', { taskId, assignee: task.assignee });
    const text = requireNonEmpty(note, 'task note');
    const ts = this.nowIso();
    const id = this.insertNote(task.id, actor.name, text, ts);
    await this.emit(actor, 'company.task.note', { task: task.id, note: id });
    return { id, task_id: task.id, author: actor.name, note: text, ts };
  }

  /** Edit a task's title/description (humans only). An omitted field is left untouched. */
  async updateTask(
    actor: Actor,
    taskId: string,
    patch: { title?: string; description?: string },
  ): Promise<Task> {
    await this.authorize(actor, 'task.update');
    const task = this.requireTask(taskId);
    const title =
      patch.title !== undefined ? requireNonEmpty(patch.title, 'task title') : task.title;
    const description = patch.description !== undefined ? patch.description : task.description;
    const ts = this.nowIso();
    this.db
      .prepare('UPDATE tasks SET title = ?, description = ?, updated_at = ? WHERE id = ?')
      .run(title, description, ts, task.id);
    await this.emit(actor, 'company.task.updated', {
      task: task.id,
      fields: Object.keys(patch),
    });
    return { ...task, title, description, updated_at: ts };
  }

  /**
   * Cancel a task (humans only) -- the product's only "delete" for a task,
   * reachable from any non-terminal status (there is no single "cancel" hop
   * in {@link TASK_TRANSITIONS}: cancellation is not part of the normal
   * forward flow, so it is its own CAS-guarded method rather than a status
   * this class would ever let an agent walk into).
   */
  async cancelTask(actor: Actor, taskId: string, reason?: string): Promise<Task> {
    await this.authorize(actor, 'task.cancel');
    const task = this.requireTask(taskId);
    if (task.status === 'done' || task.status === 'cancelled') {
      throw new CompanyValidationError(
        `task "${task.id}" is already terminal (status: ${task.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('cancelled', ts, task.id, task.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `task "${task.id}" is no longer in status "${task.status}" (concurrent transition)`,
      );
    }
    if (reason !== undefined && reason.trim() !== '') {
      this.insertNote(task.id, actor.name, reason, ts);
    }
    await this.emit(actor, 'company.task.cancelled', {
      task: task.id,
      from: task.status,
      reason: reason ?? null,
    });
    // A cancelled blocker is a settled blocker (SETTLED_TASK_STATUSES): a task
    // waiting on work that will never happen is released here, and told so,
    // rather than staying silently ineligible for ever.
    await this.announceUnblocked(actor, task.id, task.title);
    return { ...task, status: 'cancelled', updated_at: ts };
  }

  /** Reopen a cancelled task back to `backlog` (humans only, explicit). */
  async reopenTask(actor: Actor, taskId: string): Promise<Task> {
    await this.authorize(actor, 'task.reopen');
    const task = this.requireTask(taskId);
    if (task.status !== 'cancelled') {
      throw new CompanyValidationError(
        `task "${task.id}" is not cancelled (status: ${task.status})`,
      );
    }
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('backlog', ts, task.id, task.status);
    if (result.changes === 0) {
      throw new CompanyConflictError(
        `task "${task.id}" is no longer cancelled (concurrent change)`,
      );
    }
    await this.emit(actor, 'company.task.reopened', { task: task.id, to: 'backlog' });
    return { ...task, status: 'backlog', updated_at: ts };
  }

  getTask(taskId: string): Task | null {
    return (
      (this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as Task | undefined) ?? null
    );
  }

  listTasks(options?: { assignee?: string; status?: TaskStatus; projectId?: string }): Task[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options?.assignee !== undefined) {
      clauses.push('assignee = ?');
      params.push(options.assignee);
    }
    if (options?.status !== undefined) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    if (options?.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT * FROM tasks${where} ORDER BY priority DESC, created_at ASC, id ASC`)
      .all(...params) as Task[];
  }

  listTaskNotes(taskId: string): TaskNote[] {
    return this.db
      .prepare('SELECT * FROM task_notes WHERE task_id = ? ORDER BY id ASC')
      .all(taskId) as TaskNote[];
  }

  /**
   * The full ancestry of a task: the goal's *why*, the project's title, and
   * the task itself — everything a prompt needs to explain the work.
   */
  taskAncestry(taskId: string): TaskAncestry {
    const task = this.requireTask(taskId);
    const project = this.getProject(task.project_id);
    if (project === null) {
      throw new CompanyValidationError(`task "${taskId}" references unknown project`);
    }
    const goal = this.getGoal(project.goal_id);
    if (goal === null) {
      throw new CompanyValidationError(`project "${project.id}" references unknown goal`);
    }
    return {
      goal: { title: goal.title, why: goal.why },
      project: { title: project.title },
      task,
    };
  }

  // -------------------------------------------------------------------------
  // Org chart
  // -------------------------------------------------------------------------

  /** Add a member to the org chart (humans only). Names are unique. */
  async addMember(
    actor: Actor,
    input: { name: string; role: string; kind: 'agent' | 'human'; manager?: string | null },
  ): Promise<Member> {
    await this.authorize(actor, 'member.add');
    const name = requireNonEmpty(input.name, 'member name');
    if (this.getMember(name) !== null) {
      throw new CompanyValidationError(`member "${name}" already exists`);
    }
    const manager = input.manager ?? null;
    if (manager !== null && this.getMember(manager) === null) {
      throw new CompanyValidationError(`unknown manager "${manager}"`);
    }
    const member: Member = {
      name,
      role: requireNonEmpty(input.role, 'member role'),
      kind: input.kind,
      manager,
      created_at: this.nowIso(),
    };
    this.db
      .prepare('INSERT INTO members (name, role, kind, manager, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(member.name, member.role, member.kind, member.manager, member.created_at);
    await this.emit(actor, 'company.member.added', {
      member: member.name,
      role: member.role,
      kind: member.kind,
      manager: member.manager,
    });
    return member;
  }

  getMember(name: string): Member | null {
    return (
      (this.db.prepare('SELECT * FROM members WHERE name = ?').get(name) as Member | undefined) ??
      null
    );
  }

  listMembers(): Member[] {
    return this.db.prepare('SELECT * FROM members ORDER BY name ASC').all() as Member[];
  }

  // -------------------------------------------------------------------------
  // Budgets
  // -------------------------------------------------------------------------

  /** Set (or replace) an agent's budget caps. Humans only. */
  async setBudget(
    actor: Actor,
    agent: string,
    caps: { per_task_usd: number; per_day_usd: number; per_month_usd: number },
  ): Promise<Budget> {
    await this.authorize(actor, 'budget.set', { agent });
    const budget: Budget = {
      agent: requireNonEmpty(agent, 'budget agent'),
      per_task_usd: requirePositiveAmount(caps.per_task_usd, 'per_task_usd'),
      per_day_usd: requirePositiveAmount(caps.per_day_usd, 'per_day_usd'),
      per_month_usd: requirePositiveAmount(caps.per_month_usd, 'per_month_usd'),
      updated_at: this.nowIso(),
    };
    this.db
      .prepare(
        `INSERT INTO budgets (agent, per_task_usd, per_day_usd, per_month_usd, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (agent) DO UPDATE SET
           per_task_usd = excluded.per_task_usd,
           per_day_usd = excluded.per_day_usd,
           per_month_usd = excluded.per_month_usd,
           updated_at = excluded.updated_at`,
      )
      .run(
        budget.agent,
        budget.per_task_usd,
        budget.per_day_usd,
        budget.per_month_usd,
        budget.updated_at,
      );
    await this.emit(actor, 'company.budget.set', {
      agent: budget.agent,
      per_task_usd: budget.per_task_usd,
      per_day_usd: budget.per_day_usd,
      per_month_usd: budget.per_month_usd,
    });
    return budget;
  }

  getBudget(agent: string): Budget | null {
    return (
      (this.db.prepare('SELECT * FROM budgets WHERE agent = ?').get(agent) as Budget | undefined) ??
      null
    );
  }

  /**
   * Remove an agent's budget row (humans only): back to the unbounded
   * behaviour of {@link remaining} returning `null`. Journals
   * `company.budget.unset` and returns whether a row actually existed.
   */
  async unsetBudget(actor: Actor, agent: string): Promise<boolean> {
    await this.authorize(actor, 'budget.unset', { agent });
    const name = requireNonEmpty(agent, 'budget agent');
    const result = this.db.prepare('DELETE FROM budgets WHERE agent = ?').run(name);
    const removed = result.changes > 0;
    if (removed) {
      await this.emit(actor, 'company.budget.unset', { agent: name });
    }
    return removed;
  }

  /**
   * Record real spend reported by the CLI at the end of a turn. Humans (the
   * host acts as one) only — an agent must never write its own ledger.
   *
   * `ts` defaults to "now" (the normal, per-turn recording path). `aziz cost
   * backfill` passes the ORIGINAL `session.usage` event timestamp instead, so
   * a turn costed weeks ago lands in the day/month window it actually
   * happened in rather than the day the backfill ran.
   */
  async recordSpend(
    actor: Actor,
    agent: string,
    usd: number,
    taskId?: string | null,
    ts?: string,
  ): Promise<SpendRow> {
    await this.authorize(actor, 'spend.record', { agent });
    const amount = requirePositiveAmount(usd, 'spend usd');
    const resolvedTs = ts ?? this.nowIso();
    const result = this.db
      .prepare('INSERT INTO spend (agent, ts, usd, task_id) VALUES (?, ?, ?, ?)')
      .run(agent, resolvedTs, amount, taskId ?? null);
    const row: SpendRow = {
      id: Number(result.lastInsertRowid),
      agent,
      ts: resolvedTs,
      usd: amount,
      task_id: taskId ?? null,
    };
    await this.emit(actor, 'company.spend.recorded', {
      agent: row.agent,
      usd: row.usd,
      task: row.task_id,
    });
    return row;
  }

  /** Total spend for the UTC calendar day containing "now". */
  spentToday(agent: string): number {
    return this.sumSpendSince(agent, startOfUtcDay(this.now()));
  }

  /** Total spend for the UTC calendar month containing "now". */
  spentThisMonth(agent: string): number {
    return this.sumSpendSince(agent, startOfUtcMonth(this.now()));
  }

  /**
   * Budget left in each enforcement window, never negative. The per-task
   * allowance is additionally capped by what is left today and this month —
   * a task can never be authorized to spend past the day or month ceiling.
   *
   * @returns `null` when no budget is configured for `agent` (unbounded).
   */
  remaining(agent: string): RemainingBudget | null {
    const budget = this.getBudget(agent);
    if (budget === null) {
      return null;
    }
    const day = Math.max(0, budget.per_day_usd - this.spentToday(agent));
    const month = Math.max(0, budget.per_month_usd - this.spentThisMonth(agent));
    const task = Math.max(0, Math.min(budget.per_task_usd, day, month));
    return { task, day, month };
  }

  listSpend(agent: string): SpendRow[] {
    return this.db
      .prepare('SELECT * FROM spend WHERE agent = ? ORDER BY ts ASC, id ASC')
      .all(agent) as SpendRow[];
  }

  /**
   * Every spend row across every agent, oldest first. What `aziz cost`
   * aggregates from when no `--agent` filter narrows it to one agent's own
   * {@link listSpend}.
   */
  listAllSpend(): SpendRow[] {
    return this.db.prepare('SELECT * FROM spend ORDER BY ts ASC, id ASC').all() as SpendRow[];
  }

  // -------------------------------------------------------------------------
  // Versioned config
  // -------------------------------------------------------------------------

  /**
   * Append a validated `agent.yaml` revision. The YAML is parsed with
   * `parseAgentConfig` FIRST: an unparseable or schema-invalid document never
   * enters the history, so any stored revision is safe to roll back to.
   *
   * Applying a revision (rewriting `agent.yaml` on disk) is NOT done here —
   * `aziz rollback` owns that side effect (revision 2, §2). This method only
   * makes the data available.
   */
  async reviseConfig(
    actor: Actor,
    agentName: string,
    yamlText: string,
    author: string,
    comment: string,
  ): Promise<RevisionMeta> {
    await this.authorize(actor, 'config.revise', { agent: agentName });
    try {
      parseAgentConfig(yamlText);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new CompanyValidationError(`refusing to store an invalid agent.yaml: ${message}`, {
        cause: error,
      });
    }
    const meta: RevisionMeta = {
      id: newId('rev'),
      agent: requireNonEmpty(agentName, 'revision agent'),
      ts: this.nowIso(),
      author: requireNonEmpty(author, 'revision author'),
      comment,
    };
    this.db
      .prepare(
        'INSERT INTO revisions (id, agent, ts, author, yaml, comment) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(meta.id, meta.agent, meta.ts, meta.author, yamlText, meta.comment);
    // The YAML body itself never reaches the journal: identity + intent only.
    await this.emit(actor, 'company.config.revised', {
      agent: meta.agent,
      revision: meta.id,
      author: meta.author,
      comment: meta.comment,
    });
    return meta;
  }

  /** Revisions for an agent, newest first, without their YAML bodies. */
  listRevisions(agentName: string): RevisionMeta[] {
    return this.db
      .prepare(
        'SELECT id, agent, ts, author, comment FROM revisions WHERE agent = ? ORDER BY ts DESC, id DESC',
      )
      .all(agentName) as RevisionMeta[];
  }

  /** A single revision, YAML included, or `null`. */
  getRevision(revisionId: string): Revision | null {
    return (
      (this.db.prepare('SELECT * FROM revisions WHERE id = ?').get(revisionId) as
        Revision | undefined) ?? null
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private nowIso(): string {
    return this.now().toISOString();
  }

  private insertNote(taskId: string, author: string, note: string, ts: string): number {
    const result = this.db
      .prepare('INSERT INTO task_notes (task_id, author, note, ts) VALUES (?, ?, ?, ?)')
      .run(taskId, author, note, ts);
    return Number(result.lastInsertRowid);
  }

  private sumSpendSince(agent: string, since: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(usd), 0) AS total FROM spend WHERE agent = ? AND ts >= ?')
      .get(agent, since) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  /**
   * Whether `from` depends, directly or transitively, on `to`.
   *
   * Plain iterative DFS over `task_deps`, with a `seen` set that doubles as the
   * termination guard: the table is small (one row per declared edge), and a
   * graph that is ALREADY cyclic -- which only a database edited by hand could
   * be -- must still make this return rather than spin.
   */
  private dependsOn(from: string, to: string): boolean {
    const seen = new Set<string>([from]);
    const stack = [from];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      for (const next of this.listTaskDependencies(current)) {
        if (next === to) return true;
        if (seen.has(next)) continue;
        seen.add(next);
        stack.push(next);
      }
    }
    return false;
  }

  /**
   * `blockerId` has just settled: announce every dependent it was the LAST
   * unfinished dependency of.
   *
   * One `company.task.unblocked` event and one automatic note per released
   * task -- the note because the next person (or agent) opening that task
   * should read *why* it started moving without anyone touching it, and the
   * event because "the thing I was waiting for landed" is exactly the shape a
   * workflow `event:` trigger wants.
   */
  private async announceUnblocked(
    actor: Actor,
    blockerId: string,
    blockerTitle: string,
  ): Promise<void> {
    for (const dependentId of this.listTaskDependents(blockerId)) {
      if (this.blockingTasks(dependentId).length > 0) {
        continue;
      }
      const ts = this.nowIso();
      const note = `débloquée : dernière dépendance « ${blockerTitle} » terminée`;
      this.insertNote(dependentId, actor.name, note, ts);
      await this.emit(actor, 'company.task.unblocked', {
        task: dependentId,
        blocked_by: blockerId,
      });
    }
  }

  private requireGoal(goalId: string): Goal {
    const goal = this.getGoal(goalId);
    if (goal === null) {
      throw new CompanyValidationError(`unknown goal "${goalId}"`);
    }
    return goal;
  }

  private requireTask(taskId: string): Task {
    const task = this.getTask(taskId);
    if (task === null) {
      throw new CompanyValidationError(`unknown task "${taskId}"`);
    }
    return task;
  }

  private requireProject(projectId: string): Project {
    const project = this.getProject(projectId);
    if (project === null) {
      throw new CompanyValidationError(`unknown project "${projectId}"`);
    }
    return project;
  }

  /**
   * One cascade hop from {@link cancelGoal}: cancel one project (CAS-guarded;
   * silently skipped if it raced to a terminal status already), journal it
   * as a cascade, then cascade further down to its own tasks.
   */
  private async cascadeCancelProject(
    actor: Actor,
    project: Project,
    parentLabel: string,
  ): Promise<void> {
    const ts = this.nowIso();
    const result = this.db
      .prepare('UPDATE projects SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run('cancelled', ts, project.id, project.status);
    if (result.changes === 0) {
      return;
    }
    const reason = `annulé avec ${parentLabel}`;
    await this.emit(actor, 'company.project.cancelled', {
      project: project.id,
      from: project.status,
      reason,
      cascaded: true,
    });
    await this.cascadeCancelTasksOfProject(actor, project.id, parentLabel);
  }

  /**
   * Cancel every non-terminal task under `projectId` as a cascade, leaving
   * both a journal event and a note on each task explaining why it moved --
   * shared by {@link cancelProject} (direct) and {@link cascadeCancelProject}
   * (via a cancelled goal).
   */
  private async cascadeCancelTasksOfProject(
    actor: Actor,
    projectId: string,
    parentLabel: string,
  ): Promise<void> {
    const openTasks = this.db
      .prepare("SELECT * FROM tasks WHERE project_id = ? AND status NOT IN ('done', 'cancelled')")
      .all(projectId) as Task[];
    for (const task of openTasks) {
      const ts = this.nowIso();
      const result = this.db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run('cancelled', ts, task.id, task.status);
      if (result.changes === 0) {
        continue;
      }
      const note = `annulé avec ${parentLabel}`;
      this.insertNote(task.id, actor.name, note, ts);
      await this.emit(actor, 'company.task.cancelled', {
        task: task.id,
        from: task.status,
        reason: note,
        cascaded: true,
      });
      // A cascade settles this task exactly as `cancelTask` would, and a
      // dependent waiting on it -- possibly in ANOTHER project, which is why
      // this cannot be skipped as "the whole project is going away" -- is
      // released here and told so.
      await this.announceUnblocked(actor, task.id, task.title);
    }
  }

  /**
   * Access control (revision 2, §2). Humans pass. An agent passes only for
   * `task.status` / `task.note` on a task assigned to itself, and for
   * `task.create` when {@link CompanyOptions.allowAgentTaskCreate} is on AND
   * the new task is for itself (or nobody) at a priority no higher than
   * {@link AGENT_MAX_TASK_PRIORITY}.
   * Every refusal is journaled as `company.access.denied` before it throws,
   * so an agent probing the boundary leaves evidence behind.
   */
  private async authorize(
    actor: Actor,
    action: string,
    context?: { taskId?: string; assignee?: string | null; agent?: string; priority?: number },
  ): Promise<void> {
    if (actor.kind === 'human') {
      return;
    }
    let reason: string | null = null;
    if (action === 'task.status' || action === 'task.note') {
      if (context?.assignee !== actor.name) {
        reason = 'agents may only act on tasks assigned to them';
      }
    } else if (action === 'task.create') {
      if (!this.allowAgentTaskCreate) {
        reason = 'agent task creation is disabled for this company';
      } else if (
        context?.assignee !== undefined &&
        context.assignee !== null &&
        context.assignee !== actor.name
      ) {
        // Creating work for oneself is allowed (rev. 2 §2). Creating work for
        // a COLLEAGUE is task assignment with an extra step, and assignment is
        // a human decision — otherwise an agent routes around `task.assign` by
        // creating the task pre-assigned.
        reason = 'agents may only create tasks assigned to themselves or to nobody';
      } else if (context?.priority !== undefined && context.priority > AGENT_MAX_TASK_PRIORITY) {
        // Priority is what `selectCandidate` sorts on: an agent that could set
        // it arbitrarily would put its own work ahead of everything a human
        // queued, permanently.
        reason =
          `agents may not create tasks above priority ${String(AGENT_MAX_TASK_PRIORITY)} ` +
          `(requested ${String(context.priority)})`;
      }
    } else {
      reason = 'agents may only update the status of their own tasks';
    }
    if (reason === null) {
      return;
    }
    await this.emit(actor, 'company.access.denied', {
      actor: actor.name,
      actorKind: actor.kind,
      action,
      reason,
      ...(context?.taskId !== undefined ? { task: context.taskId } : {}),
      ...(context?.agent !== undefined ? { target: context.agent } : {}),
    });
    throw new CompanyAccessError(actor, action, reason);
  }

  private async emit(actor: Actor, type: string, data: Record<string, unknown>): Promise<void> {
    await this.journal.append({
      ts: this.nowIso(),
      agent: actor.name,
      type,
      data,
    });
  }
}
