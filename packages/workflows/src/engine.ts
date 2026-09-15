/**
 * `WorkflowEngine` — the thing that actually makes a workflow happen (lot 2 of
 * `docs/plans/workflows-cron.md`).
 *
 * It runs inside `aziz watch` and nowhere else (plan §3, decision 1): a
 * workflow crosses several agents, and the supervisor is already the fleet
 * process, already under launchd, already the single writer of its own
 * journal. The hosts stay executants that know nothing about workflows.
 *
 * ## What is in this file, and what is not
 *
 * The engine holds every DECISION: when a cron trigger is due, which step is
 * ready, whether the budget still allows a dispatch, whether a run timed out,
 * whether a workflow's circuit must open. It holds no side effect: spawning
 * `aziz …`, creating a Company task, reading the ledger, appending to
 * `workflow-audit.ndjson` and raising an alert all go through
 * {@link WorkflowEnginePorts}, implemented in `packages/cli/src/workflows/`.
 *
 * That split is what lets the whole engine be exercised against a real sqlite
 * store, a real registry on disk and real ports — no mock anywhere — while
 * still being able to run a hundred ticks in a millisecond.
 *
 * ## One tick
 *
 * ```
 * 1. reload the registry when a file changed (mtime)
 * 2. first tick only: resumeAfterRestart(), then the `missed` policy
 * 3. drain the event bus: event triggers -> runs, event waits -> resumed
 * 4. cron: every occurrence since the last tick -> a run
 * 5. advance every live run: budget, timeout, waits, ready steps
 * ```
 *
 * ## Step types delivered in lot 2
 *
 * `command`, `task`, `wait` and `branch`. `ask`, `approval`, `notify` and
 * `fan_out` (which lot 1 defined as "one `ask` per element") are REFUSED at
 * execution time with a clear French message and a `workflow.step.unsupported`
 * entry in the journal — while `aziz workflow validate` keeps accepting them,
 * because a definition an operator writes today must still be the definition
 * that runs when lot 3 lands.
 */

import { nextRun as cronNextRun, missedRuns } from './cron.js';
import {
  isCronTrigger,
  isEventTrigger,
  isManualTrigger,
  type WorkflowDefinition,
  type WorkflowStep,
} from './schema.js';
import {
  advance,
  TERMINAL_RUN_STATUSES,
  type RunSnapshot,
  type RunStatus,
  type StepSnapshot,
} from './state.js';
import {
  RUN_RETENTION_DAYS,
  WorkflowConflictError,
  type CreateRunResult,
  type RunTriggerKind,
  type WorkflowRun,
  type WorkflowStore,
} from './store.js';
import { render, type TemplateContext } from './template.js';

import { createOplog, type Oplog } from '@aziz/core';

import { StepDispatcher } from './engine-dispatch.js';
import { RunGuards } from './engine-guards.js';
import type { EngineInternals } from './engine-internals.js';
import type {
  LoadedWorkflow,
  NormalisedEvent,
  WorkflowEngineOptions,
  WorkflowEnginePorts,
} from './engine-ports.js';
import {
  elapsedMs,
  LIVE_RUN_STATUSES,
  MAX_TICK_INTERVAL_MS,
  parseJsonObject,
  parseJsonValue,
  PURGE_INTERVAL_MS,
  STATE_LAST_PURGE,
  STATE_LAST_SEEN,
  templatedFieldsOf,
  eventMatchesFilters,
} from './engine-shared.js';
import { WaitPoller } from './engine-waits.js';

// The ports, the shared constants and the collaborators were split out of
// this file (ADR-0019, plan M6); the public names stay exported from here.
export * from './engine-ports.js';
export {
  CIRCUIT_FAILURE_THRESHOLD,
  eventMatchesFilters,
  MAX_TICK_INTERVAL_MS,
  NOTIFY_DEFAULT_TIMEOUT_MS,
} from './engine-shared.js';
export interface TickReport {
  readonly reloaded: boolean;
  readonly created: readonly string[];
  readonly dispatched: readonly { runId: string; stepId: string; status: string }[];
  readonly finished: readonly { runId: string; status: RunStatus }[];
}

