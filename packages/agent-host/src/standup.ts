/**
 * Daily standup (phase 3, lot E — plan Décision §5, Révision 2 §12).
 *
 * `buildStandup` aggregates a factual, French-language summary directly from
 * the agent's {@link EventJournal} — no `claude` session involved, so the
 * result is deterministic and unit-testable. Polishing the text with a model
 * pass is an explicitly deferred follow-up (plan rev. 2, §12: "la rétro
 * nocturne en est l'embryon").
 *
 * Event types read here are the ones already emitted elsewhere in the
 * codebase (`packages/company/src/company.ts`, `packages/agent-host/src/
 * approval-gate.ts`): `company.task.status`, `approval.granted`,
 * `approval.denied`, `company.spend.recorded`. One event type has no emitter
 * yet as of this lot — {@link PR_OPENED_EVENT_TYPE} — because the autonomy
 * loop that would open a PR belongs to lot D; it is exported here so that
 * wiring (lot G) has a single, documented name to emit under.
 */

import type { AuditEvent, EventJournal } from '@aziz/core';

/**
 * Event type a task-opens-a-PR emitter should append, with
 * `data: { task, repo, url }`. No emitter exists yet in this lot; see the
 * module doc.
 */
export const PR_OPENED_EVENT_TYPE = 'company.task.pr_opened';

/** One pull request surfaced in a standup, from a {@link PR_OPENED_EVENT_TYPE} event. */
export interface StandupPr {
  task: string | null;
  repo: string | null;
  url: string;
}

/** Structured result of {@link buildStandup}; `text` is the rendered French summary. */
export interface StandupSummary {
  since: string;
  until: string;
  tasksDone: string[];
  tasksInProgress: string[];
  tasksBlocked: string[];
  prs: StandupPr[];
  approvalsGranted: number;
  approvalsDenied: number;
  totalCostUsd: number;
  text: string;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function formatUsd(amount: number): string {
  return `${amount.toFixed(2)} $`;
}

function renderList(label: string, taskIds: string[]): string {
  if (taskIds.length === 0) {
    return `${label} : aucune`;
  }
  return `${label} (${String(taskIds.length)}) : ${taskIds.join(', ')}`;
}

/**
 * Aggregate every event since `since` into a factual French standup.
 *
 * Task status is resolved from the *last* `company.task.status` event seen
 * per task id within the window — a task that went `in_progress` and then
 * `done` in the same window is reported once, as `done`.
 *
 * @param journal The agent's event journal.
 * @param since Only events with `ts >= since` are considered.
 */
export async function buildStandup(journal: EventJournal, since: Date): Promise<StandupSummary> {
  const allEvents = await journal.read();
  const sinceIso = since.toISOString();
  const events = allEvents.filter((event: AuditEvent) => event.ts >= sinceIso);

  const lastStatusByTask = new Map<string, string>();
  const prs: StandupPr[] = [];
  let approvalsGranted = 0;
  let approvalsDenied = 0;
  let totalCostUsd = 0;

  for (const event of events) {
    switch (event.type) {
      case 'company.task.status': {
        const task = asString(event.data['task']);
        const to = asString(event.data['to']);
        if (task !== null && to !== null) {
          lastStatusByTask.set(task, to);
        }
        break;
      }
      case PR_OPENED_EVENT_TYPE: {
        const url = asString(event.data['url']);
        if (url !== null) {
          prs.push({
            task: asString(event.data['task']),
            repo: asString(event.data['repo']),
            url,
          });
        }
        break;
      }
      case 'approval.granted':
        approvalsGranted += 1;
        break;
      case 'approval.denied':
        approvalsDenied += 1;
        break;
      case 'company.spend.recorded':
        totalCostUsd += asNumber(event.data['usd']);
        break;
      default:
        break;
    }
  }

  const tasksDone: string[] = [];
  const tasksInProgress: string[] = [];
  const tasksBlocked: string[] = [];
  for (const [task, status] of lastStatusByTask) {
    if (status === 'done') {
      tasksDone.push(task);
    } else if (status === 'in_progress') {
      tasksInProgress.push(task);
    } else if (status === 'blocked') {
      tasksBlocked.push(task);
    }
  }
  tasksDone.sort();
  tasksInProgress.sort();
  tasksBlocked.sort();

  const until = new Date().toISOString();
  const lines = [
    `Standup du ${since.toISOString()} au ${until}`,
    renderList('Tâches terminées', tasksDone),
    renderList('Tâches en cours', tasksInProgress),
    renderList('Tâches bloquées', tasksBlocked),
    prs.length === 0
      ? 'PR : aucune'
      : `PR (${String(prs.length)}) : ${prs.map((pr) => pr.url).join(', ')}`,
    `Approbations : ${String(approvalsGranted)} accordée(s), ${String(approvalsDenied)} refusée(s)`,
    `Coût total : ${formatUsd(totalCostUsd)}`,
  ];

  return {
    since: since.toISOString(),
    until,
    tasksDone,
    tasksInProgress,
    tasksBlocked,
    prs,
    approvalsGranted,
    approvalsDenied,
    totalCostUsd,
    text: lines.join('\n'),
  };
}
