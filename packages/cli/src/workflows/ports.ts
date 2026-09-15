/**
 * The real side effects of {@link WorkflowEnginePorts} (plan lot 2, point 1:
 * « adaptateurs dans `packages/cli/src/workflows/*` pour ce qui touche aux
 * processus/Company »).
 *
 * Nothing here decides anything: the engine decided, this executes. What each
 * adapter is careful about:
 *
 * - **`runCommand` spawns our own binary, never a shell.** `execFile` with an
 *   argv array — no `sh -c`, so a definition cannot smuggle a pipe or a
 *   semicolon past the allowlist even if one somehow got through validation.
 *   The allowlist is re-checked HERE too: the engine trusts its registry, and
 *   this is the last place before a process actually starts.
 * - **`createTask` is idempotent by construction.** The task id is recorded
 *   in `workflows.sqlite` under the step's dedupe key, so a supervisor that
 *   restarts mid-step re-reads the same task instead of opening a second one.
 * - **`runCostUsd` reads the LEDGER**, not an estimate. A workflow's spend is
 *   the spend its Company tasks caused, and that is exactly what the host
 *   already books through `Company.recordSpend(…, taskId)` at the end of each
 *   turn. No new column, no second bookkeeping to keep in sync.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { emitAlert, readSuspension, WORKFLOW_SPEND_PREFIX } from '@aziz/agent-host';
import type { Actor, Company, Task } from '@aziz/company';
import {
  decideWorkflowApproval,
  getWorkflowApproval,
  markWorkflowApprovalNotified,
  upsertWorkflowApproval,
  readGlobalConfigDocument,
} from '@aziz/core';
import {
  isAllowedCommand,
  listDefinitions,
  setEnabled,
  type ApprovalState,
  type AskOutcome,
  type LoadedWorkflow,
  type NormalisedEvent,
  type NotifyInput,
  type NotifyOutcome,
  type TaskState,
  type WorkflowEnginePorts,
  type WorkflowStore,
} from '@aziz/workflows';

import { agentPaths } from '../home.js';
import type { WorkflowEventBus } from './event-bus.js';
import { sendAgentFrame } from './host-client.js';
import { workflowJournal } from './journal.js';

/** stdout kept from a `command` step (plan lot 2, point 3: 64 KB). */
export const COMMAND_STDOUT_CAP_BYTES = 64 * 1024;

/** Default wall-clock ceiling for a `command` step that declares no `timeout`. */
export const COMMAND_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

/** The goal and project every workflow-created task hangs under. */
export const WORKFLOW_GOAL_TITLE = 'Workflows';
export const WORKFLOW_PROJECT_TITLE = 'Workflows';

/**
 * The actor the engine acts as. A `human` kind on purpose: creating work for
 * *someone else* is a human privilege in `Company.authorize`, and the engine
 * is acting on a definition an admin installed, not on an agent's own
 * initiative.
 */
export const WORKFLOW_ACTOR: Actor = { name: 'system:workflows', kind: 'human' };

/**
 * `dist/main.js` — this repository's own `aziz` entry point.
 *
 * Two candidates, because this module runs from two places: `dist/workflows/`
 * in production, and `src/workflows/` under vitest. There is no `src/main.js`,
 * so the second candidate is the sibling `dist/` — the SAME compiled binary a
 * production supervisor spawns, which is the whole point: the tests must not
 * exercise a different entry point from the one the fleet runs.
 */
export function azizMainPath(): string {
  const compiled = fileURLToPath(new URL('../main.js', import.meta.url));
  if (existsSync(compiled)) {
    return compiled;
  }
  return fileURLToPath(new URL('../../dist/main.js', import.meta.url));
}

/** Split a validated `run:` string into argv. Whitespace only: there is no shell. */
export function commandArgv(run: string): string[] {
  return run
    .trim()
    .split(/\s+/)
    .filter((part) => part.length > 0)
    .slice(1);
}

/** Cut `text` to `COMMAND_STDOUT_CAP_BYTES`, counted in bytes, not characters. */
export function capStdout(text: string): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= COMMAND_STDOUT_CAP_BYTES) {
    return text;
  }
  return `${buffer.subarray(0, COMMAND_STDOUT_CAP_BYTES).toString('utf8')}\n[…tronqué]`;
}

