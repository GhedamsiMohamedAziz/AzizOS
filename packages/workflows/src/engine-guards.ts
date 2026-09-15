/**
 * Budget, timeout, suspension tracking and the circuit breaker of a run.
 *
 * One collaborator of `WorkflowEngine` (ADR-0019, plan M6): the method bodies
 * are the engine's, unchanged; what they need from it arrives through
 * {@link EngineInternals}.
 */

import { durationToMs, type WorkflowDefinition, type WorkflowStep } from './schema.js';
import { TERMINAL_RUN_STATUSES } from './state.js';
import { type WorkflowRun } from './store.js';

import type { EngineInternals } from './engine-internals.js';
import {
  CIRCUIT_FAILURE_THRESHOLD,
  STATE_SUSPENDED_MS,
  STATE_SUSPENDED_SINCE,
  elapsedMs,
  parseJsonObject,
} from './engine-shared.js';

export class RunGuards {
  private readonly engine: EngineInternals;

  constructor(engine: EngineInternals) {
    this.engine = engine;
  }

  /**
   * Every Company task this run created, for the ledger lookup.
   *
   * `taskId` is read ONLY from a step the DEFINITION declares as `task`
   * (threat model B6). Reading it from any output meant an agent answering an
   * `ask` with `{"taskId": "<an expensive task>"}` could charge that task's
   * whole cost to this run and block it — and extra keys are allowed by
   * `output_schema`, so the answer still validated.
   *
   * The discriminator is the step's TYPE and not a `kind` field in the
   * output, because the type comes from the definition (an `admin`-only file)
   * while every byte of an `ask` output comes from a model. This is the same
   * gate `pollWaiting` already applies before reading a task id.
   *
   * A run whose definition is no longer loaded contributes no task id: the
   * ledger lookup then falls back to the `workflow:<run>.` rows alone, which
   * is a smaller figure — but a missing definition is already reported as its
   * own failure, and guessing would be worse.
   */
  taskIdsOf(run: WorkflowRun): string[] {
    const definition = this.engine.definitionFor(run);
    if (definition === undefined) return [];
    const taskSteps = new Set(
      definition.steps.filter((step) => step.type === 'task').map((step) => step.id),
    );
    const ids: string[] = [];
    for (const row of this.engine.store.listStepRuns(run.id)) {
      if (!taskSteps.has(row.step_id)) continue;
      const taskId = parseJsonObject(row.output)['taskId'];
      if (typeof taskId === 'string') {
        ids.push(taskId);
      }
    }
    return ids;
  }

  /** Write the ledger's figure back onto the run, so every reader agrees. */
  async syncCost(run: WorkflowRun): Promise<number> {
    try {
      const usd = await this.engine.ports.runCostUsd({
        runId: run.id,
        taskIds: this.taskIdsOf(run),
      });
      this.engine.store.setRunCost(run.id, usd);
      return usd;
    } catch (error) {
      this.engine.log.error(`cout du run ${run.id} illisible`, { error });
      return run.cost_usd;
    }
  }

  /**
   * Plan §3, decision 5: the ceiling is checked BEFORE every dispatch against
   * the real ledger. Over it, the run is `blocked` (terminal) and a human
   * hears about it — never "we finish anyway".
   */
  async budgetAllows(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    step: WorkflowStep,
    now: Date,
  ): Promise<boolean> {
    const spent = await this.syncCost(run);
    const cap = definition.limits.budget_usd;
    if (spent >= cap) {
      await this.blockRun(
        run,
        definition,
        {
          scope: 'run',
          spentUsd: spent,
          capUsd: cap,
          step: step.id,
        },
        now,
      );
      return false;
    }
    const global = await this.engine.ports.monthlyWorkflowBudget();
    if (global.cap !== null && global.spentUsd >= global.cap) {
      await this.blockRun(
        run,
        definition,
        {
          scope: 'global',
          spentUsd: global.spentUsd,
          capUsd: global.cap,
          step: step.id,
        },
        now,
      );
      return false;
    }
    return true;
  }

  private async blockRun(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    detail: { scope: 'run' | 'global'; spentUsd: number; capUsd: number; step: string },
    now: Date,
  ): Promise<void> {
    for (const row of this.engine.store.listStepRuns(run.id)) {
      if (row.status === 'pending' || row.status === 'ready' || row.status === 'waiting') {
        this.engine.store.transitionStep(run.id, row.step_id, row.status, 'cancelled');
      }
    }
    const fresh = this.engine.store.getRun(run.id);
    if (fresh !== null && !TERMINAL_RUN_STATUSES.includes(fresh.status)) {
      this.engine.store.transition(run.id, fresh.status, 'blocked', {
        error: `budget ${detail.scope} depasse`,
        finished: true,
      });
    }
    await this.engine.ports.journal('workflow.budget.blocked', {
      workflow: run.workflow,
      run: run.id,
      step: detail.step,
      scope: detail.scope,
      spentUsd: detail.spentUsd,
      capUsd: detail.capUsd,
      durationMs: elapsedMs(run.created_at, now),
    });
    await this.engine.ports.alert({
      severity: 'warning',
      kind: 'workflow.budget.blocked',
      title: `Workflow bloque (budget) — ${definition.name}`,
      detail:
        `Run ${run.id} : ${detail.spentUsd.toFixed(2)} $ depenses pour un plafond ` +
        `${detail.scope === 'run' ? 'de run' : 'mensuel global'} de ${detail.capUsd.toFixed(2)} $.`,
      dedupeKey: `workflow.budget.blocked:${run.id}`,
    });
  }

