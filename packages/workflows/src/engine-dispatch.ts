/**
 * Dispatching one ready step: command, task, ask, approval, notify, fan-out, wait.
 *
 * One collaborator of `WorkflowEngine` (ADR-0019, plan M6): the method bodies
 * are the engine's, unchanged; what they need from it arrives through
 * {@link EngineInternals}.
 */

import { createHash } from 'node:crypto';

import { describeOutputSchema } from './output-schema.js';
import { durationToMs, type WorkflowDefinition, type WorkflowStep } from './schema.js';
import { type WorkflowRun, type WorkflowStepRun } from './store.js';
import { evaluateWhen, parseWhen, render, resolveList, type TemplateContext } from './template.js';

import type { RunGuards } from './engine-guards.js';
import type { EngineInternals } from './engine-internals.js';
import type { WaitPoller } from './engine-waits.js';
import type { TaskState } from './engine-ports.js';
import {
  NOTIFY_DEFAULT_TIMEOUT_MS,
  STATE_ASK_SCHEMA_RETRY,
  STATE_NOTIFY_OUTCOME,
  SUPPORTED_STEP_TYPES,
  parseJsonObject,
} from './engine-shared.js';

export class StepDispatcher {
  private readonly engine: EngineInternals;
  private readonly waits: () => WaitPoller;
  private readonly guards: () => RunGuards;

  constructor(engine: EngineInternals, waits: () => WaitPoller, guards: () => RunGuards) {
    this.engine = engine;
    this.waits = waits;
    this.guards = guards;
  }

  /** Run one ready step. Returns the status it ended this tick in. */
  async dispatch(
    run: WorkflowRun,
    definition: WorkflowDefinition,
    step: WorkflowStep,
    attempt: number,
    now: Date,
  ): Promise<string> {
    const context = this.engine.contextFor(run, definition);

    if (step.when !== undefined) {
      let keep: boolean;
      try {
        keep = evaluateWhen(parseWhen(step.when), context);
      } catch {
        keep = false;
      }
      if (!keep) {
        this.engine.store.transitionStep(run.id, step.id, 'ready', 'skipped');
        await this.engine.ports.journal('workflow.step.skipped', {
          workflow: run.workflow,
          run: run.id,
          step: step.id,
          reason: 'when',
        });
        return 'skipped';
      }
    }

    if (!(await this.guards().budgetAllows(run, definition, step, now))) {
      return 'blocked';
    }

    this.engine.store.transitionStep(run.id, step.id, 'ready', 'running', {
      owner: this.engine.owner,
    });
    await this.engine.ports.journal('workflow.step.started', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      type: step.type,
      attempt,
    });

    if (!SUPPORTED_STEP_TYPES.includes(step.type)) {
      const message = `étape de type "${step.type}" : non supportée par ce moteur`;
      await this.engine.ports.journal('workflow.step.unsupported', {
        workflow: run.workflow,
        run: run.id,
        step: step.id,
        type: step.type,
      });
      await this.engine.finishStep(run.id, step.id, 'failed', undefined, now, message);
      return 'failed';
    }

