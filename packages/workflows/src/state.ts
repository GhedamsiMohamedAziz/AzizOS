/**
 * The run and step-run state machines (plan §2: « Run … StepRun … Les deux
 * sont persistés, reprennent après redémarrage »).
 *
 * Pure: no clock, no database, no I/O. `store.ts` persists what these
 * functions decide, and lot 2's engine calls them; keeping the decision here
 * is what lets every forbidden transition be tested without a process.
 *
 * ## Run
 *
 * ```
 * queued ──┐
 * pending ─┴─> running ──> waiting_approval | waiting_event | waiting_agent | suspended ──> running
 *                     └──> succeeded | failed | cancelled | blocked
 * ```
 *
 * `blocked` is the budget stop (plan §3, decision 5): a run that would exceed
 * `limits.budget_usd` stops there and alerts, it never "finishes anyway". It
 * is terminal — resuming means a human raising the ceiling and starting a new
 * run, which is a decision, not a retry.
 *
 * ## StepRun
 *
 * ```
 * pending ──> ready ──> running ──> waiting ──> running
 *        └──> skipped        └──> succeeded | failed | cancelled
 * ```
 *
 * ## Why a skipped step satisfies its dependents
 *
 * When `when` is false the step is `skipped`, and every step that `needs` it
 * becomes ready anyway. The alternative — treating `skipped` as unsatisfied,
 * so the whole tail of the graph is skipped too — makes the most common
 * pattern in the plan's examples impossible to write: `branch`/`when` exists
 * precisely so that an OPTIONAL step (post a Slack message, open a `fix-ci`
 * task) can be declared inline without amputating the run behind it. A step
 * that must not run when its predecessor was skipped says so with its own
 * `when`, which is explicit and local.
 *
 * A `failed` need satisfies its dependents only when that step declared
 * `on_failure: continue`. With `on_failure: fail` (the default) the run
 * fails, and everything still pending is cancelled.
 */

/** Where a run is. */
export type RunStatus =
  | 'queued'
  | 'pending'
  | 'running'
  | 'waiting_approval'
  | 'waiting_event'
  | 'waiting_agent'
  | 'suspended'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'blocked';

/** Where one step of a run is. */
export type StepRunStatus =
  'pending' | 'ready' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

/** A transition the state machine does not allow. */
export class WorkflowStateError extends Error {
  readonly from: string;
  readonly to: string;

  constructor(subject: 'run' | 'étape', from: string, to: string) {
    super(`transition interdite pour ${subject} : "${from}" -> "${to}"`);
    this.name = 'WorkflowStateError';
    this.from = from;
    this.to = to;
  }
}

const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ['running', 'cancelled'],
  pending: ['running', 'cancelled'],
  running: [
    'waiting_approval',
    'waiting_event',
    'waiting_agent',
    'suspended',
    'succeeded',
    'failed',
    'cancelled',
    'blocked',
  ],
  waiting_approval: ['running', 'failed', 'cancelled', 'blocked'],
  waiting_event: ['running', 'failed', 'cancelled', 'blocked'],
  waiting_agent: ['running', 'failed', 'cancelled', 'blocked'],
  suspended: ['running', 'failed', 'cancelled', 'blocked'],
  succeeded: [],
  failed: [],
  cancelled: [],
  blocked: [],
};

const STEP_TRANSITIONS: Readonly<Record<StepRunStatus, readonly StepRunStatus[]>> = {
  pending: ['ready', 'skipped', 'cancelled'],
  ready: ['running', 'skipped', 'cancelled'],
  running: ['waiting', 'succeeded', 'failed', 'cancelled'],
  // `ready` again is the retry path: `on_failure: retry` puts a waiting step
  // back in the queue rather than restarting it in place.
  waiting: ['running', 'ready', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  skipped: [],
  cancelled: [],
};

/** Statuses from which nothing more happens. */
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
];

/** Step statuses from which nothing more happens. */
export const TERMINAL_STEP_STATUSES: readonly StepRunStatus[] = [
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
];

/** Whether a run may move from `from` to `to`. */
export function canTransitionRun(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

/** Whether a step run may move from `from` to `to`. */
export function canTransitionStep(from: StepRunStatus, to: StepRunStatus): boolean {
  return STEP_TRANSITIONS[from].includes(to);
}

/** @throws {WorkflowStateError} when the run transition is not allowed. */
export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  if (!canTransitionRun(from, to)) {
    throw new WorkflowStateError('run', from, to);
  }
}

/** @throws {WorkflowStateError} when the step transition is not allowed. */
export function assertStepTransition(from: StepRunStatus, to: StepRunStatus): void {
  if (!canTransitionStep(from, to)) {
    throw new WorkflowStateError('étape', from, to);
  }
}

