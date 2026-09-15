/**
 * `aziz report weekly [--json|--markdown]` (lot « Tâches ++ » §4).
 *
 * The week, assembled ONCE from the sources that already exist, so the
 * `rapport-hebdo` workflow's `ask` step receives facts instead of rebuilding
 * them from a prompt:
 *
 * | Ligne du rapport      | Source, telle quelle                                     |
 * | --------------------- | -------------------------------------------------------- |
 * | tâches terminées      | `company-audit.ndjson`, `company.task.status` → `done`    |
 * | tâches créées         | `company-audit.ndjson`, `company.task.created`           |
 * | tâches passées en retard | `company-audit.ndjson`, `company.task.overdue`        |
 * | PR fusionnées         | le journal de chaque agent, `task.completed_by_merge`     |
 * | coût par agent        | le ledger de la company (`spend`), la même table que `aziz cost` |
 * | leçons de la semaine  | `state/memory.sqlite` de chaque agent, scope `lessons`    |
 *
 * NO NEW SOURCE OF TRUTH, and no second way to count anything: the cost comes
 * from the very ledger `aziz cost` aggregates, and "a PR landed" is the same
 * `task.completed_by_merge` line the workflow event bus already calls
 * `pr.merged`. This command is a READ: it opens the company database, reads
 * journals, and writes nothing anywhere.
 *
 * Attribution is per AGENT, and an event is attributed to the agent the work
 * belongs to (the task's assignee), not to whoever typed the command -- a
 * human closing an agent's task still credits the agent, which is what a
 * weekly report is for.
 */

import { join } from 'node:path';

import type { Command } from 'commander';
import type { SpendRow, Task } from '@aziz/company';
import { SqliteMemoryBackend } from '@aziz/memory';

import { COMPANY_JOURNAL_FILE, openCompany } from '../company-store.js';
import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';
import { readJournalLines } from './cost.js';

/** The window the report covers, in days. */
export const WEEKLY_WINDOW_DAYS = 7;

/** Most recent lessons kept per agent — a report, not a memory dump. */
const LESSONS_PER_AGENT = 5;

/** One agent's line in the weekly table. */
export interface WeeklyAgentRow {
  agent: string;
  tasks_done: number;
  tasks_created: number;
  tasks_overdue: number;
  prs_merged: number;
  cost_usd: number;
}

/** One pull request that landed during the window. */
export interface WeeklyMergedPr {
  agent: string;
  task: string | null;
  url: string | null;
  at: string;
}

/** One task still open and past its deadline at the moment the report ran. */
export interface WeeklyOverdueTask {
  task: string;
  title: string;
  assignee: string | null;
  due_at: string;
  status: string;
}

/** One `lessons`-scope memory note written during the window. */
export interface WeeklyLesson {
  agent: string;
  key: string;
  content: string;
  updated_at: string;
}

/**
 * What `aziz report weekly --json` prints, and therefore what a workflow's
 * `command` step reads as `steps.<id>.output`.
 */
export interface WeeklyReport {
  since: string;
  until: string;
  agents: WeeklyAgentRow[];
  totals: {
    tasks_done: number;
    tasks_created: number;
    tasks_overdue: number;
    prs_merged: number;
    cost_usd: number;
  };
  /** Open and late RIGHT NOW — not "went late this week", the backlog of debt. */
  overdue_open: WeeklyOverdueTask[];
  prs_merged: WeeklyMergedPr[];
  lessons: WeeklyLesson[];
}

/** A row keyed by agent, created on first touch. */
function rowFor(rows: Map<string, WeeklyAgentRow>, agent: string): WeeklyAgentRow {
  const existing = rows.get(agent);
  if (existing !== undefined) return existing;
  const created: WeeklyAgentRow = {
    agent,
    tasks_done: 0,
    tasks_created: 0,
    tasks_overdue: 0,
    prs_merged: 0,
    cost_usd: 0,
  };
  rows.set(agent, created);
  return created;
}

