/**
 * Team-state digest injected into the system prompt of every CONVERSATION
 * turn (docs/plans/agents-behavior.md, volet 2 point 2): the agent otherwise
 * answers a human without knowing what the team is actually doing.
 *
 * Built from the real `Company` OS — never a cache — and recomputed by
 * {@link AgentRuntime.runTurn} on every turn, exactly like the memory digest:
 * a snapshot taken once at start would go stale the moment a human moves a
 * task or the agent's own peer finishes one.
 */

import type { Company, Task } from '@aziz/company';
import type { AuditEvent, EventJournal } from '@aziz/core';

/** Approximate token cost of `text`, per the project's convention: length / 4. */
function approxTokens(text: string): number {
  return Math.floor(text.length / 4);
}

/** How many of the company's most recent `company.*` events to summarize. */
const RECENT_EVENTS = 3;

/**
 * How many of the journal's most recent events (of ANY type) to scan for
 * `company.*` ones, via {@link EventJournal.readTail} rather than a full
 * `read()` -- a journal accumulates every event over an agent's lifetime
 * (tens of thousands after a while), and this digest only ever needs the
 * last handful of `company.*` events, not the whole history.
 */
const JOURNAL_TAIL_WINDOW = 200;

/** Default token budget (~600, plan point 2): small on purpose — a per-turn cost, not a knowledge base. */
export const TEAM_BRIEF_MAX_TOKENS = 600;

function formatTask(task: Task): string {
  return `- ${task.title} (assignee: ${task.assignee ?? 'personne'}, statut: ${task.status})`;
}

function formatEvent(event: AuditEvent): string {
  return `- ${event.type} (${event.agent})`;
}

/**
 * Build the compact team-state digest for `agentName`: active goals
 * (title + why), tasks `in_progress`/`review` assigned to `agentName` OR one
 * of `peers`, and — when `journal` is given — the last {@link RECENT_EVENTS}
 * `company.*` events. Bounded to approximately `maxTokens` (default
 * {@link TEAM_BRIEF_MAX_TOKENS}), dropping the least essential section
 * (events, then tasks) first.
 *
 * @param peers Names of the declared colleague agents (`slack.peer_agents`
 *   entries' `name`), whose in_progress/review work is shown alongside this
 *   agent's own.
 * @param journal When given, recent `company.*` events are summarized too.
 *   Omitted entirely (no error) when absent.
 * @returns `''` when there is nothing worth injecting — an empty header would
 *   spend context on a block saying nothing, exactly like the memory digest.
 */
export async function buildTeamBrief(
  company: Company,
  agentName: string,
  peers: readonly string[],
  journal?: EventJournal,
  maxTokens: number = TEAM_BRIEF_MAX_TOKENS,
): Promise<string> {
  const relevant = new Set([agentName, ...peers]);

  const goals = company.listGoals({ status: 'active' });
  const tasks = [
    ...company.listTasks({ status: 'in_progress' }),
    ...company.listTasks({ status: 'review' }),
  ].filter((task): task is Task & { assignee: string } => {
    return task.assignee !== null && relevant.has(task.assignee);
  });

  const events =
    journal === undefined
      ? []
      : (await journal.readTail(JOURNAL_TAIL_WINDOW))
          .filter((event) => event.type.startsWith('company.'))
          .slice(-RECENT_EVENTS)
          .reverse();

  if (goals.length === 0 && tasks.length === 0 && events.length === 0) {
    return '';
  }

  const lines = ["Etat de l'equipe :"];
  if (goals.length > 0) {
    lines.push('', 'Objectifs actifs :');
    for (const goal of goals) lines.push(`- ${goal.title} — ${goal.why}`);
  }
  if (tasks.length > 0) {
    lines.push('', 'Taches en cours (moi et mes collegues) :');
    for (const task of tasks) lines.push(formatTask(task));
  }
  if (events.length > 0) {
    lines.push('', 'Derniers evenements notables :');
    for (const event of events) lines.push(formatEvent(event));
  }

  // Drop lines from the end until the digest fits the budget — the header
  // and the earliest sections (goals, then tasks) are the most valuable, so
  // whatever gets cut is whatever was appended last (events, then tasks).
  let text = lines.join('\n');
  while (approxTokens(text) > maxTokens && lines.length > 1) {
    lines.pop();
    text = lines.join('\n');
  }
  return text;
}
