/**
 * The public types of the company OS: actors, statuses, rows, errors and the
 * engine's options. Split out of `company.ts` (ADR-0019, plan M6) with no
 * change; `@aziz/company` still exports them from the same entry.
 */

import type { EventJournal } from '@aziz/core';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Who performs a mutation. Humans may do anything; agents are constrained. */
export interface Actor {
  name: string;
  kind: 'human' | 'agent';
}

/**
 * Lifecycle shared by goals and projects. `cancelled` is a terminal status
 * reachable from any non-terminal status (humans only) -- see
 * {@link Company.cancelGoal} / {@link Company.cancelProject}. There is no
 * physical deletion anywhere in this engine: the event journal is
 * append-only, and "delete" from a dashboard operator's point of view IS
 * `cancelled`.
 */
export type GoalStatus = 'active' | 'done' | 'abandoned' | 'cancelled';

/**
 * Task lifecycle (phase 3, decision 1). `cancelled` is a terminal status
 * reachable from any non-terminal status (humans only) -- see
 * {@link Company.cancelTask}.
 */
export type TaskStatus =
  'backlog' | 'ready' | 'in_progress' | 'review' | 'done' | 'blocked' | 'cancelled';

export interface Goal {
  id: string;
  title: string;
  why: string;
  status: GoalStatus;
  created_at: string;
  updated_at: string;
}

export interface Project {
  id: string;
  goal_id: string;
  title: string;
  status: GoalStatus;
  created_at: string;
  updated_at: string;
}

export interface Task {
  id: string;
  project_id: string;
  title: string;
  description: string;
  assignee: string | null;
  status: TaskStatus;
  priority: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  /**
   * When the work is due, ISO-8601 UTC, or `null` (no deadline -- the default
   * and still the common case). Lot « Tâches ++ » §1.
   */
  due_at: string | null;
  /**
   * When `task.overdue` was journaled for THIS deadline, or `null`.
   *
   * The supervisor is the only writer ({@link Company.markTaskOverdue}), and
   * {@link Company.setTaskDueAt} clears it: a deadline that moves is a new
   * deadline, and it earns its own single event when it is missed in turn.
   */
  overdue_at: string | null;
}

/** One `blocked_by` edge: `task_id` cannot start until `blocked_by` is finished. */
export interface TaskDependency {
  task_id: string;
  blocked_by: string;
  created_at: string;
}

export interface TaskNote {
  id: number;
  task_id: string;
  author: string;
  note: string;
  ts: string;
}

export interface Member {
  name: string;
  role: string;
  kind: 'agent' | 'human';
  manager: string | null;
  created_at: string;
}

/** Per-agent budget caps, in US dollars. */
export interface Budget {
  agent: string;
  per_task_usd: number;
  per_day_usd: number;
  per_month_usd: number;
  updated_at: string;
}

export interface SpendRow {
  id: number;
  agent: string;
  ts: string;
  usd: number;
  task_id: string | null;
}

/** A stored `agent.yaml` revision, without its YAML body. */
export interface RevisionMeta {
  id: string;
  agent: string;
  ts: string;
  author: string;
  comment: string;
}

/** A stored `agent.yaml` revision, YAML body included. */
export interface Revision extends RevisionMeta {
  yaml: string;
}

/** What {@link Company.taskAncestry} hands to a prompt builder. */
export interface TaskAncestry {
  goal: { title: string; why: string };
  project: { title: string };
  task: Task;
}

/** Remaining budget, clamped at zero, for the three enforcement windows. */
export interface RemainingBudget {
  task: number;
  day: number;
  month: number;
}

/** Invalid input, or a reference to something that does not exist. */
export class CompanyValidationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CompanyValidationError';
  }
}

/** An actor attempted a mutation its kind is not allowed to perform. */
export class CompanyAccessError extends Error {
  /** The logical action that was refused, e.g. `budget.set`. */
  readonly action: string;
  /** The actor that was refused. */
  readonly actor: Actor;

  constructor(actor: Actor, action: string, reason: string) {
    super(`${actor.kind} "${actor.name}" may not perform ${action}: ${reason}`);
    this.name = 'CompanyAccessError';
    this.action = action;
    this.actor = actor;
  }
}

/**
 * A status transition was read against a value that another connection had
 * already changed by the time the `UPDATE` ran. The caller read a stale
 * status; retry against the current one.
 */
export class CompanyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompanyConflictError';
  }
}

export interface CompanyOptions {
  /** Path to `company.sqlite`, or `':memory:'`. Missing tables are created. */
  dbPath: string;
  /** Immutable journal; every mutation writes exactly one event to it. */
  journal: EventJournal;
  /**
   * Whether an agent may create a task in an existing project. Default `true`
   * (revision 2, §2 — creating work is allowed, re-planning it is not).
   */
  allowAgentTaskCreate?: boolean;
  /**
   * Clock, injected so budget windows can be exercised across day/month
   * boundaries without faking a module. Defaults to `() => new Date()`.
   */
  now?: () => Date;
}