/** `data[key]` when it is a non-empty string, else `null`. */
function textOrNull(data: Record<string, unknown>, key: string): string | null {
  const value = data[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Who a company event is credited to: the task's CURRENT assignee, falling
 * back to the actor that wrote the event.
 *
 * The assignee is the better answer even for a transition an operator made by
 * hand -- the week's work belongs to whoever the work was given to. The actor
 * is the fallback for a task that has since been unassigned, and `null`
 * (counted under `(non assignée)`) for one that never had an owner.
 */
function creditFor(task: Task | null, actor: string): string {
  return task?.assignee ?? (actor.startsWith('system:') ? '(non assignée)' : actor);
}

/**
 * Build the week's report from real data under `azizHome`.
 *
 * Exported so the suite can drive it against a temporary `$AZIZ_HOME` seeded
 * through the real `Company` and the real journals, with no CLI parsing in the
 * way.
 */
export async function buildWeeklyReport(azizHome: string, now: Date): Promise<WeeklyReport> {
  const since = new Date(now.getTime() - WEEKLY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const until = now.toISOString();

  const rows = new Map<string, WeeklyAgentRow>();
  const prsMerged: WeeklyMergedPr[] = [];
  const overdueOpen: WeeklyOverdueTask[] = [];
  const lessons: WeeklyLesson[] = [];

  const company = await openCompany(azizHome);
  let spend: SpendRow[];
  try {
    // Company journal — the timing of what happened, task by task.
    const journalPath = join(azizHome, COMPANY_JOURNAL_FILE);
    if (await pathExists(journalPath)) {
      for (const line of await readJournalLines(journalPath)) {
        if (line.ts < since || line.ts > until) continue;
        if (line.type === 'company.task.created') {
          const taskId = textOrNull(line.data, 'task');
          rowFor(
            rows,
            creditFor(taskId === null ? null : company.getTask(taskId), line.agent),
          ).tasks_created += 1;
        } else if (line.type === 'company.task.status' && line.data['to'] === 'done') {
          const taskId = textOrNull(line.data, 'task');
          rowFor(
            rows,
            creditFor(taskId === null ? null : company.getTask(taskId), line.agent),
          ).tasks_done += 1;
        } else if (line.type === 'company.task.overdue') {
          rowFor(rows, textOrNull(line.data, 'assignee') ?? '(non assignée)').tasks_overdue += 1;
        }
      }
    }

    // Still open and already late, at the moment the report runs. This is the
    // debt an operator has to act on, which "went late this week" does not say.
    for (const status of ['backlog', 'ready', 'in_progress', 'review', 'blocked'] as const) {
      for (const task of company.listTasks({ status })) {
        if (task.due_at !== null && task.due_at < until) {
          overdueOpen.push({
            task: task.id,
            title: task.title,
            assignee: task.assignee,
            due_at: task.due_at,
            status: task.status,
          });
        }
      }
    }
    overdueOpen.sort((a, b) => a.due_at.localeCompare(b.due_at) || a.task.localeCompare(b.task));

    spend = company.listAllSpend();
  } finally {
    company.close();
  }

  for (const row of spend) {
    if (row.ts < since || row.ts > until) continue;
    rowFor(rows, row.agent).cost_usd += row.usd;
  }

  for (const agent of await listAgentNames(azizHome)) {
    const paths = agentPaths(azizHome, agent);
    if (await pathExists(paths.journal)) {
      for (const line of await readJournalLines(paths.journal)) {
        if (line.ts < since || line.ts > until) continue;
        // The one "a pull request landed" line any journal carries, written by
        // `PrMergeWatcher`; the workflow bus calls the same line `pr.merged`.
        if (line.type !== 'task.completed_by_merge') continue;
        rowFor(rows, agent).prs_merged += 1;
        prsMerged.push({
          agent,
          task: textOrNull(line.data, 'taskId') ?? textOrNull(line.data, 'task'),
          url: textOrNull(line.data, 'url') ?? textOrNull(line.data, 'prUrl'),
          at: line.ts,
        });
      }
    }

    const memoryPath = join(paths.stateDir, 'memory.sqlite');
    if (!(await pathExists(memoryPath))) continue;
    const memory = new SqliteMemoryBackend(memoryPath);
    try {
      for (const entry of memory.list({ scope: 'lessons', limit: 200 })) {
        if (entry.updatedAt < since || entry.updatedAt > until) continue;
        lessons.push({
          agent,
          key: entry.key,
          content: entry.content,
          updated_at: entry.updatedAt,
        });
      }
    } finally {
      memory.close();
    }
  }

  const agents = [...rows.values()].sort((a, b) => a.agent.localeCompare(b.agent));
  // Money is summed from the raw rows, never by re-adding already-rounded
  // per-agent displays — the same rule `aziz cost` follows.
  const totals = {
    tasks_done: agents.reduce((sum, row) => sum + row.tasks_done, 0),
    tasks_created: agents.reduce((sum, row) => sum + row.tasks_created, 0),
    tasks_overdue: agents.reduce((sum, row) => sum + row.tasks_overdue, 0),
    prs_merged: agents.reduce((sum, row) => sum + row.prs_merged, 0),
    cost_usd: agents.reduce((sum, row) => sum + row.cost_usd, 0),
  };

  prsMerged.sort((a, b) => a.at.localeCompare(b.at));
  lessons.sort((a, b) => a.updated_at.localeCompare(b.updated_at));

  return {
    since,
    until,
    agents,
    totals,
    overdue_open: overdueOpen,
    prs_merged: prsMerged,
    lessons,
  };
}

/** Pad `value` to `width` columns (never truncates -- alignment, not layout). */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

/**
 * The same report as Markdown, for a human reading it in a terminal or a mail
 * body. Pure, so its shape is provable without spawning the CLI.
 */
export function renderWeeklyMarkdown(report: WeeklyReport): string {
  const lines: string[] = [];
  lines.push(
    `# Rapport de la semaine (${report.since.slice(0, 10)} → ${report.until.slice(0, 10)})`,
  );
  lines.push('');
  lines.push(
    `${String(report.totals.tasks_done)} tâche(s) terminée(s), ` +
      `${String(report.totals.tasks_created)} créée(s), ` +
      `${String(report.totals.tasks_overdue)} passée(s) en retard, ` +
      `${String(report.totals.prs_merged)} PR fusionnée(s), ` +
      `${report.totals.cost_usd.toFixed(2)} $ dépensés.`,
  );
  lines.push('');

  lines.push('## Par agent');
  lines.push('');
  if (report.agents.length === 0) {
    lines.push('_Aucune activité sur la période._');
  } else {
    lines.push('| agent | terminées | créées | en retard | PR | coût |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const row of report.agents) {
      lines.push(
        `| ${row.agent} | ${String(row.tasks_done)} | ${String(row.tasks_created)} | ` +
          `${String(row.tasks_overdue)} | ${String(row.prs_merged)} | ${row.cost_usd.toFixed(2)} $ |`,
      );
    }
  }
  lines.push('');

  lines.push('## Tâches en retard, encore ouvertes');
  lines.push('');
  if (report.overdue_open.length === 0) {
    lines.push('_Aucune._');
  } else {
    for (const task of report.overdue_open) {
      lines.push(
        `- ${task.title} (${task.task}, ${task.status}) — échéance ${task.due_at.slice(0, 10)}, ` +
          `${task.assignee ?? 'non assignée'}`,
      );
    }
  }
  lines.push('');

  lines.push('## PR fusionnées');
  lines.push('');
  if (report.prs_merged.length === 0) {
    lines.push('_Aucune._');
  } else {
    for (const pr of report.prs_merged) {
      lines.push(`- ${pr.agent} — ${pr.url ?? pr.task ?? '(sans lien)'} (${pr.at.slice(0, 10)})`);
    }
  }
  lines.push('');

  lines.push('## Leçons de la semaine');
  lines.push('');
  if (report.lessons.length === 0) {
    lines.push('_Aucune leçon enregistrée._');
  } else {
    // Bounded per agent: a report is a read of the week, not an export of
    // every note an agent happened to write.
    const kept = new Map<string, number>();
    for (const lesson of report.lessons) {
      const seen = kept.get(lesson.agent) ?? 0;
      if (seen >= LESSONS_PER_AGENT) continue;
      kept.set(lesson.agent, seen + 1);
      lines.push(`- **${lesson.agent}** — ${lesson.key} : ${lesson.content}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

interface WeeklyOptions {
  json?: boolean;
  markdown?: boolean;
}

/** Register `aziz report weekly`. */
export function registerReportCommand(program: Command): void {
  const report = program
    .command('report')
    .description("Rapports prets a l'emploi, agreges depuis les sources existantes");

  report
    .command('weekly')
    .description(
      'Bilan des 7 derniers jours : taches, PR fusionnees, cout par agent, lecons de la semaine',
    )
    .option('--json', 'sortie JSON (lisible par une etape "command" de workflow)')
    .option('--markdown', 'sortie Markdown, lisible par un humain')
    .action(async (options: WeeklyOptions) => {
      const built = await buildWeeklyReport(resolveAzizHome(), new Date());

      if (options.json === true) {
        // The ONLY thing on stdout in this mode: a `command` step parses the
        // whole output, so a stray human line would make the parse fail.
        console.log(JSON.stringify(built));
        return;
      }
      if (options.markdown === true) {
        console.log(renderWeeklyMarkdown(built));
        return;
      }

      console.log(`Semaine du ${built.since.slice(0, 10)} au ${built.until.slice(0, 10)}`);
      if (built.agents.length === 0) {
        console.log('Aucune activite sur la periode.');
      } else {
        console.log(
          `${col('agent', 18)}${col('terminees', 11)}${col('creees', 8)}${col('retard', 8)}${col('PR', 4)}cout`,
        );
        for (const row of built.agents) {
          console.log(
            `${col(row.agent, 18)}${col(String(row.tasks_done), 11)}${col(
              String(row.tasks_created),
              8,
            )}${col(String(row.tasks_overdue), 8)}${col(String(row.prs_merged), 4)}${row.cost_usd.toFixed(2)} $`,
          );
        }
      }
      console.log(
        `TOTAL : ${String(built.totals.tasks_done)} terminees, ` +
          `${String(built.totals.prs_merged)} PR, ${built.totals.cost_usd.toFixed(2)} $.`,
      );
      if (built.overdue_open.length > 0) {
        console.log(`Taches en retard encore ouvertes : ${String(built.overdue_open.length)}.`);
      }
    });
}