/** One line of `aziz workflow run --dry-run`. */
export interface DryRunStep {
  readonly id: string;
  readonly type: string;
  readonly needs: readonly string[];
  /** The step's own text with every substitution that CAN be resolved already resolved. */
  readonly rendered: Readonly<Record<string, string>>;
  /** Why a field could not be rendered yet (it depends on a step that has not run). */
  readonly pending: readonly string[];
}

/** The whole plan `--dry-run` prints. */
export interface DryRunPlan {
  readonly workflow: string;
  readonly version: number;
  readonly budgetUsd: number;
  readonly steps: readonly DryRunStep[];
}

export class WorkflowEngine {
  private readonly store: WorkflowStore;
  private readonly ports: WorkflowEnginePorts;
  private readonly now: () => Date;
  private readonly owner: string;
  private readonly tickIntervalMs: number;
  private readonly log: Oplog;

  /** Name -> definition, as of the last successful registry load. */
  private registry = new Map<string, LoadedWorkflow>();
  /** `name -> mtimeMs`, the fingerprint the reload decision compares. */
  private fingerprint = new Map<string, number>();
  private booted = false;
  private timer: NodeJS.Timeout | undefined;
  /** Set between `stop()` and the settling of the tick that was in flight. */
  private stopped = false;
  /** The tick currently running, so `stop()` can await it (no dangling promise). */
  private inFlight: Promise<void> = Promise.resolve();
  /** Dispatching a ready step (`engine-dispatch.ts`). */
  private readonly dispatcher: StepDispatcher;
  /** Polling the steps a run waits on (`engine-waits.ts`). */
  private readonly waits: WaitPoller;
  /** Budget, timeout, suspension, circuit breaker (`engine-guards.ts`). */
  private readonly guards: RunGuards;

  constructor(options: WorkflowEngineOptions) {
    this.store = options.store;
    this.ports = options.ports;
    this.now = options.now ?? ((): Date => new Date());
    this.owner = options.owner ?? `engine:${String(process.pid)}`;
    this.log = options.log ?? createOplog('aziz watch');
    this.tickIntervalMs = Math.min(
      options.tickIntervalMs ?? MAX_TICK_INTERVAL_MS,
      MAX_TICK_INTERVAL_MS,
    );
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    const internals: EngineInternals = {
      store: this.store,
      ports: this.ports,
      owner: this.owner,
      now: this.now,
      log: this.log,
      get registry() {
        return self.registry;
      },
      definitionFor: (run) => this.definitionFor(run),
      contextFor: (run, definition) => this.contextFor(run, definition),
      finishStep: (runId, stepId, status, output, now, error) =>
        this.finishStep(runId, stepId, status, output, now, error),
      failOrRetry: (run, step, attempt, detail, now) =>
        this.failOrRetry(run, step, attempt, detail, now),
      failRun: (run, reason, now) => this.failRun(run, reason, now),
    };
    this.guards = new RunGuards(internals);
    this.dispatcher = new StepDispatcher(
      internals,
      () => this.waits,
      () => this.guards,
    );
    this.waits = new WaitPoller(internals, () => this.dispatcher);
  }

  /**
   * Start ticking. The timer is `unref`'d: a supervisor whose only remaining
   * handle is this one must still be able to exit.
   */
  start(): void {
    if (this.timer !== undefined) {
      return;
    }
    this.stopped = false;
    const fire = (): void => {
      if (this.stopped) {
        return;
      }
      this.inFlight = this.tick()
        .then(() => undefined)
        .catch((error: unknown) => {
          this.log.error('erreur pendant le tick workflows', { error });
        });
    };
    this.timer = setInterval(fire, this.tickIntervalMs);
    this.timer.unref();
    fire();
  }

  /**
   * Stop ticking and wait for the tick in flight. After this resolves there
   * is no pending promise and no live timer left behind (plan lot 2, point 1).
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
  }

  /** One full pass. Safe to call directly — that is what the tests do. */
  async tick(now: Date = this.now()): Promise<TickReport> {
    const reloaded = await this.reloadRegistry();
    if (!this.booted) {
      this.booted = true;
      await this.resume();
      await this.applyMissedPolicy(now);
    }
    await this.purgeOldRuns(now);
    const created: string[] = [];
    created.push(...(await this.drainEvents(now)));
    created.push(...(await this.cronTick(now)));
    const advanced = await this.advanceRuns(now);
    return { reloaded, created, ...advanced };
  }

