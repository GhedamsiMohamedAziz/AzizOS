/**
 * The engine's ports and options (ADR-0019, plan M6): everything the engine
 * needs from the outside world, as interfaces, so the whole engine can be
 * exercised against a real store and real ports. Split out of `engine.ts`
 * with no change; `engine.ts` re-exports every name.
 */

import type { Oplog } from '@aziz/core';

import type { WorkflowDefinition, WorkflowEventName } from './schema.js';
import type { WorkflowStore } from './store.js';

/** One definition as the engine sees it, plus what tells the engine it changed. */
export interface LoadedWorkflow {
  readonly definition: WorkflowDefinition;
  /** Absolute path of the file it came from. */
  readonly path: string;
  /** `mtimeMs` of that file — the reload signal (plan lot 2, point 2a). */
  readonly mtimeMs: number;
}

/** A fleet event, normalised (plan lot 2, point 4). */
export interface NormalisedEvent {
  readonly type: WorkflowEventName;
  /** ISO-8601. */
  readonly at: string;
  /** The agent the event is about, when there is one. */
  readonly agent: string | null;
  readonly data: Readonly<Record<string, unknown>>;
}

/** What a spawned `aziz …` command produced. */
export interface CommandOutcome {
  readonly exitCode: number;
  /** stdout, already bounded by the adapter. */
  readonly stdout: string;
  /** Parsed stdout when the command was asked for `--json` and produced valid JSON. */
  readonly json?: unknown;
  /** Set when the command could not be spawned at all, or timed out. */
  readonly error?: string;
}

/** Where a Company task stands, as the engine needs to see it. */
export interface TaskState {
  readonly id: string;
  readonly status: string;
  readonly notes: readonly string[];
}

/** Severity of an operator alert the engine raises. */
export type EngineAlertSeverity = 'info' | 'warning' | 'critical';

/** Whether a question actually reached the agent's inbox. */
export interface AskOutcome {
  readonly delivered: boolean;
  /** Why not, when it did not. */
  readonly error?: string;
}

/** Where a human approval stands, as the engine needs to see it. */
export interface ApprovalState {
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired';
  readonly by: string | null;
  readonly at: string | null;
}

/** What a `notify` step asked to be sent, through the agent named in the step. */
export interface NotifyInput {
  readonly agent: string;
  readonly slack?: { channel: string; text: string };
  readonly mail?: { to: string; subject: string; body: string };
  readonly timeoutMs: number;
  readonly runId: string;
  readonly stepId: string;
}

/** What one `notify` produced. */
export type NotifyOutcome =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

/**
 * Everything the engine cannot do by itself. Every method is real work
 * against real state — there is no in-memory implementation of this
 * interface anywhere in the repository, including in the tests.
 */
export interface WorkflowEnginePorts {
  /** Every installed definition, with the mtime that says whether it moved. */
  loadRegistry(): Promise<readonly LoadedWorkflow[]>;
  /** Flip `enabled:` on a stored definition (the circuit breaker's hand). */
  setEnabled(name: string, enabled: boolean): Promise<void>;
  /** Fleet events not yet seen, oldest first. The adapter owns the cursor. */
  pollEvents(): Promise<readonly NormalisedEvent[]>;
  /** Spawn one allowlisted `aziz …` command. */
  runCommand(input: { run: string; timeoutMs: number | undefined }): Promise<CommandOutcome>;
  /**
   * Create the Company task of a `task` step, idempotently: called twice with
   * the same `dedupeKey`, it must return the SAME task.
   */
  createTask(input: {
    agent: string;
    title: string;
    description: string;
    playbook: string | undefined;
    dedupeKey: string;
    runId: string;
    stepId: string;
  }): Promise<TaskState>;
  /** Read one Company task, or `null` when it no longer exists. */
  readTask(taskId: string): Promise<TaskState | null>;
  /**
   * Ask `agent` a question, as a system message in its own inbox
   * (`enqueueSystem`), and return without waiting for the answer.
   *
   * Idempotent on `correlationId`: called twice (a supervisor restarted
   * mid-step) it must enqueue ONE message, never a second turn.
   */
  askAgent(input: {
    agent: string;
    correlationId: string;
    prompt: string;
    runId: string;
    stepId: string;
  }): Promise<AskOutcome>;
  /**
   * The structured answer `agent` wrote for `correlationId`, or `null` while
   * it has not answered. Whatever carries it must survive a restart of BOTH
   * processes — the engine polls this on every tick, for hours if need be.
   */
  readAskReply(input: { agent: string; correlationId: string }): Promise<unknown>;
  /**
   * Raise one human approval, idempotently on `id`. `via` names the agent
   * that carries a `slack:`/`mail:` request to a human; a dashboard role has
   * no carrier and is answered from the dashboard (or `aziz approvals`).
   */
  requestApproval(input: {
    id: string;
    workflow: string;
    runId: string;
    stepId: string;
    attempt: number;
    to: string;
    via: string | null;
    summary: string;
    body: string;
    expiresAt: string | null;
  }): Promise<void>;
  /** Where an approval stands, or `null` when the row is gone. */
  readApproval(id: string): Promise<ApprovalState | null>;
  /**
   * Record that an approval expired. The ENGINE owns that clock (it is the
   * one that knows the step's `expire`), so this writes a decision rather
   * than asking for one.
   */
  expireApproval(id: string): Promise<void>;
  /** Send a Slack message and/or a mail THROUGH an agent's own host. */
  notify(input: NotifyInput): Promise<NotifyOutcome>;
  /** What the LEDGER says this run has spent, in dollars. */
  runCostUsd(input: { runId: string; taskIds: readonly string[] }): Promise<number>;
  /**
   * The global monthly ceiling from `config.json`
   * (`budgets.workflows_month_usd`) and what workflows have spent against it
   * this month. `cap: null` means no global ceiling is configured.
   */
  monthlyWorkflowBudget(): Promise<{ cap: number | null; spentUsd: number }>;
  /** Whether `agent` is suspended for a subscription rate limit right now. */
  isAgentSuspended(agent: string): Promise<boolean>;
  /** Append one event to `workflow-audit.ndjson`. */
  journal(type: string, data: Record<string, unknown>): Promise<void>;
  /** Raise one operator alert. */
  alert(input: {
    severity: EngineAlertSeverity;
    kind: string;
    title: string;
    detail: string;
    dedupeKey: string;
  }): Promise<void>;
}

export interface WorkflowEngineOptions {
  /** Where the engine's own diagnostics go; defaults to the process oplog named `aziz watch`. */
  log?: Oplog | undefined;
  readonly store: WorkflowStore;
  readonly ports: WorkflowEnginePorts;
  /** Injected so a test can drive months of cron in milliseconds. */
  readonly now?: () => Date;
  /**
   * Identifies this engine instance in `step_runs.owner`. Two supervisors
   * must never share one, or {@link WorkflowStore.resumeAfterRestart} could
   * not tell a live claim from an abandoned one.
   */
  readonly owner?: string;
  /** How often {@link start} ticks. Capped at {@link MAX_TICK_INTERVAL_MS}. */
  readonly tickIntervalMs?: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The engine ticks at the supervisor's interval, or every 30 s, whichever is
 * SHORTER (plan lot 2, point 2). A supervisor configured with a five-minute
 * interval would otherwise make a `wait: 30s` mean five minutes.
 */