  /**
   * `limits.timeout`, with the clock SUSPENDED while an agent the run is
   * waiting on is rate-limited (plan lot 2, point 5). A subscription that
   * resets at 14:00 must not consume a two-hour workflow timeout.
   */
  async enforceTimeout(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    now: Date,
  ): Promise<boolean> {
    const suspendedMs = await this.trackSuspension(run, definition, now);
    if (definition.limits.timeout === undefined) {
      return false;
    }
    const budgetMs = durationToMs(definition.limits.timeout);
    const elapsed = now.getTime() - new Date(run.created_at).getTime() - suspendedMs;
    if (elapsed <= budgetMs) {
      return false;
    }
    for (const row of this.engine.store.listStepRuns(run.id)) {
      if (row.status === 'pending' || row.status === 'ready' || row.status === 'waiting') {
        this.engine.store.transitionStep(run.id, row.step_id, row.status, 'cancelled');
      }
      if (row.status === 'running') {
        this.engine.store.transitionStep(run.id, row.step_id, 'running', 'failed', {
          error: 'délai global dépassé',
        });
      }
    }
    await this.engine.ports.journal('workflow.step.timeout', {
      workflow: run.workflow,
      run: run.id,
      elapsedMs: elapsed,
      timeoutMs: budgetMs,
      suspendedMs,
    });
    await this.engine.failRun(this.engine.store.getRun(run.id) ?? run, 'délai global dépassé', now);
    await this.maybeOpenCircuit(definition);
    return true;
  }

  /**
   * Accumulate the time this run spent waiting on a suspended agent.
   *
   * The suspension is sampled per tick rather than integrated exactly: the
   * error is bounded by one tick (30 s at most), which is nothing against a
   * timeout expressed in hours, and it needs no second source of truth about
   * when a suspension started.
   */
  private async trackSuspension(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    now: Date,
  ): Promise<number> {
    const key = `${STATE_SUSPENDED_MS}:${run.id}`;
    const sinceKey = `${STATE_SUSPENDED_SINCE}:${run.id}`;
    const accumulated = Number(this.engine.store.getState(key) ?? '0');
    const agents = new Set<string>();
    for (const row of this.engine.store.listStepRuns(run.id)) {
      if (row.status !== 'waiting' && row.status !== 'running') {
        continue;
      }
      const step = definition.steps.find((candidate) => candidate.id === row.step_id);
      if (step !== undefined && 'agent' in step) {
        agents.add(step.agent);
      }
    }
    let suspended = false;
    for (const agent of agents) {
      if (await this.engine.ports.isAgentSuspended(agent)) {
        suspended = true;
        break;
      }
    }
    // `''` is the "no open suspension" marker: writing it back is cheaper and
    // safer than a DELETE whose failure mode would be re-counting the same
    // window on the next tick.
    const raw = this.engine.store.getState(sinceKey);
    const since = raw === null || raw === '' ? null : raw;
    if (suspended) {
      if (since === null) {
        this.engine.store.setState(sinceKey, now.toISOString());
        return accumulated;
      }
      return accumulated + Math.max(0, now.getTime() - new Date(since).getTime());
    }
    if (since !== null) {
      const total = accumulated + Math.max(0, now.getTime() - new Date(since).getTime());
      this.engine.store.setState(key, String(total));
      this.engine.store.setState(sinceKey, '');
      return total;
    }
    return accumulated;
  }

  /**
   * Three consecutive failed runs of one workflow disable it (plan lot 2,
   * point 5). Disabling edits the definition, so it survives a restart — a
   * circuit that only lived in memory would re-close every time launchd
   * bounced the supervisor, which is exactly the loop it exists to stop.
   */
  async maybeOpenCircuit(definition: WorkflowDefinition): Promise<void> {
    if (!definition.enabled) {
      return;
    }
    const recent = this.engine.store
      .listRuns({ workflow: definition.name, limit: 20 })
      .filter((run) => TERMINAL_RUN_STATUSES.includes(run.status))
      .slice(0, CIRCUIT_FAILURE_THRESHOLD);
    if (
      recent.length < CIRCUIT_FAILURE_THRESHOLD ||
      !recent.every((run) => run.status === 'failed')
    ) {
      return;
    }
    await this.engine.ports.setEnabled(definition.name, false);
    await this.engine.ports.journal('workflow.circuit_open', {
      workflow: definition.name,
      failures: CIRCUIT_FAILURE_THRESHOLD,
      runs: recent.map((run) => run.id),
    });
    await this.engine.ports.alert({
      severity: 'critical',
      kind: 'workflow.circuit_open',
      title: `Workflow desactive — ${definition.name}`,
      detail:
        `${String(CIRCUIT_FAILURE_THRESHOLD)} runs en echec consecutifs. ` +
        `Reactivez avec "aziz workflow enable ${definition.name}" apres correction.`,
      dedupeKey: `workflow.circuit_open:${definition.name}`,
    });
    // Reflect it locally too: the next tick reloads the registry anyway, but
    // until it does, this engine must not fire the workflow again.
    const entry = this.engine.registry.get(definition.name);
    if (entry !== undefined) {
      this.engine.registry.set(definition.name, {
        ...entry,
        definition: { ...entry.definition, enabled: false },
      });
    }
  }
}
