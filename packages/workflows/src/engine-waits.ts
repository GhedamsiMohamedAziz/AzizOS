/**
 * Polling the steps a run is waiting on: asks, approvals, notifies, fan-outs, and how long a suspended agent has held them.
 *
 * One collaborator of `WorkflowEngine` (ADR-0019, plan M6): the method bodies
 * are the engine's, unchanged; what they need from it arrives through
 * {@link EngineInternals}.
 */

import { validateOutput } from './output-schema.js';
import { durationToMs, type WorkflowDefinition, type WorkflowStep } from './schema.js';
import { type WorkflowRun, type WorkflowStepRun } from './store.js';

import type { StepDispatcher } from './engine-dispatch.js';
import type { EngineInternals } from './engine-internals.js';
import type { ApprovalState } from './engine-ports.js';
import {
  STATE_SUSPENDED_MS,
  STATE_SUSPENDED_SINCE,
  TASK_DONE_STATUSES,
  TASK_FAILED_STATUSES,
  parseJsonObject,
} from './engine-shared.js';

export class WaitPoller {
  private readonly engine: EngineInternals;
  private readonly dispatcher: () => StepDispatcher;

  constructor(engine: EngineInternals, dispatcher: () => StepDispatcher) {
    this.engine = engine;
    this.dispatcher = dispatcher;
  }

  /** Resolve elapsed `until` waits and finished Company tasks. */
  async pollWaitingSteps(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    now: Date,
  ): Promise<void> {
    for (const wait of this.engine.store.openWaits({ runId: run.id })) {
      if (wait.kind !== 'until' || wait.until === null) {
        continue;
      }
      if (new Date(wait.until).getTime() > now.getTime()) {
        continue;
      }
      this.engine.store.resolveWait(wait.id);
      await this.engine.finishStep(run.id, wait.step_id, 'succeeded', { waited: true }, now);
    }

    for (const row of this.engine.store.listStepRuns(run.id)) {
      if (row.status !== 'waiting') {
        continue;
      }
      const step = definition.steps.find((candidate) => candidate.id === row.step_id);
      if (step?.type === 'ask') {
        await this.pollAsk(run, step, row, now);
        continue;
      }
      if (step?.type === 'approval') {
        await this.pollApproval(run, step, row, now);
        continue;
      }
      if (step?.type === 'fan_out') {
        await this.pollFanOut(run, step, row, now);
        continue;
      }
      if (step?.type === 'notify') {
        await this.dispatcher().pollNotify(run, step, row, now);
        continue;
      }
      if (step?.type !== 'task') {
        continue;
      }
      const output = parseJsonObject(row.output);
      const taskId = typeof output['taskId'] === 'string' ? output['taskId'] : null;
      if (taskId === null) {
        continue;
      }
      const task = await this.engine.ports.readTask(taskId);
      if (task === null) {
        await this.engine.finishStep(
          run.id,
          row.step_id,
          'failed',
          undefined,
          now,
          'tâche introuvable',
        );
        continue;
      }
      if (TASK_DONE_STATUSES.has(task.status)) {
        await this.engine.finishStep(
          run.id,
          row.step_id,
          'succeeded',
          { taskId: task.id, notes: task.notes },
          now,
        );
        continue;
      }
      if (TASK_FAILED_STATUSES.has(task.status)) {
        await this.engine.finishStep(
          run.id,
          row.step_id,
          'failed',
          { taskId: task.id, notes: task.notes },
          now,
          `tâche ${task.id} : ${task.status}`,
        );
      }
    }
  }

  /**
   * How long this run has spent waiting on a rate-limited agent so far.
   *
   * Read-only twin of {@link trackSuspension}, which is what accumulates the
   * figure. A step's own deadline is offset by the suspension that happened
   * SINCE it started, so a subscription that resets at 14:00 never eats an
   * `ask`'s two-hour timeout (plan §3, « le délai global est suspendu aussi »).
   */
  readSuspendedMs(runId: string, now: Date): number {
    const accumulated = Number(this.engine.store.getState(`${STATE_SUSPENDED_MS}:${runId}`) ?? '0');
    const raw = this.engine.store.getState(`${STATE_SUSPENDED_SINCE}:${runId}`);
    const base = Number.isFinite(accumulated) ? accumulated : 0;
    if (raw === null || raw === '') {
      return base;
    }
    return base + Math.max(0, now.getTime() - new Date(raw).getTime());
  }

  /**
   * Whether a waiting step has run out of its own `timeout`, with the
   * suspension clock deducted.
   */
  private waitedTooLong(
    runId: string,
    step: WorkflowStep,
    output: Record<string, unknown>,
    now: Date,
  ): boolean {
    if (step.timeout === undefined) {
      return false;
    }
    const startedAt = typeof output['startedAt'] === 'string' ? output['startedAt'] : null;
    if (startedAt === null) {
      return false;
    }
    const atStart =
      typeof output['suspendedMsAtStart'] === 'number' ? output['suspendedMsAtStart'] : 0;
    const suspended = Math.max(0, this.readSuspendedMs(runId, now) - atStart);
    const elapsed = now.getTime() - new Date(startedAt).getTime() - suspended;
    return elapsed > durationToMs(step.timeout);
  }

