/**
 * `aziz standup <agent>` -- a daily summary of one agent's activity (phase 3,
 * plan decision 5 / decision 7).
 *
 * The plan puts the real standup aggregation in `@aziz/agent-host` (a
 * `standup.ts` module, eventually posted to Slack once tokens land). At the
 * time this command was written that module was not exported from
 * `@aziz/agent-host` yet, so the aggregation below reads the agent's own
 * `state/audit.ndjson` directly (line-by-line JSON, the exact on-disk shape
 * `FileEventJournal` writes) rather than depending on agent-host internals --
 * no cross-package coupling to a module that does not exist yet. It also
 * deliberately avoids constructing a `FileEventJournal` over the file: that
 * class's `init()` can rewrite the file (torn-write recovery) using whatever
 * HMAC key it is handed, and this command has no business writing to another
 * agent's audit trail just to summarize it. When
 * `@aziz/agent-host` exports its own summarizer, this command should
 * delegate to it instead of duplicating the logic.
 */

import { readFile } from 'node:fs/promises';

import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

interface JournalLine {
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
}

/** Parse the journal file's NDJSON lines, skipping anything that doesn't parse (a torn tail write). */
async function readJournalLines(path: string): Promise<JournalLine[]> {
  const raw = await readFile(path, 'utf8');
  const lines: JournalLine[] = [];
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    try {
      lines.push(JSON.parse(line) as JournalLine);
    } catch {
      // Ignore -- a torn trailing write, or line noise this reader is not
      // the authority on. FileEventJournal.verify() is the authority.
    }
  }
  return lines;
}

/** Start of the UTC calendar day containing `at`, as an ISO-8601 string. */
function startOfUtcDay(at: Date): string {
  return `${at.toISOString().slice(0, 10)}T00:00:00.000Z`;
}

/** Register `aziz standup <agent>`. */
export function registerStandupCommand(program: Command): void {
  program
    .command('standup')
    .description("Resume quotidien de l'activite d'un agent, lu depuis son journal")
    .argument('<agent>', "nom de l'agent")
    .action(async (agent: string) => {
      const paths = agentPaths(resolveAzizHome(), agent);

      if (!(await pathExists(paths.journal))) {
        console.log(
          `Aucun journal pour "${agent}" (${paths.journal} absent). L'agent n'a pas encore tourne.`,
        );
        return;
      }

      const lines = await readJournalLines(paths.journal);
      const since = startOfUtcDay(new Date());
      const today = lines.filter((line) => line.ts >= since);
      const scope = today.length > 0 ? today : lines;

      console.log(
        `Standup pour "${agent}"${today.length > 0 ? " (aujourd'hui)" : " (tout le journal, rien aujourd'hui)"}`,
      );
      console.log(`  evenements : ${String(scope.length)}`);

      const byType = new Map<string, number>();
      for (const line of scope) {
        byType.set(line.type, (byType.get(line.type) ?? 0) + 1);
      }
      const sortedTypes = [...byType.entries()].sort((a, b) => b[1] - a[1]);
      if (sortedTypes.length > 0) {
        console.log('  par type :');
        for (const [type, count] of sortedTypes) {
          console.log(`    ${type} : ${String(count)}`);
        }
      }

      const recent = scope.slice(-10);
      if (recent.length > 0) {
        console.log('  derniers evenements :');
        for (const line of recent) {
          console.log(`    [${line.ts}] ${line.type}`);
        }
      }
    });
}
