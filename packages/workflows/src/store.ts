/**
 * `$AZIZ_HOME/workflows.sqlite` — runs, step runs, waits, idempotency keys
 * and accumulated cost (plan §3).
 *
 * Same durability posture as `company.sqlite` and `memory.sqlite`: real
 * `node:sqlite`, WAL plus a busy timeout through the shared
 * {@link applySqlitePragmas} (incident 2026-09-07), `synchronous = FULL` so a
 * crash cannot lose an acknowledged transition, and an idempotent migration
 * so an existing file opens and keeps its rows.
 *
 * Two rules the whole engine leans on:
 *
 * - **Every status change is a compare-and-set.** {@link WorkflowStore.transition}
 *   updates `WHERE status = <the status the caller read>`, and raises
 *   {@link WorkflowConflictError} when zero rows change. A supervisor that
 *   restarted while a tick was in flight cannot overwrite the newer status
 *   with the one it read a second before.
 * - **A restart is a first-class event.** {@link WorkflowStore.resumeAfterRestart}
 *   is what closes the gap between "the process died" and "the row still says
 *   running": a `running` step with no live owner goes back to `ready` and is
 *   reported, so the caller journals it rather than discovering it by having
 *   a step that never finishes.
 */

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { applySqlitePragmas } from '@aziz/core';

import type { RunStatus, StepRunStatus } from './state.js';

/** A CAS that lost: the row was not in the status the caller read. */
export class WorkflowConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowConflictError';
  }
}

/** Invalid input, or a reference to something that does not exist. */
export class WorkflowStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowStoreError';
  }
}

/** How a run was started. */
export type RunTriggerKind = 'cron' | 'event' | 'manual';

/** One persisted run. */
export interface WorkflowRun {
  id: string;
  workflow: string;
  version: number;
  status: RunStatus;
  trigger_kind: RunTriggerKind;
  /** JSON payload of the trigger (event body, scheduled instant, actor). */
  trigger_payload: string;
  cost_usd: number;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/** One persisted step run. */
export interface WorkflowStepRun {
  run_id: string;
  step_id: string;
  attempt: number;
  status: StepRunStatus;
  /** The process that claimed this step, or `null` when nobody holds it. */
  owner: string | null;
  output: string | null;
  error: string | null;
  cost_usd: number;
  created_at: string;
  updated_at: string;
}

/** A run/step pair parked until something happens. */
export interface WorkflowWait {
  id: number;
  run_id: string;
  step_id: string;
  kind: 'event' | 'until';
  event: string | null;
  /** JSON object of equality filters on the event payload. */
  filters: string | null;
  /** ISO-8601 instant, for a `until` wait. */
  until: string | null;
  created_at: string;
  resolved_at: string | null;
}

/** What one restart repaired. */
export interface ResumeReport {
  /** `run_id/step_id` pairs moved from `running` back to `ready`. */
  readonly steps: readonly { run_id: string; step_id: string }[];
}

export interface CreateRunInput {
  workflow: string;
  version: number;
  trigger: { kind: RunTriggerKind; payload?: unknown };
  /** From the definition's `limits`. */
  concurrency: number;
  on_concurrent: 'queue' | 'skip';
}

/**
 * The outcome of {@link WorkflowStore.createRun}: either a run (possibly
 * `queued` behind others) or an explicit refusal, never a silent one.
 */
export type CreateRunResult =
  | { readonly created: true; readonly run: WorkflowRun }
  | { readonly created: false; readonly reason: 'concurrency' | 'queue_full' };

/**
 * How many runs of ONE workflow may sit `queued` at the same time (threat
 * model M8).
 *
 * `'queued'` is not an ACTIVE status, `on_concurrent` defaults to `queue`, and
 * nothing purged the queue: a workflow on `cron: '* * * * *'` whose runs block
 * on an approval stacked one row a minute, for ever, and every one of them
 * would eventually run. Ten is a backlog an operator can still reason about;
 * past that, the schedule is not late, it is broken, and creating the
 * eleventh row helps nobody.
 */
export const MAX_QUEUED_RUNS = 10;

/**
 * How long a FINISHED run is kept (threat model M8). Ninety days covers a
 * quarter's worth of "what did this workflow do in March"; the audit journal
 * keeps the narrative for longer, and it rotates on its own.
 */
export const RUN_RETENTION_DAYS = 90;

export interface WorkflowStoreOptions {
  /** Path to `workflows.sqlite`, or `':memory:'`. Missing tables are created. */
  dbPath: string;
  /** Clock, injected so tests can exercise ordering without sleeping. */
  now?: () => Date;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id              TEXT PRIMARY KEY,
  workflow        TEXT NOT NULL,
  version         INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (
                    status IN (
                      'queued', 'pending', 'running', 'waiting_approval', 'waiting_event',
                      'waiting_agent', 'suspended', 'succeeded', 'failed', 'cancelled', 'blocked'
                    )
                  ),
  trigger_kind    TEXT NOT NULL CHECK (trigger_kind IN ('cron', 'event', 'manual')),
  trigger_payload TEXT NOT NULL,
  cost_usd        REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  error           TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE INDEX IF NOT EXISTS runs_workflow_idx ON runs (workflow, created_at);
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs (status);

CREATE TABLE IF NOT EXISTS step_runs (
  run_id     TEXT NOT NULL REFERENCES runs (id),
  step_id    TEXT NOT NULL,
  attempt    INTEGER NOT NULL DEFAULT 1,
  status     TEXT NOT NULL CHECK (
               status IN (
                 'pending', 'ready', 'running', 'waiting',
                 'succeeded', 'failed', 'skipped', 'cancelled'
               )
             ),
  owner      TEXT,
  output     TEXT,
  error      TEXT,
  cost_usd   REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, step_id)
);

CREATE TABLE IF NOT EXISTS waits (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL REFERENCES runs (id),
  step_id     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('event', 'until')),
  event       TEXT,
  filters     TEXT,
  until       TEXT,
  created_at  TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS waits_open_idx ON waits (resolved_at, kind);

CREATE TABLE IF NOT EXISTS idempotency (
  run_id     TEXT NOT NULL REFERENCES runs (id),
  step_id    TEXT NOT NULL,
  attempt    INTEGER NOT NULL,
  dedupe_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, step_id, attempt)
);