  /** Pick up an `ask` answer, or time the question out. */
  private async pollAsk(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'ask' }>,
    row: WorkflowStepRun,
    now: Date,
  ): Promise<void> {
    const output = parseJsonObject(row.output);
    const correlationId =
      typeof output['correlationId'] === 'string' ? output['correlationId'] : null;
    if (correlationId === null) {
      await this.engine.finishStep(
        run.id,
        row.step_id,
        'failed',
        undefined,
        now,
        'corrélation perdue',
      );
      return;
    }
    let reply: unknown;
    try {
      reply = await this.engine.ports.readAskReply({ agent: step.agent, correlationId });
    } catch (error) {
      this.engine.log.error(`reponse ${correlationId} illisible`, { error });
      return;
    }
    if (reply === null || reply === undefined) {
      if (this.waitedTooLong(run.id, step, output, now)) {
        await this.engine.finishStep(
          run.id,
          row.step_id,
          'failed',
          undefined,
          now,
          `l'agent "${step.agent}" n'a pas répondu dans le délai de l'étape`,
        );
      }
      return;
    }
    const validation = validateOutput(reply, step.output_schema);
    if (!validation.ok) {
      await this.dispatcher().handleInvalidAsk(run, step, row, validation.errors, now);
      return;
    }
    await this.engine.finishStep(run.id, row.step_id, 'succeeded', validation.value, now);
  }

  /** Apply a human's decision, or the expiry the definition declared. */
  private async pollApproval(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'approval' }>,
    row: WorkflowStepRun,
    now: Date,
  ): Promise<void> {
    const output = parseJsonObject(row.output);
    const approvalId = typeof output['approvalId'] === 'string' ? output['approvalId'] : null;
    if (approvalId === null) {
      await this.engine.finishStep(
        run.id,
        row.step_id,
        'failed',
        undefined,
        now,
        'approbation perdue',
      );
      return;
    }
    let state: ApprovalState | null;
    try {
      state = await this.engine.ports.readApproval(approvalId);
    } catch (error) {
      this.engine.log.error(`approbation ${approvalId} illisible`, { error });
      return;
    }
    if (state === null) {
      await this.engine.finishStep(
        run.id,
        row.step_id,
        'failed',
        undefined,
        now,
        'demande d’approbation introuvable',
      );
      return;
    }
    if (state.status === 'pending') {
      const expiresAt = typeof output['expiresAt'] === 'string' ? output['expiresAt'] : null;
      if (expiresAt === null || new Date(expiresAt).getTime() > now.getTime()) {
        return;
      }
      await this.engine.ports.expireApproval(approvalId);
      await this.applyApprovalOutcome(run, step, row, 'expired', null, now);
      return;
    }
    await this.applyApprovalOutcome(run, step, row, state.status, state.by, now);
  }

  /**
   * Turn a decision into a step outcome.
   *
   * An expiry under `on_expire: continue` SUCCEEDS with `approved: false`
   * rather than being skipped: a later step must be able to say
   * `when: steps.validation.output.approved == 'true'`, and a skipped step
   * satisfies its dependents with no output at all.
   */
  private async applyApprovalOutcome(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'approval' }>,
    row: WorkflowStepRun,
    status: 'approved' | 'rejected' | 'expired',
    by: string | null,
    now: Date,
  ): Promise<void> {
    await this.engine.ports.journal('workflow.approval.resolved', {
      workflow: run.workflow,
      run: run.id,
      step: row.step_id,
      status,
      by,
      to: step.to,
    });
    const output = { status, approved: status === 'approved', by, at: now.toISOString() };
    if (status === 'approved') {
      await this.engine.finishStep(run.id, row.step_id, 'succeeded', output, now);
      return;
    }
    if (status === 'expired' && step.on_expire === 'continue') {
      await this.engine.finishStep(run.id, row.step_id, 'succeeded', output, now);
      return;
    }
    await this.engine.finishStep(
      run.id,
      row.step_id,
      'failed',
      output,
      now,
      status === 'expired'
        ? 'approbation expirée'
        : `approbation refusée${by === null ? '' : ` par ${by}`}`,
    );
  }

  /** Aggregate a `fan_out`'s answers once every branch has one. */
  private async pollFanOut(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'fan_out' }>,
    row: WorkflowStepRun,
    now: Date,
  ): Promise<void> {
    const output = parseJsonObject(row.output);
    const raw = output['branches'];
    const branches = Array.isArray(raw)
      ? (raw as { index: number; correlationId: string; item: unknown }[])
      : [];
    if (branches.length === 0) {
      await this.engine.finishStep(run.id, row.step_id, 'succeeded', { items: [] }, now);
      return;
    }
    const items: Record<string, unknown>[] = [];
    const failures: string[] = [];
    let pending = 0;
    for (const branch of branches) {
      let reply: unknown;
      try {
        reply = await this.engine.ports.readAskReply({
          agent: step.agent,
          correlationId: branch.correlationId,
        });
      } catch (error) {
        this.engine.log.error(`reponse ${branch.correlationId} illisible`, { error });
        pending += 1;
        continue;
      }
      if (reply === null || reply === undefined) {
        pending += 1;
        continue;
      }
      const validation = validateOutput(reply, step.output_schema);
      if (validation.ok) {
        items.push({ index: branch.index, item: branch.item, output: validation.value });
        continue;
      }
      failures.push(`élément ${String(branch.index)} : ${validation.errors.join(' ; ')}`);
      items.push({ index: branch.index, item: branch.item, error: validation.errors.join(' ; ') });
    }
    if (pending > 0) {
      if (this.waitedTooLong(run.id, step, output, now)) {
        await this.engine.finishStep(
          run.id,
          row.step_id,
          'failed',
          { items },
          now,
          `${String(pending)} élément(s) sans réponse dans le délai de l'étape`,
        );
      }
      return;
    }
    items.sort((a, b) => Number(a['index']) - Number(b['index']));
    if (failures.length > 0 && step.on_failure !== 'continue') {
      await this.engine.finishStep(
        run.id,
        row.step_id,
        'failed',
        { items },
        now,
        failures.join(' | '),
      );
      return;
    }
    await this.engine.finishStep(run.id, row.step_id, 'succeeded', { items }, now);
  }
}