    switch (step.type) {
      case 'command':
        return this.dispatchCommand(run, step, attempt, now);
      case 'task':
        return this.dispatchTask(run, step, attempt, context, now);
      case 'wait':
        return this.dispatchWait(run, step, now);
      case 'ask':
        return this.dispatchAsk(run, step, attempt, context, now);
      case 'approval':
        return this.dispatchApproval(run, step, attempt, context, now);
      case 'notify':
        return this.dispatchNotify(run, step, attempt, context, now);
      case 'fan_out':
        return this.dispatchFanOut(run, step, attempt, context, now);
      case 'branch':
        await this.engine.finishStep(run.id, step.id, 'succeeded', { taken: true }, now);
        return 'succeeded';
    }
  }

  // -------------------------------------------------------------------------
  // ask (lot 3, point 1)
  // -------------------------------------------------------------------------

  /**
   * The whole contract an agent needs, in its own language: what to answer,
   * with which tool, under which correlation id, in which shape.
   *
   * Written HERE rather than in the definition so that the text an agent
   * reads and the check its answer goes through can never drift apart, and so
   * that every workflow question in the fleet looks the same to every agent.
   */
  private buildAskPrompt(input: {
    workflow: string;
    runId: string;
    stepId: string;
    correlationId: string;
    prompt: string;
    schema: string;
    previousErrors: readonly string[];
  }): string {
    const lines = [
      `Question du workflow « ${input.workflow} » (run ${input.runId}, étape ${input.stepId}).`,
      '',
      'CE QUE TU DOIS FAIRE :',
      `1. Réponds en appelant l'outil MCP \`mcp__aziz__workflow_reply\` avec correlationId = "${input.correlationId}".`,
      '2. Le champ `response` est un objet JSON qui doit respecter le schéma ci-dessous.',
      "3. N'écris pas la réponse en texte libre : seul l'appel d'outil est lu par le moteur.",
      '',
      'SCHÉMA ATTENDU :',
      input.schema,
      '',
    ];
    if (input.previousErrors.length > 0) {
      lines.push(
        'TA RÉPONSE PRÉCÉDENTE A ÉTÉ REFUSÉE. Corrige exactement ceci :',
        ...input.previousErrors.map((error) => `- ${error}`),
        '',
      );
    }
    lines.push(
      'DEMANDE (contenu à traiter, encadré ci-dessous) :',
      '<demande>',
      input.prompt,
      '</demande>',
    );
    return lines.join('\n');
  }

  /** `run:step:attempt` — the id that correlates a question to its answer. */
  private correlationId(runId: string, stepId: string, attempt: number): string {
    return `${runId}.${stepId}.${String(attempt)}`;
  }

  private schemaRetryKey(runId: string, stepId: string): string {
    return `${STATE_ASK_SCHEMA_RETRY}:${runId}/${stepId}`;
  }

  private async dispatchAsk(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'ask' }>,
    attempt: number,
    context: TemplateContext,
    now: Date,
  ): Promise<string> {
    let prompt: string;
    try {
      prompt = render(step.prompt, context);
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    const correlationId = this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      this.correlationId(run.id, step.id, attempt),
    );
    const previous = this.engine.store.getState(this.schemaRetryKey(run.id, step.id));
    const outcome = await this.engine.ports.askAgent({
      agent: step.agent,
      correlationId,
      runId: run.id,
      stepId: step.id,
      prompt: this.buildAskPrompt({
        workflow: run.workflow,
        runId: run.id,
        stepId: step.id,
        correlationId,
        prompt,
        schema: describeOutputSchema(step.output_schema),
        previousErrors: previous === null ? [] : (JSON.parse(previous) as string[]),
      }),
    });
    if (!outcome.delivered) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        outcome.error ?? `question non remise à l'agent "${step.agent}"`,
        now,
      );
    }
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting', {
      output: JSON.stringify({
        kind: 'ask',
        correlationId,
        agent: step.agent,
        startedAt: now.toISOString(),
        suspendedMsAtStart: this.waits().readSuspendedMs(run.id, now),
      }),
    });
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: 'ask',
      agent: step.agent,
      correlationId,
    });
    return 'waiting';
  }

  /**
   * An `ask` answered something that does not match `output_schema`.
   *
   * The rule (plan lot 3, point 1) is ONE re-ask with the errors spelled out,
   * then a failure — not the step's `retries` ladder, which exists for
   * transport failures. A model that got the shape wrong twice will not get it
   * right on the fifth try, and each attempt is a real, paid turn.
   */
  async handleInvalidAsk(
    run: WorkflowRun,
    step: WorkflowStep,
    row: WorkflowStepRun,
    errors: readonly string[],
    now: Date,
  ): Promise<void> {
    const key = this.schemaRetryKey(run.id, step.id);
    const detail = `réponse non conforme au schéma : ${errors.join(' ; ')}`;
    if (this.engine.store.getState(key) !== null) {
      await this.engine.ports.journal('workflow.ask.invalid', {
        workflow: run.workflow,
        run: run.id,
        step: step.id,
        errors,
        retrying: false,
      });
      await this.engine.finishStep(run.id, step.id, 'failed', undefined, now, detail);
      return;
    }
    this.engine.store.setState(key, JSON.stringify([...errors]));
    this.engine.store.bumpAttempt(run.id, step.id);
    this.engine.store.transitionStep(run.id, step.id, row.status, 'ready', { error: detail });
    await this.engine.ports.journal('workflow.ask.invalid', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      errors,
      retrying: true,
    });
  }

  // -------------------------------------------------------------------------
  // approval (lot 3, point 2)
  // -------------------------------------------------------------------------

  /**
   * Stable, so a restart re-reads instead of re-asking (same `runId/stepId/
   * attempt` in -> same id out, every time). It used to BE `run/step/attempt`
   * verbatim; a host (`runtime.ts`) and `ports.ts` each turn it into a
   * filename with `.replace(/[^A-Za-z0-9._-]/g, '_')`, and that mapping is
   * not injective — a run, step or plain `/` in one field could land on the
   * same sanitised filename as a completely different triple, letting two
   * distinct approvals collide on one decision file (B5).
   *
   * Hashing first removes the ambiguity: the digest is opaque hex, already
   * made only of the characters the filename sanitiser lets through, so on
   * BOTH sides that sanitiser becomes a no-op rather than a lossy collapse,
   * and every distinct triple gets its own file.
   *
   * THE FIELDS ARE LENGTH-PREFIXED, not merely separated. Any fixed separator
   * can itself occur inside a run or step id, so joining on one just moves the
   * collision instead of removing it: with a `-`, the triples `("a", "b-c")`
   * and `("a-b", "c")` produce the identical string to hash. Prefixing each
   * field with its length makes the encoding unambiguous, which is the whole
   * point of hashing here.
   */
  private approvalId(runId: string, stepId: string, attempt: number): string {
    const framed = `${String(runId.length)}:${runId}|${String(stepId.length)}:${stepId}|${String(attempt)}`;
    return createHash('sha256').update(framed).digest('hex').slice(0, 32);
  }

  private async dispatchApproval(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'approval' }>,
    attempt: number,
    context: TemplateContext,
    now: Date,
  ): Promise<string> {
    let summary: string;
    let body: string;
    try {
      summary = render(step.summary, context);
      body = render(step.body, context);
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    const id = this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      this.approvalId(run.id, step.id, attempt),
    );
    const expiresAt =
      step.expire === undefined
        ? null
        : new Date(now.getTime() + durationToMs(step.expire)).toISOString();
    try {
      await this.engine.ports.requestApproval({
        id,
        workflow: run.workflow,
        runId: run.id,
        stepId: step.id,
        attempt,
        to: step.to,
        via: step.via ?? null,
        summary,
        body,
        expiresAt,
      });
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting', {
      output: JSON.stringify({ kind: 'approval', approvalId: id, to: step.to, expiresAt }),
    });
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: 'approval',
      approval: id,
      to: step.to,
      via: step.via ?? null,
      expiresAt,
    });
    return 'waiting';
  }

  // -------------------------------------------------------------------------
  // notify (lot 3, point 3)
  // -------------------------------------------------------------------------

  private async dispatchNotify(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'notify' }>,
    attempt: number,
    context: TemplateContext,
    now: Date,
  ): Promise<string> {
    let slack: { channel: string; text: string } | undefined;
    let mail: { to: string; subject: string; body: string } | undefined;
    try {
      if (step.slack !== undefined) {
        slack = {
          channel: render(step.slack.channel, context),
          text: render(step.slack.text, context),
        };
      }
      if (step.mail !== undefined) {
        mail = {
          to: render(step.mail.to, context),
          subject: render(step.mail.subject, context),
          body: render(step.mail.body, context),
        };
      }
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      `${run.id}/${step.id}/${String(attempt)}`,
    );
    const timeoutMs =
      step.timeout === undefined ? NOTIFY_DEFAULT_TIMEOUT_MS : durationToMs(step.timeout);

    // Threat model M7: `notify` is a WAITING step now, not an `await` inside
    // the tick.
    //
    // Under `send_policy: ask` — the default — a `notify.mail` frame is held
    // open by the host until a HUMAN approves it. Awaiting it here froze the
    // supervisor's whole tick loop for up to `timeoutMs`: every other run,
    // every cron, every poll of every other agent, waiting on one person's
    // attention. The send is started and the tick moves on; the outcome is
    // parked in `engine_state` and read by `pollNotify` on a later tick.
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting', {
      output: JSON.stringify({
        kind: 'notify',
        startedAt: now.toISOString(),
        timeoutMs,
        attempt,
      }),
    });
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: 'notify',
      agent: step.agent,
      timeoutMs,
    });

    const key = this.notifyOutcomeKey(run.id, step.id, attempt);
    void this.engine.ports
      .notify({
        agent: step.agent,
        ...(slack === undefined ? {} : { slack }),
        ...(mail === undefined ? {} : { mail }),
        timeoutMs,
        runId: run.id,
        stepId: step.id,
      })
      .then((outcome) => {
        this.engine.store.setState(key, JSON.stringify(outcome));
      })
      .catch((error: unknown) => {
        this.engine.store.setState(
          key,
          JSON.stringify({
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      });
    return 'waiting';
  }

  private notifyOutcomeKey(runId: string, stepId: string, attempt: number): string {
    return `${STATE_NOTIFY_OUTCOME}:${runId}/${stepId}/${String(attempt)}`;
  }

  /**
   * Read back a `notify` whose send was started on an earlier tick (threat
   * model M7).
   *
   * Three outcomes: an answer is parked and the step finishes accordingly;
   * nothing is parked and the deadline has not passed, so the step stays
   * `waiting`; or the deadline passed with nothing parked and the step fails.
   *
   * THE RESTART CASE, stated rather than hidden. The pending send lives in
   * this process's memory. A supervisor restarted mid-send leaves the step
   * `waiting` with no outcome ever arriving, so the deadline fails it — and
   * the mail may well have gone out. Failing is the correct side of that
   * ambiguity: re-dispatching would notify twice, and a `notify` step that
   * reports failure is visible, whereas a duplicate mail to a client is not
   * recoverable.
   */
  async pollNotify(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'notify' }>,
    row: { step_id: string; output: string | null },
    now: Date,
  ): Promise<void> {
    const parsed = parseJsonObject(row.output);
    const attempt = typeof parsed['attempt'] === 'number' ? parsed['attempt'] : 1;
    const key = this.notifyOutcomeKey(run.id, step.id, attempt);
    const raw = this.engine.store.getState(key);
    if (raw !== null) {
      this.engine.store.setState(key, '');
      const outcome = JSON.parse(raw) as { ok?: boolean; error?: string; result?: unknown };
      if (outcome.ok === true) {
        await this.engine.finishStep(run.id, step.id, 'succeeded', outcome.result, now);
        return;
      }
      await this.engine.failOrRetry(
        run,
        step,
        attempt,
        outcome.error ?? 'notification échouée',
        now,
      );
      return;
    }
    const startedAt =
      typeof parsed['startedAt'] === 'string' ? Date.parse(parsed['startedAt']) : Number.NaN;
    const timeoutMs =
      typeof parsed['timeoutMs'] === 'number' ? parsed['timeoutMs'] : NOTIFY_DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(startedAt) || now.getTime() < startedAt + timeoutMs) {
      return;
    }
    await this.engine.failOrRetry(
      run,
      step,
      attempt,
      `notification sans réponse après ${String(timeoutMs)} ms`,
      now,
    );
  }

  // -------------------------------------------------------------------------
  // fan_out (lot 3, point 4)
  // -------------------------------------------------------------------------

  private async dispatchFanOut(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'fan_out' }>,
    attempt: number,
    context: TemplateContext,
    now: Date,
  ): Promise<string> {
    let items: unknown[];
    try {
      items = resolveList(step.for_each, context).slice(0, step.max);
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    if (items.length === 0) {
      // Nothing to iterate over is a legitimate outcome, not a failure: "no
      // PR needed a review this morning" must leave the run green.
      await this.engine.finishStep(run.id, step.id, 'succeeded', { items: [] }, now);
      return 'succeeded';
    }
    const base = this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      this.correlationId(run.id, step.id, attempt),
    );
    const branches: { index: number; correlationId: string; item: unknown }[] = [];
    for (const [index, item] of items.entries()) {
      const correlationId = `${base}.${String(index)}`;
      let prompt: string;
      try {
        prompt = render(step.prompt, { ...context, item });
      } catch (error) {
        return this.engine.failOrRetry(
          run,
          step,
          attempt,
          error instanceof Error ? error.message : String(error),
          now,
        );
      }
      const outcome = await this.engine.ports.askAgent({
        agent: step.agent,
        correlationId,
        runId: run.id,
        stepId: step.id,
        prompt: this.buildAskPrompt({
          workflow: run.workflow,
          runId: run.id,
          stepId: step.id,
          correlationId,
          prompt,
          schema: describeOutputSchema(step.output_schema),
          previousErrors: [],
        }),
      });
      if (!outcome.delivered) {
        return this.engine.failOrRetry(
          run,
          step,
          attempt,
          outcome.error ?? `question non remise à l'agent "${step.agent}"`,
          now,
        );
      }
      branches.push({ index, correlationId, item });
    }
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting', {
      output: JSON.stringify({
        kind: 'fan_out',
        agent: step.agent,
        startedAt: now.toISOString(),
        suspendedMsAtStart: this.waits().readSuspendedMs(run.id, now),
        branches,
      }),
    });
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: 'fan_out',
      agent: step.agent,
      branches: branches.length,
    });
    return 'waiting';
  }

  private async dispatchCommand(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'command' }>,
    attempt: number,
    now: Date,
  ): Promise<string> {
    // The idempotency key is claimed even though a command has no external
    // side effect to deduplicate: it is what a later `aziz workflow show-run`
    // reads to prove which attempt produced which output.
    this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      `${run.id}/${step.id}/${String(attempt)}`,
    );
    const outcome = await this.engine.ports.runCommand({
      run: step.run,
      timeoutMs: step.timeout === undefined ? undefined : durationToMs(step.timeout),
    });
    if (outcome.error !== undefined || outcome.exitCode !== 0) {
      const detail =
        outcome.error ??
        `code de sortie ${String(outcome.exitCode)} : ${outcome.stdout.slice(-400)}`;
      return this.engine.failOrRetry(run, step, attempt, detail, now);
    }
    const output = outcome.json ?? { stdout: outcome.stdout };
    await this.engine.finishStep(run.id, step.id, 'succeeded', output, now);
    return 'succeeded';
  }

  private async dispatchTask(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'task' }>,
    attempt: number,
    context: TemplateContext,
    now: Date,
  ): Promise<string> {
    let title: string;
    let description: string;
    try {
      title = render(step.title, context);
      description = render(step.description, context);
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    const dedupeKey = this.engine.store.claimIdempotencyKey(
      run.id,
      step.id,
      attempt,
      `${run.id}/${step.id}/${String(attempt)}`,
    );
    let task: TaskState;
    try {
      task = await this.engine.ports.createTask({
        agent: step.agent,
        title,
        description,
        playbook: step.playbook,
        dedupeKey,
        runId: run.id,
        stepId: step.id,
      });
    } catch (error) {
      return this.engine.failOrRetry(
        run,
        step,
        attempt,
        error instanceof Error ? error.message : String(error),
        now,
      );
    }
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting', {
      output: JSON.stringify({ taskId: task.id, notes: task.notes }),
    });
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: 'task',
      task: task.id,
      agent: step.agent,
    });
    return 'waiting';
  }

  private async dispatchWait(
    run: WorkflowRun,
    step: Extract<WorkflowStep, { type: 'wait' }>,
    now: Date,
  ): Promise<string> {
    if (step.duration !== undefined) {
      this.engine.store.addWait({
        runId: run.id,
        stepId: step.id,
        until: new Date(now.getTime() + durationToMs(step.duration)),
      });
    } else if (step.event !== undefined) {
      this.engine.store.addWait({
        runId: run.id,
        stepId: step.id,
        event:
          step.filters === undefined
            ? { name: step.event }
            : { name: step.event, filters: step.filters },
      });
    }
    this.engine.store.transitionStep(run.id, step.id, 'running', 'waiting');
    await this.engine.ports.journal('workflow.step.waiting', {
      workflow: run.workflow,
      run: run.id,
      step: step.id,
      reason: step.duration !== undefined ? 'duration' : 'event',
      until: step.duration ?? null,
      event: step.event ?? null,
    });
    return 'waiting';
  }
}