/** One step, as `advance` needs to see it. */
export interface StepSnapshot {
  readonly id: string;
  readonly status: StepRunStatus;
  readonly needs: readonly string[];
  /** The step's declared `on_failure`; only `continue` lets dependents proceed. */
  readonly onFailure: 'fail' | 'continue' | 'retry';
}

/** A run, as `advance` needs to see it. */
export interface RunSnapshot {
  readonly status: RunStatus;
  readonly steps: readonly StepSnapshot[];
}

/**
 * What happened to the run.
 *
 * `step_started` exists so the snapshot stays the single source of truth for
 * "who is running": the engine claims a step (`ready -> running`), reports
 * that here, and only then may report it finished. Letting `step_finished`
 * apply to a `ready` step would make the pure machine unable to tell an
 * orderly finish from a report about a step nobody ever claimed.
 */
export type RunEvent =
  | { readonly kind: 'start' }
  | { readonly kind: 'step_started'; readonly step: string }
  | {
      readonly kind: 'step_finished';
      readonly step: string;
      readonly status: 'succeeded' | 'failed' | 'skipped';
    };

/** The new snapshot plus what the caller must now do. */
export interface AdvanceOutcome {
  readonly run: RunSnapshot;
  /** Step ids that just became `ready` — the engine's work list. */
  readonly ready: readonly string[];
}

/** Whether `need`'s terminal status lets a dependent proceed. */
function satisfies(need: StepSnapshot): boolean {
  if (need.status === 'succeeded' || need.status === 'skipped') {
    return true;
  }
  return need.status === 'failed' && need.onFailure === 'continue';
}

/**
 * Apply `event` to `run` and report the steps that became ready.
 *
 * `advance` decides *readiness and completion only*. It never evaluates
 * `when` (that needs the run context, which lives in the engine) and never
 * decides that a step succeeded — the caller does both and reports the result
 * back as the next `step_finished` event.
 *
 * @throws {WorkflowStateError} when the event does not apply to this run —
 *   an unknown step id, a step that already reached a terminal status, or an
 *   event on a run that is itself terminal.
 */
export function advance(run: RunSnapshot, event: RunEvent): AdvanceOutcome {
  if (TERMINAL_RUN_STATUSES.includes(run.status)) {
    throw new WorkflowStateError('run', run.status, 'running');
  }

  const byId = new Map(run.steps.map((step) => [step.id, step]));
  let steps = [...run.steps];

  if (event.kind !== 'start') {
    const current = byId.get(event.step);
    const target: StepRunStatus = event.kind === 'step_started' ? 'running' : event.status;
    if (current === undefined) {
      throw new WorkflowStateError('étape', 'inconnue', target);
    }
    assertStepTransition(current.status, target);
    steps = steps.map((step) => (step.id === event.step ? { ...step, status: target } : step));
  }

  const statusById = new Map(steps.map((step) => [step.id, step]));

  // A step that failed under `on_failure: fail` (or `retry`, once its
  // attempts are spent -- the engine only reports `failed` when it has given
  // up) ends the run. Everything still pending or ready is cancelled: it can
  // no longer produce anything a human asked for.
  const fatal = steps.find((step) => step.status === 'failed' && step.onFailure !== 'continue');
  if (fatal !== undefined) {
    const cancelled = steps.map((step) =>
      step.status === 'pending' || step.status === 'ready' || step.status === 'waiting'
        ? { ...step, status: 'cancelled' as const }
        : step,
    );
    return { run: { status: 'failed', steps: cancelled }, ready: [] };
  }

  const ready: string[] = [];
  const advanced = steps.map((step) => {
    if (step.status !== 'pending') {
      return step;
    }
    const satisfied = step.needs.every((need) => {
      const dependency = statusById.get(need);
      return dependency !== undefined && satisfies(dependency);
    });
    if (!satisfied) {
      return step;
    }
    ready.push(step.id);
    return { ...step, status: 'ready' as const };
  });

  const allTerminal = advanced.every((step) => TERMINAL_STEP_STATUSES.includes(step.status));
  const status: RunStatus = allTerminal ? 'succeeded' : 'running';
  return { run: { status, steps: advanced }, ready };
}

/**
 * Build the initial snapshot of a run from its steps' declared `needs` and
 * `on_failure`. Every step starts `pending`; call {@link advance} with
 * `{ kind: 'start' }` to get the first work list.
 */
export function initialSnapshot(
  steps: readonly {
    id: string;
    needs: readonly string[];
    on_failure: 'fail' | 'continue' | 'retry';
  }[],
): RunSnapshot {
  return {
    status: 'pending',
    steps: steps.map((step) => ({
      id: step.id,
      status: 'pending',
      needs: step.needs,
      onFailure: step.on_failure,
    })),
  };
}