/** Start of the current UTC calendar month, as an ISO instant. */
function startOfUtcMonth(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * `budgets.workflows_month_usd` in `config.json` (plan §6). Absent means "no
 * global ceiling", which is the documented default — the per-run
 * `limits.budget_usd` is mandatory anyway, so nothing is ever unbounded.
 */
export async function readWorkflowsMonthCap(azizHome: string): Promise<number | null> {
  const read = await readGlobalConfigDocument(azizHome);
  if (read.kind !== 'document') return null;
  const parsed = read.value;
  if (typeof parsed !== 'object' || parsed === null) return null;
  const budgets = (parsed as Record<string, unknown>)['budgets'];
  if (typeof budgets !== 'object' || budgets === null) return null;
  const cap = (budgets as Record<string, unknown>)['workflows_month_usd'];
  return typeof cap === 'number' && Number.isFinite(cap) && cap > 0 ? cap : null;
}

/** `state/workflow-replies/` — where a host files an agent's `workflow_reply`. */
export const WORKFLOW_REPLIES_DIR = 'workflow-replies';

/** `state/workflow-approvals/` — where a host files the outcome of a carried approval. */
export const WORKFLOW_APPROVAL_DECISIONS_DIR = 'workflow-approvals';

/** The file name a host gives one carried approval (mirrors `runtime.ts`). */
export function approvalDecisionFileName(approvalId: string): string {
  return `${approvalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

/**
 * The decision a carrying host recorded for `approvalId`, or `null` while
 * nobody has clicked.
 *
 * `HostApprovalGate` speaks `approved | denied | expired`; the fleet file
 * speaks `approved | rejected | expired`, because "rejected" is the word the
 * plan and the dashboard use for a workflow approval. The translation lives
 * here, once.
 */
async function readCarriedDecision(
  azizHome: string,
  agent: string,
  approvalId: string,
): Promise<{ status: 'approved' | 'rejected' | 'expired'; by: string; at: string } | null> {
  const file = join(
    agentPaths(azizHome, agent).stateDir,
    WORKFLOW_APPROVAL_DECISIONS_DIR,
    approvalDecisionFileName(approvalId),
  );
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const status = record['status'];
  const at = typeof record['at'] === 'string' ? record['at'] : new Date().toISOString();
  const by = typeof record['by'] === 'string' ? record['by'] : `agent:${agent}`;
  if (status === 'approved') return { status: 'approved', by, at };
  if (status === 'denied') return { status: 'rejected', by, at };
  if (status === 'expired') return { status: 'expired', by: 'system:workflows', at };
  return null;
}

export interface CliPortsOptions {
  readonly azizHome: string;
  readonly store: WorkflowStore;
  readonly company: Company;
  readonly bus: WorkflowEventBus;
  readonly now?: () => Date;
  /** Append to `workflow-audit.ndjson`? Only the engine-running process may (see `OpenWorkflowSessionOptions.mode`). */
  readonly journal?: boolean;
}

/** Build the ports the supervisor's engine runs on. */
export function createCliPorts(options: CliPortsOptions): WorkflowEnginePorts {
  const { azizHome, store, company, bus } = options;
  const now = options.now ?? ((): Date => new Date());

  /** The project workflow tasks hang under, created once and then reused. */
  const ensureProject = async (): Promise<string> => {
    const cached = store.getState('company.project');
    if (cached !== null && company.getProject(cached) !== null) {
      return cached;
    }
    const existing = company
      .listProjects()
      .find((project) => project.title === WORKFLOW_PROJECT_TITLE);
    if (existing !== undefined) {
      store.setState('company.project', existing.id);
      return existing.id;
    }
    const goal =
      company.listGoals().find((candidate) => candidate.title === WORKFLOW_GOAL_TITLE) ??
      (await company.createGoal(WORKFLOW_ACTOR, {
        title: WORKFLOW_GOAL_TITLE,
        why: "Le travail créé par les workflows planifiés, pour qu'il ait la même ascendance que le reste.",
      }));
    const project = await company.createProject(WORKFLOW_ACTOR, {
      goalId: goal.id,
      title: WORKFLOW_PROJECT_TITLE,
    });
    store.setState('company.project', project.id);
    return project.id;
  };

  const toTaskState = (task: Task): TaskState => ({
    id: task.id,
    status: task.status,
    notes: company.listTaskNotes(task.id).map((note) => note.note),
  });

  return {
    async loadRegistry(): Promise<readonly LoadedWorkflow[]> {
      const stored = await listDefinitions(azizHome);
      const out: LoadedWorkflow[] = [];
      for (const entry of stored) {
        const info = await stat(entry.path);
        out.push({ definition: entry.definition, path: entry.path, mtimeMs: info.mtimeMs });
      }
      return out;
    },

    async setEnabled(name: string, enabled: boolean): Promise<void> {
      await setEnabled(azizHome, name, enabled);
    },

    async pollEvents(): Promise<readonly NormalisedEvent[]> {
      return bus.poll();
    },

    async runCommand(
      input,
    ): Promise<{ exitCode: number; stdout: string; json?: unknown; error?: string }> {
      if (!isAllowedCommand(input.run)) {
        return { exitCode: -1, stdout: '', error: `commande hors liste blanche : ${input.run}` };
      }
      const argv = commandArgv(input.run);
      return new Promise((resolve) => {
        execFile(
          process.execPath,
          [azizMainPath(), ...argv],
          {
            env: { ...process.env, AZIZ_HOME: azizHome },
            encoding: 'utf8',
            maxBuffer: COMMAND_STDOUT_CAP_BYTES * 4,
            timeout: input.timeoutMs ?? COMMAND_DEFAULT_TIMEOUT_MS,
          },
          (error, stdout) => {
            const text = capStdout(stdout);
            if (error !== null) {
              const code = typeof error.code === 'number' ? error.code : 1;
              resolve(
                error.killed === true
                  ? { exitCode: code, stdout: text, error: 'délai de la commande dépassé' }
                  : { exitCode: code, stdout: text },
              );
              return;
            }
            let json: unknown;
            if (argv.includes('--json')) {
              try {
                json = JSON.parse(stdout) as unknown;
              } catch {
                json = undefined;
              }
            }
            resolve(
              json === undefined
                ? { exitCode: 0, stdout: text }
                : { exitCode: 0, stdout: text, json },
            );
          },
        );
      });
    },

    async createTask(input): Promise<TaskState> {
      const key = `company.task:${input.dedupeKey}`;
      const known = store.getState(key);
      if (known !== null) {
        const existing = company.getTask(known);
        if (existing !== null) {
          return toTaskState(existing);
        }
      }
      const projectId = await ensureProject();
      const task = await company.createTask(WORKFLOW_ACTOR, {
        projectId,
        title: input.title,
        description: input.description,
        assignee: input.agent,
      });
      // The tag plan lot 2 asks for, on the artefact an operator actually
      // reads: `aziz task show` now says which run and which step opened it.
      await company.addTaskNote(WORKFLOW_ACTOR, task.id, `workflow:${input.runId}/${input.stepId}`);
      if (input.playbook !== undefined) {
        await company.addTaskNote(WORKFLOW_ACTOR, task.id, `playbook:${input.playbook}`);
      }
      store.setState(key, task.id);
      return toTaskState(company.getTask(task.id) ?? task);
    },

    async readTask(taskId: string): Promise<TaskState | null> {
      const task = company.getTask(taskId);
      return Promise.resolve(task === null ? null : toTaskState(task));
    },

    async askAgent(input): Promise<AskOutcome> {
      const result = await sendAgentFrame(azizHome, input.agent, {
        kind: 'workflow_ask',
        correlationId: input.correlationId,
        prompt: input.prompt,
      });
      // A `queued: false` answer is a SUCCESS, not a failure: the inbox
      // deduplicated on the correlation id, which means this exact question is
      // already in front of the agent (a supervisor restart re-dispatching the
      // same attempt). Re-enqueueing would buy a second paid turn for the same
      // question.
      return result.ok ? { delivered: true } : { delivered: false, error: result.error };
    },

    async readAskReply(input): Promise<unknown> {
      const file = join(
        agentPaths(azizHome, input.agent).stateDir,
        WORKFLOW_REPLIES_DIR,
        `${input.correlationId}.json`,
      );
      let raw: string;
      try {
        raw = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return null;
        }
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // A torn write (the host was killed mid-`writeFile`) reads as "not
        // answered yet": the next turn rewrites the file, and the step's own
        // timeout is what stops an endless wait.
        return null;
      }
      if (typeof parsed !== 'object' || parsed === null) {
        return null;
      }
      return (parsed as { response?: unknown }).response ?? null;
    },

    async requestApproval(input): Promise<void> {
      await upsertWorkflowApproval(azizHome, {
        id: input.id,
        workflow: input.workflow,
        runId: input.runId,
        stepId: input.stepId,
        attempt: input.attempt,
        to: input.to,
        via: input.via,
        summary: input.summary,
        body: input.body,
        requestedAt: now().toISOString(),
        expiresAt: input.expiresAt,
        status: 'pending',
        by: null,
        at: null,
        notified: false,
      });
      if (input.via === null) {
        // A dashboard role needs no carrier: the request is already visible in
        // `/api/approvals` and answerable from the Approbations page.
        return;
      }
      const existing = await getWorkflowApproval(azizHome, input.id);
      if (existing?.notified === true) {
        return;
      }
      const result = await sendAgentFrame(azizHome, input.via, {
        kind: 'workflow_approval',
        approvalId: input.id,
        summary: input.summary,
        body: input.body,
        ...(input.expiresAt === null
          ? {}
          : { timeoutMs: Math.max(1, new Date(input.expiresAt).getTime() - now().getTime()) }),
      });
      if (result.ok) {
        await markWorkflowApprovalNotified(azizHome, input.id);
        return;
      }
      // The carrier is down. That is NOT a failure of the approval: the fleet
      // request stands, a human can still answer it from the dashboard, and
      // the next tick tries the carrier again.
      console.error(
        `aziz watch: approbation ${input.id} non portee par "${input.via}" : ${result.error}`,
      );
    },

    async readApproval(id: string): Promise<ApprovalState | null> {
      const entry = await getWorkflowApproval(azizHome, id);
      if (entry === null) {
        return null;
      }
      if (entry.status !== 'pending' || entry.via === null) {
        return { status: entry.status, by: entry.by, at: entry.at };
      }
      // The carrying host writes its gate's outcome to a file; fold it into
      // the fleet file, which stays the single source of truth.
      const decision = await readCarriedDecision(azizHome, entry.via, id);
      if (decision === null) {
        return { status: 'pending', by: entry.by, at: entry.at };
      }
      const applied = await decideWorkflowApproval(azizHome, id, decision.status, decision.by);
      if (applied.ok) {
        return { status: decision.status, by: decision.by, at: decision.at };
      }
      const fresh = await getWorkflowApproval(azizHome, id);
      return fresh === null ? null : { status: fresh.status, by: fresh.by, at: fresh.at };
    },

    async expireApproval(id: string): Promise<void> {
      await decideWorkflowApproval(azizHome, id, 'expired', 'system:workflows');
    },

    async notify(input: NotifyInput): Promise<NotifyOutcome> {
      const result: Record<string, unknown> = {};
      if (input.slack !== undefined) {
        const sent = await sendAgentFrame(
          azizHome,
          input.agent,
          { kind: 'slack_reply', channelId: input.slack.channel, text: input.slack.text },
          input.timeoutMs,
        );
        if (!sent.ok) {
          return { ok: false, error: `Slack : ${sent.error}` };
        }
        result['slack'] = sent.value ?? true;
      }
      if (input.mail !== undefined) {
        const sent = await sendAgentFrame(
          azizHome,
          input.agent,
          {
            kind: 'mail_send',
            to: input.mail.to,
            subject: input.mail.subject,
            body: input.mail.body,
          },
          input.timeoutMs,
        );
        if (!sent.ok) {
          return { ok: false, error: `mail : ${sent.error}` };
        }
        result['mail'] = sent.value ?? true;
      }
      return { ok: true, result };
    },

    async runCostUsd(input): Promise<number> {
      // Two attributions, summed together (threat model H3):
      //
      // - a Company TASK id, for a `task` step — how it always worked;
      // - the `workflow:<runId>.` prefix, for every turn an `ask` or a
      //   `fan_out` spent. Those steps open no task, so their cost used to be
      //   invisible here and `limits.budget_usd` never fired on a workflow
      //   made only of questions.
      const wanted = new Set(input.taskIds);
      const prefix = `${WORKFLOW_SPEND_PREFIX}${input.runId}.`;
      return Promise.resolve(
        company
          .listAllSpend()
          .filter(
            (row) =>
              row.task_id !== null && (wanted.has(row.task_id) || row.task_id.startsWith(prefix)),
          )
          .reduce((sum, row) => sum + row.usd, 0),
      );
    },

    async monthlyWorkflowBudget(): Promise<{ cap: number | null; spentUsd: number }> {
      const cap = await readWorkflowsMonthCap(azizHome);
      if (cap === null) {
        return { cap: null, spentUsd: 0 };
      }
      const since = startOfUtcMonth(now());
      // Every task opened by a run created this month, and what the ledger
      // booked against it. The month is the run's, not the spend row's: a run
      // started on the 31st that finishes on the 1st belongs to the budget it
      // was started under.
      // Threat model B6: which STEPS may name a task id is a property of the
      // definition, not of the output a model wrote. The definitions are read
      // once, here, rather than once per run.
      const taskStepsByWorkflow = new Map<string, Set<string>>();
      try {
        for (const stored of await listDefinitions(azizHome)) {
          taskStepsByWorkflow.set(
            stored.definition.name,
            new Set(
              stored.definition.steps.filter((step) => step.type === 'task').map((step) => step.id),
            ),
          );
        }
      } catch {
        // An unreadable registry means no task attribution this pass; the
        // `workflow:` rows below still count.
      }

      const wanted = new Set<string>();
      const prefixes: string[] = [];
      for (const run of store.listRuns({ limit: 1000 })) {
        if (run.created_at < since) {
          continue;
        }
        // Threat model H3: the `ask`/`fan_out` turns of this run count too.
        prefixes.push(`${WORKFLOW_SPEND_PREFIX}${run.id}.`);
        const taskSteps = taskStepsByWorkflow.get(run.workflow);
        if (taskSteps === undefined) continue;
        for (const step of store.listStepRuns(run.id)) {
          if (step.output === null || !taskSteps.has(step.step_id)) continue;
          try {
            const parsed = JSON.parse(step.output) as Record<string, unknown> | null;
            const taskId = parsed?.['taskId'];
            if (typeof taskId === 'string') {
              wanted.add(taskId);
            }
          } catch {
            // A torn output is not a cost; skip it.
          }
        }
      }
      const spentUsd = company
        .listAllSpend()
        .filter(
          (row) =>
            row.task_id !== null &&
            (wanted.has(row.task_id) ||
              prefixes.some((prefix) => row.task_id?.startsWith(prefix) === true)),
        )
        .reduce((sum, row) => sum + row.usd, 0);
      return { cap, spentUsd };
    },

    async isAgentSuspended(agent: string): Promise<boolean> {
      try {
        return (await readSuspension(agentPaths(azizHome, agent).stateDir)) !== null;
      } catch {
        return false;
      }
    },

    async journal(type: string, data: Record<string, unknown>): Promise<void> {
      if (options.journal !== true) return;
      try {
        const journal = await workflowJournal(azizHome);
        await journal.append({
          ts: now().toISOString(),
          agent: 'workflows',
          type,
          data,
        });
      } catch (error) {
        // Same posture as `watch.ts`: never swallowed silently, never fatal.
        // A broken engine journal must not stop a run that is already in
        // flight, and `aziz doctor` / the hourly verification are what turn a
        // broken chain into an alert.
        console.error(`aziz watch: echec append ${type} dans workflow-audit.ndjson`, error);
      }
    },

    async alert(input): Promise<void> {
      await emitAlert({
        azizHome,
        severity: input.severity === 'warning' ? 'warn' : input.severity,
        kind: input.kind,
        title: input.title,
        detail: input.detail,
        dedupeKey: input.dedupeKey,
      });
    },
  };
}

/** Whether `$AZIZ_HOME` has a `workflows/` directory at all (plan lot 2, point 1). */
export async function workflowsInstalled(azizHome: string): Promise<boolean> {
  try {
    return (await stat(join(azizHome, 'workflows'))).isDirectory();
  } catch {
    return false;
  }
}