-- Lot 2. The engine's own durable scratchpad: the last instant each cron
-- trigger was evaluated at (so a supervisor that was down knows what it
-- missed), the journal cursors of the event bus, and the accumulated
-- suspension of a run (so a rate-limited agent does not burn its timeout).
-- A key/value table rather than a column per concern: every one of these is
-- a single opaque string the engine owns end to end, and none of them is
-- ever queried by anything but its exact key.
CREATE TABLE IF NOT EXISTS engine_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

/** Run statuses that count against `limits.concurrency`. */
const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'pending',
  'running',
  'waiting_approval',
  'waiting_event',
  'waiting_agent',
  'suspended',
];

function newRunId(): string {
  return `wfr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Persistent state for every workflow run on this machine. */
export class WorkflowStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: WorkflowStoreOptions) {
    this.now = options.now ?? ((): Date => new Date());
    this.db = new DatabaseSync(options.dbPath);
    applySqlitePragmas(this.db, { dbPath: options.dbPath });
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec('PRAGMA foreign_keys = ON');
    // Idempotent by construction: every statement is CREATE ... IF NOT
    // EXISTS, so opening an existing file adds nothing and loses nothing.
    this.db.exec(SCHEMA);
  }

  /** Close the underlying connection. */
  close(): void {
    this.db.close();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  /**
   * Start a run, honouring `limits.concurrency` / `limits.on_concurrent`.
   *
   * At capacity: `on_concurrent: 'skip'` refuses (and says so, so the caller
   * can journal a real "skipped, N already running" rather than a silence);
   * `'queue'` creates the run in `queued`, which the engine picks up when a
   * slot frees.
   */
  createRun(input: CreateRunInput): CreateRunResult {
    if (!Number.isInteger(input.concurrency) || input.concurrency < 1) {
      throw new WorkflowStoreError(
        `concurrency invalide : ${String(input.concurrency)} (attendu un entier >= 1)`,
      );
    }
    const active = this.countActiveRuns(input.workflow);
    if (active >= input.concurrency && input.on_concurrent === 'skip') {
      return { created: false, reason: 'concurrency' };
    }
    // Threat model M8: a queue is a buffer, not a landfill. Refusing here is
    // the same shape as refusing on concurrency, so the caller journals it
    // the same way and an operator sees it on the run list.
    if (active >= input.concurrency && this.countQueuedRuns(input.workflow) >= MAX_QUEUED_RUNS) {
      return { created: false, reason: 'queue_full' };
    }
    const ts = this.nowIso();
    const run: WorkflowRun = {
      id: newRunId(),
      workflow: input.workflow,
      version: input.version,
      status: active >= input.concurrency ? 'queued' : 'pending',
      trigger_kind: input.trigger.kind,
      trigger_payload: JSON.stringify(input.trigger.payload ?? {}),
      cost_usd: 0,
      error: null,
      created_at: ts,
      updated_at: ts,
      finished_at: null,
    };
    this.db
      .prepare(
        `INSERT INTO runs
           (id, workflow, version, status, trigger_kind, trigger_payload, cost_usd, error,
            created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, NULL)`,
      )
      .run(
        run.id,
        run.workflow,
        run.version,
        run.status,
        run.trigger_kind,
        run.trigger_payload,
        run.created_at,
        run.updated_at,
      );
    return { created: true, run };
  }

  /** How many runs of `workflow` currently occupy a concurrency slot. */
  countActiveRuns(workflow: string): number {
    const placeholders = ACTIVE_RUN_STATUSES.map(() => '?').join(', ');
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM runs WHERE workflow = ? AND status IN (${placeholders})`)
      .get(workflow, ...ACTIVE_RUN_STATUSES) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** How many runs of `workflow` are waiting for a slot. */
  countQueuedRuns(workflow: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM runs WHERE workflow = ? AND status = 'queued'")
      .get(workflow) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /**
   * Delete finished runs older than `days` (threat model M8), and everything
   * hanging off them.
   *
   * Only TERMINAL runs, and only by `finished_at`: a run still waiting on a
   * human for four months is not garbage, it is a decision nobody made. The
   * child rows go first because `step_runs` references `runs`.
   *
   * @returns how many run rows were removed.
   */
  purgeFinishedRuns(days: number = RUN_RETENTION_DAYS): number {
    const cutoff = new Date(this.now().getTime() - days * 24 * 60 * 60 * 1000).toISOString();
    const stale = this.db
      .prepare('SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ?')
      .all(cutoff) as { id: string }[];
    if (stale.length === 0) return 0;
    for (const { id } of stale) {
      this.db.prepare('DELETE FROM step_runs WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM waits WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM idempotency WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
    }
    return stale.length;
  }

  /** One run, or `null`. */
  getRun(runId: string): WorkflowRun | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as
      WorkflowRun | undefined;
    return row ?? null;
  }

  /** Runs, newest first. */
  listRuns(filter: { workflow?: string; status?: RunStatus; limit?: number } = {}): WorkflowRun[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.workflow !== undefined) {
      clauses.push('workflow = ?');
      params.push(filter.workflow);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit ?? 50;
    return this.db
      .prepare(`SELECT * FROM runs ${where} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, limit) as WorkflowRun[];
  }

  /**
   * Move a run from `from` to `to`, only if it is still in `from`.
   *
   * The caller is expected to have checked the transition against
   * `state.ts` — this method enforces *concurrency*, not legality: the two
   * are different failures and conflating them would hide a real race behind
   * a "forbidden transition" message.
   *
   * @throws {WorkflowConflictError} when the run is no longer in `from`.
   */
  transition(
    runId: string,
    from: RunStatus,
    to: RunStatus,
    patch: { error?: string | null; finished?: boolean } = {},
  ): WorkflowRun {
    const ts = this.nowIso();
    const finishedAt = patch.finished === true ? ts : null;
    const result = this.db
      .prepare(
        `UPDATE runs
            SET status = ?, updated_at = ?,
                error = COALESCE(?, error),
                finished_at = COALESCE(?, finished_at)
          WHERE id = ? AND status = ?`,
      )
      .run(to, ts, patch.error ?? null, finishedAt, runId, from);
    if (result.changes === 0) {
      throw new WorkflowConflictError(
        `run "${runId}" n'est plus dans l'état "${from}" (transition concurrente)`,
      );
    }
    const run = this.getRun(runId);
    if (run === null) {
      throw new WorkflowStoreError(`run "${runId}" introuvable après transition`);
    }
    return run;
  }

  // -------------------------------------------------------------------------
  // Step runs
  // -------------------------------------------------------------------------

  /** Create the `pending` step rows of a run. Idempotent: existing rows are kept. */
  createStepRuns(runId: string, stepIds: readonly string[]): void {
    if (this.getRun(runId) === null) {
      throw new WorkflowStoreError(`run "${runId}" introuvable`);
    }
    const ts = this.nowIso();
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO step_runs
         (run_id, step_id, attempt, status, owner, output, error, cost_usd, created_at, updated_at)
       VALUES (?, ?, 1, 'pending', NULL, NULL, NULL, 0, ?, ?)`,
    );
    for (const stepId of stepIds) {
      insert.run(runId, stepId, ts, ts);
    }
  }

  /** Every step row of a run, in insertion order. */
  listStepRuns(runId: string): WorkflowStepRun[] {
    return this.db
      .prepare('SELECT * FROM step_runs WHERE run_id = ? ORDER BY rowid')
      .all(runId) as WorkflowStepRun[];
  }

  /** One step row, or `null`. */
  getStepRun(runId: string, stepId: string): WorkflowStepRun | null {
    const row = this.db
      .prepare('SELECT * FROM step_runs WHERE run_id = ? AND step_id = ?')
      .get(runId, stepId) as WorkflowStepRun | undefined;
    return row ?? null;
  }

  /**
   * Move one step from `from` to `to`, only if it is still in `from`.
   *
   * @throws {WorkflowConflictError} when the step is no longer in `from`.
   */
  transitionStep(
    runId: string,
    stepId: string,
    from: StepRunStatus,
    to: StepRunStatus,
    patch: { owner?: string | null; output?: string | null; error?: string | null } = {},
  ): WorkflowStepRun {
    const ts = this.nowIso();
    const result = this.db
      .prepare(
        `UPDATE step_runs
            SET status = ?, updated_at = ?, owner = ?,
                output = COALESCE(?, output),
                error = COALESCE(?, error)
          WHERE run_id = ? AND step_id = ? AND status = ?`,
      )
      .run(
        to,
        ts,
        patch.owner ?? null,
        patch.output ?? null,
        patch.error ?? null,
        runId,
        stepId,
        from,
      );
    if (result.changes === 0) {
      throw new WorkflowConflictError(
        `étape "${stepId}" du run "${runId}" n'est plus dans l'état "${from}" (transition concurrente)`,
      );
    }
    const step = this.getStepRun(runId, stepId);
    if (step === null) {
      throw new WorkflowStoreError(`étape "${stepId}" introuvable après transition`);
    }
    return step;
  }

  /** Bump the attempt counter of a step (an `on_failure: retry` re-run). */
  bumpAttempt(runId: string, stepId: string): number {
    const ts = this.nowIso();
    const result = this.db
      .prepare(
        'UPDATE step_runs SET attempt = attempt + 1, updated_at = ? WHERE run_id = ? AND step_id = ?',
      )
      .run(ts, runId, stepId);
    if (result.changes === 0) {
      throw new WorkflowStoreError(`étape "${stepId}" du run "${runId}" introuvable`);
    }
    return this.getStepRun(runId, stepId)?.attempt ?? 0;
  }

  // -------------------------------------------------------------------------
  // Cost
  // -------------------------------------------------------------------------

  /**
   * Add `usd` to a step's cost AND to its run's total, in one transaction —
   * the run total is what `limits.budget_usd` is checked against, so it must
   * never be able to lag behind the sum of its steps.
   */
  recordStepCost(runId: string, stepId: string, usd: number): number {
    if (!Number.isFinite(usd) || usd < 0) {
      throw new WorkflowStoreError(`coût invalide : ${String(usd)} (attendu un nombre fini >= 0)`);
    }
    const ts = this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stepResult = this.db
        .prepare(
          'UPDATE step_runs SET cost_usd = cost_usd + ?, updated_at = ? WHERE run_id = ? AND step_id = ?',
        )
        .run(usd, ts, runId, stepId);
      if (stepResult.changes === 0) {
        throw new WorkflowStoreError(`étape "${stepId}" du run "${runId}" introuvable`);
      }
      this.db
        .prepare('UPDATE runs SET cost_usd = cost_usd + ?, updated_at = ? WHERE id = ?')
        .run(usd, ts, runId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.getRun(runId)?.cost_usd ?? 0;
  }

  // -------------------------------------------------------------------------
  // Waits
  // -------------------------------------------------------------------------

  /** Park a step on an event, or until an instant. */
  addWait(input: {
    runId: string;
    stepId: string;
    event?: { name: string; filters?: Record<string, string> };
    until?: Date;
  }): WorkflowWait {
    if ((input.event === undefined) === (input.until === undefined)) {
      throw new WorkflowStoreError('une attente doit porter soit "event", soit "until"');
    }
    const ts = this.nowIso();
    const kind = input.event !== undefined ? 'event' : 'until';
    this.db
      .prepare(
        `INSERT INTO waits (run_id, step_id, kind, event, filters, until, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        input.runId,
        input.stepId,
        kind,
        input.event?.name ?? null,
        input.event?.filters === undefined ? null : JSON.stringify(input.event.filters),
        input.until?.toISOString() ?? null,
        ts,
      );
    const row = this.db.prepare('SELECT * FROM waits WHERE rowid = last_insert_rowid()').get() as
      WorkflowWait | undefined;
    if (row === undefined) {
      throw new WorkflowStoreError('attente non enregistrée');
    }
    return row;
  }

  /** Every wait nobody has resolved yet, oldest first. */
  openWaits(filter: { runId?: string } = {}): WorkflowWait[] {
    if (filter.runId !== undefined) {
      return this.db
        .prepare('SELECT * FROM waits WHERE resolved_at IS NULL AND run_id = ? ORDER BY id')
        .all(filter.runId) as WorkflowWait[];
    }
    return this.db
      .prepare('SELECT * FROM waits WHERE resolved_at IS NULL ORDER BY id')
      .all() as WorkflowWait[];
  }

  /** Mark a wait resolved. Returns `false` when it was already resolved. */
  resolveWait(waitId: number): boolean {
    const result = this.db
      .prepare('UPDATE waits SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL')
      .run(this.nowIso(), waitId);
    return result.changes > 0;
  }

  // -------------------------------------------------------------------------
  // Idempotency
  // -------------------------------------------------------------------------

  /**
   * Record (or read back) the dedupe key of one attempt (plan §3, decision 3).
   *
   * The key is written ONCE per `run_id/step_id/attempt`: calling this again
   * after a restart returns the key already stored, which is precisely what
   * makes "re-enqueue the same system message" a no-op on the agent's side
   * instead of a duplicate task.
   */
  claimIdempotencyKey(runId: string, stepId: string, attempt: number, dedupeKey: string): string {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency (run_id, step_id, attempt, dedupe_key, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, stepId, attempt, dedupeKey, this.nowIso());
    const row = this.db
      .prepare(
        'SELECT dedupe_key FROM idempotency WHERE run_id = ? AND step_id = ? AND attempt = ?',
      )
      .get(runId, stepId, attempt) as { dedupe_key: string } | undefined;
    return row?.dedupe_key ?? dedupeKey;
  }

  // -------------------------------------------------------------------------
  // Engine state (lot 2)
  // -------------------------------------------------------------------------

  /** One engine scratchpad value, or `null` when it was never written. */
  getState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM engine_state WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Write (or replace) one engine scratchpad value. */
  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO engine_state (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.nowIso());
  }

  /**
   * Replace a run's total cost with the figure the ledger actually holds.
   *
   * {@link recordStepCost} accumulates what the engine *observed* per step;
   * this is what the engine writes back once it has asked the real ledger
   * what this run spent (plan §3, decision 5: the budget is checked against
   * the ledger, not against an estimate). The two never disagree for long,
   * and when they do, the ledger wins.
   */
  setRunCost(runId: string, usd: number): void {
    if (!Number.isFinite(usd) || usd < 0) {
      throw new WorkflowStoreError(`coût invalide : ${String(usd)} (attendu un nombre fini >= 0)`);
    }
    this.db
      .prepare('UPDATE runs SET cost_usd = ?, updated_at = ? WHERE id = ?')
      .run(usd, this.nowIso(), runId);
  }

  /**
   * Reopen one failed step of a failed run for a fresh attempt
   * (`aziz workflow retry`).
   *
   * This is deliberately NOT a `state.ts` transition: `failed` is terminal
   * there, and it must stay terminal, because the automatic machine must
   * never be able to resurrect a run on its own. A human (or an operator
   * through the dashboard) asking for a retry is a different act, and it is
   * the only thing that may move a run out of `failed`. The step gets a new
   * `attempt`, which gives it a new idempotency key — a retried Company task
   * is a NEW task, not a second write to the old one.
   *
   * Steps the failure cancelled go back to `pending` so the tail of the
   * graph can run again once the retried step succeeds.
   *
   * @throws {WorkflowStoreError} when the run or step does not exist, or is
   *   not in a state a retry applies to.
   */
  retryStep(runId: string, stepId: string): { attempt: number } {
    const run = this.getRun(runId);
    if (run === null) {
      throw new WorkflowStoreError(`run "${runId}" introuvable`);
    }
    if (run.status !== 'failed') {
      throw new WorkflowStoreError(
        `run "${runId}" est "${run.status}" : seule une étape d'un run "failed" peut être relancée`,
      );
    }
    const step = this.getStepRun(runId, stepId);
    if (step === null) {
      throw new WorkflowStoreError(`étape "${stepId}" du run "${runId}" introuvable`);
    }
    if (step.status !== 'failed') {
      throw new WorkflowStoreError(
        `étape "${stepId}" est "${step.status}" : seule une étape "failed" peut être relancée`,
      );
    }
    const ts = this.nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `UPDATE step_runs
              SET status = 'ready', attempt = attempt + 1, owner = NULL, error = NULL,
                  updated_at = ?
            WHERE run_id = ? AND step_id = ?`,
        )
        .run(ts, runId, stepId);
      this.db
        .prepare(
          `UPDATE step_runs SET status = 'pending', owner = NULL, updated_at = ?
            WHERE run_id = ? AND status = 'cancelled'`,
        )
        .run(ts, runId);
      this.db
        .prepare(
          `UPDATE runs SET status = 'running', error = NULL, finished_at = NULL, updated_at = ?
            WHERE id = ? AND status = 'failed'`,
        )
        .run(ts, runId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { attempt: this.getStepRun(runId, stepId)?.attempt ?? step.attempt + 1 };
  }

  // -------------------------------------------------------------------------
  // Restart
  // -------------------------------------------------------------------------

  /**
   * Repair the state a killed supervisor left behind.
   *
   * A step in `running` is a claim by a process; if that process is gone, the
   * claim is a lie and nothing will ever finish it. `owner` is how "gone" is
   * decided: the caller passes the ids that are still alive (usually just its
   * own), and every `running` step owned by anyone else — or by nobody —
   * goes back to `ready` so the engine picks it up again. Idempotency keys
   * are what make that safe: re-running a step re-uses the key its previous
   * attempt claimed.
   *
   * @param aliveOwners Owner ids that must be left alone. Empty means "no
   *   process holds anything", the normal case at startup.
   * @returns What was repaired, for the caller to journal.
   */
  resumeAfterRestart(aliveOwners: readonly string[] = []): ResumeReport {
    const rows = this.db
      .prepare('SELECT run_id, step_id, owner FROM step_runs WHERE status = ?')
      .all('running') as { run_id: string; step_id: string; owner: string | null }[];
    const alive = new Set(aliveOwners);
    const repaired: { run_id: string; step_id: string }[] = [];
    const ts = this.nowIso();
    const update = this.db.prepare(
      `UPDATE step_runs SET status = 'ready', owner = NULL, updated_at = ?
        WHERE run_id = ? AND step_id = ? AND status = 'running'`,
    );
    for (const row of rows) {
      if (row.owner !== null && alive.has(row.owner)) {
        continue;
      }
      if (update.run(ts, row.run_id, row.step_id).changes > 0) {
        repaired.push({ run_id: row.run_id, step_id: row.step_id });
      }
    }
    return { steps: repaired };
  }
}