  /**
   * Drop finished runs past the retention window (threat model M8).
   *
   * Once a day, not once a tick: the sweep is a `DELETE` over a table nothing
   * else is reading at that moment, and running it every thirty seconds would
   * be pure noise for a table that grows by a handful of rows an hour. The
   * timestamp lives in `engine_state`, so a supervisor restarted hourly does
   * not sweep hourly either.
   */
  private async purgeOldRuns(now: Date): Promise<void> {
    const last = this.store.getState(STATE_LAST_PURGE);
    const lastMs = last === null ? 0 : Date.parse(last);
    if (Number.isFinite(lastMs) && now.getTime() - lastMs < PURGE_INTERVAL_MS) {
      return;
    }
    this.store.setState(STATE_LAST_PURGE, now.toISOString());
    const removed = this.store.purgeFinishedRuns();
    if (removed > 0) {
      await this.ports.journal('workflow.runs.purged', {
        removed,
        retentionDays: RUN_RETENTION_DAYS,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Registry
  // -------------------------------------------------------------------------

  private async reloadRegistry(): Promise<boolean> {
    let loaded: readonly LoadedWorkflow[];
    try {
      loaded = await this.ports.loadRegistry();
    } catch (error) {
      // A broken YAML in `$AZIZ_HOME/workflows/` must not take the supervisor
      // down with it, and it must not silently disable every OTHER workflow
      // either: the previous registry stays in force and the operator hears
      // about it once per tick on stderr, which is where a supervisor's
      // failures already go.
      this.log.error('registre de workflows illisible', { error });
      return false;
    }
    const next = new Map<string, number>();
    for (const entry of loaded) {
      next.set(entry.definition.name, entry.mtimeMs);
    }
    const changed =
      next.size !== this.fingerprint.size ||
      [...next].some(([name, mtime]) => this.fingerprint.get(name) !== mtime);
    if (!changed) {
      return false;
    }
    const first = this.fingerprint.size === 0 && !this.booted;
    this.fingerprint = next;
    this.registry = new Map(loaded.map((entry) => [entry.definition.name, entry]));
    await this.ports.journal(first ? 'workflow.registry.loaded' : 'workflow.registry.reloaded', {
      count: loaded.length,
      workflows: [...this.registry.keys()],
    });
    return true;
  }

  /** The definition a run was created from, or `undefined` when it was removed. */
  private definitionFor(run: WorkflowRun): WorkflowDefinition | undefined {
    return this.registry.get(run.workflow)?.definition;
  }

  // -------------------------------------------------------------------------
  // Restart
  // -------------------------------------------------------------------------

  private async resume(): Promise<void> {
    const report = this.store.resumeAfterRestart([this.owner]);
    if (report.steps.length === 0) {
      return;
    }
    await this.ports.journal('workflow.resume', {
      steps: report.steps.map((step) => `${step.run_id}/${step.step_id}`),
    });
  }

  // -------------------------------------------------------------------------
  // Cron
  // -------------------------------------------------------------------------

  private lastSeenKey(name: string, triggerIndex: number): string {
    return `${STATE_LAST_SEEN}:${name}:${String(triggerIndex)}`;
  }

  /**
   * The `missed` policy, applied ONCE per cron trigger at boot (plan §6:
   * `catch_up` runs once, never N times).
   *
   * A trigger the engine has never seen before records "now" and produces
   * nothing: a workflow installed at 09:00 must not immediately fire for
   * every occurrence since the epoch.
   */
  private async applyMissedPolicy(now: Date): Promise<void> {
    for (const { definition } of this.registry.values()) {
      if (!definition.enabled) {
        continue;
      }
      for (const [index, trigger] of definition.triggers.entries()) {
        if (!isCronTrigger(trigger)) {
          continue;
        }
        const key = this.lastSeenKey(definition.name, index);
        const stored = this.store.getState(key);
        if (stored === null) {
          this.store.setState(key, now.toISOString());
          continue;
        }
        const missed = missedRuns(trigger.cron, definition.timezone, new Date(stored), now);
        this.store.setState(key, now.toISOString());
        if (missed.length === 0) {
          continue;
        }
        const last = missed[missed.length - 1];
        if (definition.limits.missed === 'skip') {
          await this.ports.journal('workflow.run.missed', {
            workflow: definition.name,
            occurrences: missed.length,
            policy: 'skip',
            since: stored,
          });
          continue;
        }
        const result = this.startRun(definition, 'cron', {
          scheduled: last?.toISOString() ?? now.toISOString(),
          caught_up: true,
        });
        await this.reportCreation(definition, result, 'cron');
        if (result.created) {
          await this.ports.journal('workflow.run.caught_up', {
            workflow: definition.name,
            run: result.run.id,
            occurrences: missed.length,
            scheduled: last?.toISOString() ?? null,
          });
        }
      }
    }
  }

  /** Fire every cron occurrence that fell in `(last_seen, now]`. */
  private async cronTick(now: Date): Promise<string[]> {
    const created: string[] = [];
    for (const { definition } of this.registry.values()) {
      if (!definition.enabled) {
        continue;
      }
      for (const [index, trigger] of definition.triggers.entries()) {
        if (!isCronTrigger(trigger)) {
          continue;
        }
        const key = this.lastSeenKey(definition.name, index);
        const stored = this.store.getState(key);
        if (stored === null) {
          this.store.setState(key, now.toISOString());
          continue;
        }
        const due = missedRuns(trigger.cron, definition.timezone, new Date(stored), now);
        this.store.setState(key, now.toISOString());
        if (due.length === 0) {
          continue;
        }
        // One run per tick even when several occurrences fit inside it: the
        // point of a schedule is "it happened", not "it happened four times
        // because the supervisor was busy".
        const scheduled = due[due.length - 1];
        const result = this.startRun(definition, 'cron', {
          scheduled: scheduled?.toISOString() ?? now.toISOString(),
        });
        await this.reportCreation(definition, result, 'cron');
        if (result.created) {
          created.push(result.run.id);
        }
      }
    }
    return created;
  }

  /** The next instant `name` is due, or `null`. Read by `aziz workflow list`. */
  nextOccurrence(name: string, from: Date = this.now()): Date | null {
    const definition = this.registry.get(name)?.definition;
    if (definition === undefined || !definition.enabled) {
      return null;
    }
    let soonest: Date | null = null;
    for (const trigger of definition.triggers) {
      if (!isCronTrigger(trigger)) {
        continue;
      }
      const next = cronNextRun(trigger.cron, definition.timezone, from);
      if (next !== null && (soonest === null || next.getTime() < soonest.getTime())) {
        soonest = next;
      }
    }
    return soonest;
  }

  // -------------------------------------------------------------------------
  // Events
  // -------------------------------------------------------------------------

  private async drainEvents(now: Date): Promise<string[]> {
    let events: readonly NormalisedEvent[];
    try {
      events = await this.ports.pollEvents();
    } catch (error) {
      this.log.error("bus d'evenements workflows illisible", { error });
      return [];
    }
    const created: string[] = [];
    for (const event of events) {
      created.push(...(await this.triggerOnEvent(event)));
      await this.resolveEventWaits(event, now);
    }
    return created;
  }

  private async triggerOnEvent(event: NormalisedEvent): Promise<string[]> {
    const created: string[] = [];
    for (const { definition } of this.registry.values()) {
      if (!definition.enabled) {
        continue;
      }
      for (const trigger of definition.triggers) {
        if (!isEventTrigger(trigger) || trigger.event !== event.type) {
          continue;
        }
        if (!eventMatchesFilters(event, trigger.filters)) {
          continue;
        }
        // Plan §6: a workflow never reacts to its own failure. Validation
        // already refuses the self-subscription; this is the runtime half,
        // and it also covers "workflow A failed" reaching A through a filter
        // that was edited after the fact.
        if (event.type === 'workflow.failed' && event.data['workflow'] === definition.name) {
          continue;
        }
        const result = this.startRun(definition, 'event', { event });
        await this.reportCreation(definition, result, 'event');
        if (result.created) {
          created.push(result.run.id);
        }
      }
    }
    return created;
  }

  private async resolveEventWaits(event: NormalisedEvent, now: Date): Promise<void> {
    for (const wait of this.store.openWaits()) {
      if (wait.kind !== 'event' || wait.event !== event.type) {
        continue;
      }
      const filters = parseJsonObject(wait.filters) as Record<string, string>;
      if (!eventMatchesFilters(event, Object.keys(filters).length === 0 ? undefined : filters)) {
        continue;
      }
      this.store.resolveWait(wait.id);
      await this.finishStep(wait.run_id, wait.step_id, 'succeeded', { event }, now);
    }
  }

  // -------------------------------------------------------------------------
  // Run creation
  // -------------------------------------------------------------------------

  /**
   * Create a run of `definition` and its step rows, honouring
   * `limits.concurrency` / `on_concurrent`.
   */
  private startRun(
    definition: WorkflowDefinition,
    kind: RunTriggerKind,
    payload: unknown,
  ): CreateRunResult {
    const result = this.store.createRun({
      workflow: definition.name,
      version: definition.version,
      trigger: { kind, payload },
      concurrency: definition.limits.concurrency,
      on_concurrent: definition.limits.on_concurrent,
    });
    if (result.created) {
      this.store.createStepRuns(
        result.run.id,
        definition.steps.map((step) => step.id),
      );
    }
    return result;
  }

  private async reportCreation(
    definition: WorkflowDefinition,
    result: CreateRunResult,
    kind: RunTriggerKind,
  ): Promise<void> {
    if (!result.created) {
      await this.ports.journal('workflow.run.skipped', {
        workflow: definition.name,
        reason: result.reason,
        trigger: kind,
        active: this.store.countActiveRuns(definition.name),
        queued: this.store.countQueuedRuns(definition.name),
      });
      return;
    }
    await this.ports.journal('workflow.run.created', {
      workflow: definition.name,
      run: result.run.id,
      version: definition.version,
      trigger: kind,
      status: result.run.status,
    });
  }

  /**
   * Create a run on an operator's explicit request (`aziz workflow run`, and
   * the dashboard's "Lancer maintenant"). Refused when the definition does
   * not declare `manual: true` — a workflow that only knows how to fire on
   * Friday must not be startable by surprise on Tuesday.
   */
  async createManualRun(
    name: string,
    options: { vars?: Readonly<Record<string, string>>; actor?: string } = {},
  ): Promise<CreateRunResult> {
    const entry = this.registry.get(name);
    if (entry === undefined) {
      throw new Error(`workflow inconnu : "${name}"`);
    }
    if (!entry.definition.triggers.some(isManualTrigger)) {
      throw new Error(
        `le workflow "${name}" ne declare pas "manual: true" : il ne peut pas etre lance a la main`,
      );
    }
    const result = this.startRun(entry.definition, 'manual', {
      actor: options.actor ?? 'operator',
      vars: options.vars ?? {},
    });
    await this.reportCreation(entry.definition, result, 'manual');
    return result;
  }

  /** Cancel a live run and everything still pending in it. */
  async cancelRun(runId: string, reason: string): Promise<WorkflowRun> {
    const run = this.store.getRun(runId);
    if (run === null) {
      throw new Error(`run inconnu : "${runId}"`);
    }
    if (TERMINAL_RUN_STATUSES.includes(run.status)) {
      throw new Error(`run "${runId}" est deja termine ("${run.status}")`);
    }
    for (const step of this.store.listStepRuns(runId)) {
      if (step.status === 'pending' || step.status === 'ready' || step.status === 'waiting') {
        this.store.transitionStep(runId, step.step_id, step.status, 'cancelled');
      }
    }
    for (const wait of this.store.openWaits({ runId })) {
      this.store.resolveWait(wait.id);
    }
    const cancelled = this.store.transition(runId, run.status, 'cancelled', {
      error: reason,
      finished: true,
    });
    await this.ports.journal('workflow.run.cancelled', {
      workflow: run.workflow,
      run: runId,
      reason,
    });
    return cancelled;
  }

  // -------------------------------------------------------------------------
  // Advancing runs
  // -------------------------------------------------------------------------

  private liveRuns(): WorkflowRun[] {
    const runs: WorkflowRun[] = [];
    for (const status of LIVE_RUN_STATUSES) {
      runs.push(...this.store.listRuns({ status, limit: 500 }));
    }
    return runs.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  private async advanceRuns(now: Date): Promise<Pick<TickReport, 'dispatched' | 'finished'>> {
    const dispatched: { runId: string; stepId: string; status: string }[] = [];
    const finished: { runId: string; status: RunStatus }[] = [];

    for (const run of this.liveRuns()) {
      const definition = this.definitionFor(run);
      if (definition === undefined) {
        // The file was deleted (or renamed) while a run of it was live. The
        // run cannot be advanced -- there is no graph left to advance it
        // against -- and leaving it "running" forever would be a lie.
        await this.failRun(run, 'definition du workflow absente du registre', now);
        finished.push({ runId: run.id, status: 'failed' });
        continue;
      }

      if (run.status === 'queued') {
        if (this.store.countActiveRuns(run.workflow) >= definition.limits.concurrency) {
          continue;
        }
        // A queued run goes straight to `running` (the state machine has no
        // `queued -> pending` edge), so `step()` will not see the `pending`
        // that normally triggers `workflow.run.started`. Journal it here, or a
        // run that waited its turn would appear in the journal as created and
        // then finished, with nothing in between.
        this.store.transition(run.id, 'queued', 'running');
        await this.ports.journal('workflow.run.started', {
          workflow: run.workflow,
          run: run.id,
          version: run.version,
          queued: true,
        });
      }

      const current = this.store.getRun(run.id);
      if (current === null || TERMINAL_RUN_STATUSES.includes(current.status)) {
        continue;
      }

      await this.waits.pollWaitingSteps(current, definition, now);
      await this.guards.syncCost(current);

      const refreshed = this.store.getRun(run.id);
      if (refreshed === null || TERMINAL_RUN_STATUSES.includes(refreshed.status)) {
        finished.push({ runId: run.id, status: refreshed?.status ?? 'failed' });
        continue;
      }

      if (await this.guards.enforceTimeout(refreshed, definition, now)) {
        finished.push({ runId: run.id, status: 'failed' });
        continue;
      }

      const outcome = await this.step(refreshed, definition, now);
      dispatched.push(...outcome.dispatched);
      if (outcome.finished !== undefined) {
        finished.push({ runId: run.id, status: outcome.finished });
      }
    }
    return { dispatched, finished };
  }

  /** Build the pure snapshot `advance()` reasons over from the persisted rows. */
  private snapshot(runId: string, definition: WorkflowDefinition, status: RunStatus): RunSnapshot {
    const byId = new Map(this.store.listStepRuns(runId).map((row) => [row.step_id, row]));
    const steps: StepSnapshot[] = definition.steps.map((step) => ({
      id: step.id,
      status: byId.get(step.id)?.status ?? 'pending',
      needs: step.needs,
      onFailure: step.on_failure,
    }));
    return { status, steps };
  }

  /** The `${{ }}` context of a run: its vars, its trigger, its step outputs. */
  private contextFor(run: WorkflowRun, definition: WorkflowDefinition): TemplateContext {
    const payload = parseJsonObject(run.trigger_payload);
    const overrides = payload['vars'];
    const vars: Record<string, string> = { ...definition.vars };
    if (typeof overrides === 'object' && overrides !== null && !Array.isArray(overrides)) {
      for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
        if (typeof value === 'string') {
          vars[key] = value;
        }
      }
    }
    const steps: Record<string, { output?: unknown }> = {};
    for (const row of this.store.listStepRuns(run.id)) {
      const output = parseJsonValue(row.output);
      steps[row.step_id] = output === undefined ? {} : { output };
    }
    return { vars, trigger: { event: payload['event'] }, steps };
  }

  /**
   * One pass of the DAG: compute readiness, then dispatch whatever became
   * ready, one step per type.
   */
  private async step(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    now: Date,
  ): Promise<{
    dispatched: { runId: string; stepId: string; status: string }[];
    finished: RunStatus | undefined;
  }> {
    const dispatched: { runId: string; stepId: string; status: string }[] = [];

    if (run.status === 'pending') {
      this.store.transition(run.id, 'pending', 'running');
      await this.ports.journal('workflow.run.started', {
        workflow: run.workflow,
        run: run.id,
        version: run.version,
      });
    }

    const snapshot = this.snapshot(run.id, definition, 'running');
    const outcome = advance(snapshot, { kind: 'start' });
    for (const stepId of outcome.ready) {
      const row = this.store.getStepRun(run.id, stepId);
      if (row === null || row.status !== 'pending') {
        continue;
      }
      this.store.transitionStep(run.id, stepId, 'pending', 'ready');
      await this.ports.journal('workflow.step.ready', {
        workflow: run.workflow,
        run: run.id,
        step: stepId,
      });
    }

    // Re-read: `advance` only told us what BECAME ready; steps left ready by
    // a previous tick (a restart put them back, a retry reopened them) are
    // equally due, and they are only visible in the rows.
    for (const row of this.store.listStepRuns(run.id)) {
      if (row.status !== 'ready') {
        continue;
      }
      const step = definition.steps.find((candidate) => candidate.id === row.step_id);
      if (step === undefined) {
        continue;
      }
      const status = await this.dispatcher.dispatch(run, definition, step, row.attempt, now);
      dispatched.push({ runId: run.id, stepId: step.id, status });
      const after = this.store.getRun(run.id);
      if (after === null || TERMINAL_RUN_STATUSES.includes(after.status)) {
        return { dispatched, finished: after?.status };
      }
    }

    return { dispatched, finished: await this.settle(run.id, definition, now) };
  }

  /**
   * Decide whether the run is over.
   *
   * `succeeded` when every step reached a terminal status; otherwise the run
   * reports what it is waiting FOR, which is the only thing that tells an
   * operator "nothing is stuck, an agent simply has not answered yet".
   */
  private async settle(
    runId: string,
    definition: WorkflowDefinition,
    now: Date,
  ): Promise<RunStatus | undefined> {
    const run = this.store.getRun(runId);
    if (run === null || TERMINAL_RUN_STATUSES.includes(run.status)) {
      return run?.status;
    }
    const rows = this.store.listStepRuns(runId);

    // A step that failed under `on_failure: fail` (or `retry` with its ladder
    // spent) ends the run NOW: everything still pending can no longer produce
    // what a human asked for, so it is cancelled rather than left dangling.
    // Same rule `state.ts`'s `advance` applies, enforced here because this is
    // where the persisted rows are.
    const fatal = rows.find((row) => {
      if (row.status !== 'failed') {
        return false;
      }
      const step = definition.steps.find((candidate) => candidate.id === row.step_id);
      return step === undefined || step.on_failure !== 'continue';
    });
    if (fatal !== undefined) {
      await this.failRun(run, fatal.error ?? `étape "${fatal.step_id}" en échec`, now);
      await this.guards.maybeOpenCircuit(definition);
      return 'failed';
    }

    const allTerminal = rows.every((row) =>
      ['succeeded', 'failed', 'skipped', 'cancelled'].includes(row.status),
    );
    if (allTerminal) {
      const failed = rows.some((row) => row.status === 'failed');
      const target: RunStatus = failed ? 'failed' : 'succeeded';
      // `state.ts` only lets a `waiting_*`/`suspended` run reach a terminal
      // status through `running` (its diagram says so), and the store's
      // `transition` enforces concurrency rather than legality -- so it would
      // happily take the shortcut and leave the persisted history saying
      // something the state machine forbids. Take the declared route.
      let from = run.status;
      if (from !== 'running') {
        this.store.transition(run.id, from, 'running');
        from = 'running';
      }
      this.store.transition(run.id, from, target, { finished: true });
      await this.ports.journal(`workflow.run.${target}`, {
        workflow: run.workflow,
        run: run.id,
        costUsd: this.store.getRun(run.id)?.cost_usd ?? 0,
        durationMs: elapsedMs(run.created_at, now),
      });
      if (target === 'failed') {
        await this.guards.maybeOpenCircuit(definition);
      }
      return target;
    }

    // Not finished: park the run on the most specific waiting status the
    // rows justify, so the dashboard can say what it waits for.
    const waiting = rows.filter((row) => row.status === 'waiting');
    let target: RunStatus = 'running';
    if (waiting.length > 0) {
      const kinds = new Set(
        waiting.map((row) => {
          const step = definition.steps.find((candidate) => candidate.id === row.step_id);
          return step?.type ?? 'task';
        }),
      );
      // Most specific first: "someone must click" is what an operator needs
      // to see, even when an `ask` is also outstanding in the same run.
      target = kinds.has('approval')
        ? 'waiting_approval'
        : kinds.has('task') || kinds.has('ask') || kinds.has('fan_out')
          ? 'waiting_agent'
          : 'waiting_event';
    }
    if (target !== run.status) {
      this.store.transition(run.id, run.status, target);
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Finishing a step
  // -------------------------------------------------------------------------

  /** Move a step to a terminal status, journal it, and fail the run if it must. */
  private async finishStep(
    runId: string,
    stepId: string,
    status: 'succeeded' | 'failed',
    output: unknown,
    now: Date,
    error?: string,
  ): Promise<void> {
    const row = this.store.getStepRun(runId, stepId);
    if (row === null || ['succeeded', 'failed', 'skipped', 'cancelled'].includes(row.status)) {
      return;
    }
    try {
      this.store.transitionStep(runId, stepId, row.status, status, {
        output: output === undefined ? null : JSON.stringify(output),
        error: error ?? null,
      });
    } catch (caught) {
      if (caught instanceof WorkflowConflictError) {
        return;
      }
      throw caught;
    }
    const run = this.store.getRun(runId);
    await this.ports.journal(`workflow.step.${status}`, {
      workflow: run?.workflow ?? null,
      run: runId,
      step: stepId,
      durationMs: elapsedMs(row.updated_at, now),
      ...(error === undefined ? {} : { error }),
    });
  }

  /**
   * `on_failure: retry` puts the step back in the queue while it still has
   * attempts left; anything else (or an exhausted ladder) fails it, which
   * fails the run unless it declared `on_failure: continue`.
   */
  private async failOrRetry(
    run: WorkflowRun,
    step: WorkflowStep,
    attempt: number,
    detail: string,
    now: Date,
  ): Promise<string> {
    if (step.on_failure === 'retry' && attempt <= step.retries) {
      this.store.bumpAttempt(run.id, step.id);
      this.store.transitionStep(run.id, step.id, 'running', 'waiting');
      this.store.transitionStep(run.id, step.id, 'waiting', 'ready');
      await this.ports.journal('workflow.step.failed', {
        workflow: run.workflow,
        run: run.id,
        step: step.id,
        attempt,
        retrying: true,
        error: detail,
      });
      return 'retry';
    }
    await this.finishStep(run.id, step.id, 'failed', undefined, now, detail);
    return 'failed';
  }

  private async failRun(run: WorkflowRun, reason: string, now: Date): Promise<void> {
    for (const row of this.store.listStepRuns(run.id)) {
      if (row.status === 'pending' || row.status === 'ready' || row.status === 'waiting') {
        this.store.transitionStep(run.id, row.step_id, row.status, 'cancelled');
      }
    }
    this.store.transition(run.id, run.status, 'failed', { error: reason, finished: true });
    await this.ports.journal('workflow.run.failed', {
      workflow: run.workflow,
      run: run.id,
      error: reason,
      durationMs: elapsedMs(run.created_at, now),
    });
  }

  // -------------------------------------------------------------------------
  // Dry run
  // -------------------------------------------------------------------------

  /**
   * Build the plan `aziz workflow run --dry-run` prints: every substitution
   * that CAN be resolved at this point is resolved, and the ones that cannot
   * are named rather than guessed. Nothing is created.
   */
  dryRun(name: string, vars: Readonly<Record<string, string>> = {}): DryRunPlan {
    const entry = this.registry.get(name);
    if (entry === undefined) {
      throw new Error(`workflow inconnu : "${name}"`);
    }
    const definition = entry.definition;
    const context: TemplateContext = {
      vars: { ...definition.vars, ...vars },
      trigger: {},
      steps: {},
    };
    const steps = definition.steps.map((step) => {
      const rendered: Record<string, string> = {};
      const pending: string[] = [];
      for (const [field, text] of Object.entries(templatedFieldsOf(step))) {
        try {
          rendered[field] = render(text, context);
        } catch {
          pending.push(field);
        }
      }
      return { id: step.id, type: step.type, needs: step.needs, rendered, pending };
    });
    return {
      workflow: definition.name,
      version: definition.version,
      budgetUsd: definition.limits.budget_usd,
      steps,
    };
  }

  /** The definitions this engine currently holds. */
  loaded(): readonly LoadedWorkflow[] {
    return [...this.registry.values()];
  }

  /** Load the registry once without starting the timer (CLI one-shots). */
  async prime(): Promise<void> {
    await this.reloadRegistry();
  }
}
