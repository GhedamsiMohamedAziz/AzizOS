/**
 * `aziz cost [--agent <n>] [--by day|task] [--verify]` (phase 4, plan
 * decision 6).
 *
 * The company's spend ledger (`recordSpend`, written once per completed turn
 * -- see `AutonomyLoop.recordTurnCost`) is the ONE source of truth this
 * command aggregates: it is never added to anything else. `--verify` is a
 * cross-check, not a second source -- it recomputes the same total from each
 * agent's own audit journal (`session.usage` events, the exact numbers the
 * `claude` CLI reported at the end of each turn) and flags any agent where
 * the two disagree by more than a tenth of a cent, which would mean a turn's
 * cost was journaled but never recorded to the ledger (or the reverse).
 */

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { Command } from 'commander';
import type { SpendRow } from '@aziz/company';

import { openCompany } from '../company-store.js';
import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { registerCostBackfillCommand } from './cost-backfill.js';

/** Pad `value` to `width` columns (never truncates -- alignment, not layout). */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

/** `12.30 $`, always two decimals, right-aligned to `width` columns. */
function usdCol(amount: number, width: number): string {
  return amount
    .toFixed(2)
    .padStart(width - 2, ' ')
    .concat(' $');
}

/** Start of the UTC calendar day containing `ts` (an ISO-8601 spend timestamp), as `YYYY-MM-DD`. */
function utcDay(ts: string): string {
  return ts.slice(0, 10);
}

export type CostGrouping = 'day' | 'task';

/** One aggregated row of `aziz cost`'s table. */
export interface CostBucket {
  agent: string;
  /** The day (`YYYY-MM-DD`) or task id this bucket sums, or `'(sans tache)'` for untasked spend. */
  key: string;
  usd: number;
}

/**
 * Group `rows` by `(agent, day)` or `(agent, task)` and sum `usd` within each
 * group. Pure -- exercised directly against rows a test seeds through a real
 * {@link Company}, with no CLI or filesystem involved.
 */
export function aggregateSpend(rows: readonly SpendRow[], by: CostGrouping): CostBucket[] {
  const totals = new Map<string, CostBucket>();
  for (const row of rows) {
    const key = by === 'day' ? utcDay(row.ts) : (row.task_id ?? '(sans tache)');
    const mapKey = `${row.agent}\u0000${key}`;
    const existing = totals.get(mapKey);
    if (existing === undefined) {
      totals.set(mapKey, { agent: row.agent, key, usd: row.usd });
    } else {
      existing.usd += row.usd;
    }
  }
  return [...totals.values()].sort(
    (a, b) => a.agent.localeCompare(b.agent) || a.key.localeCompare(b.key),
  );
}

/** Exact total across every row (never derived by re-summing already-rounded display values). */
export function totalSpend(rows: readonly SpendRow[]): number {
  return rows.reduce((sum, row) => sum + row.usd, 0);
}

/** One agent's ledger-vs-journal comparison, from {@link verifyAgentSpend}. */
export interface SpendDiscrepancy {
  agent: string;
  ledgerUsd: number;
  journalUsd: number;
  diffUsd: number;
}

/** A discrepancy strictly above this (in USD) is reported; `company.spend.recorded` rounding noise is not. */
export const VERIFY_THRESHOLD_USD = 0.001;

/**
 * Compare each agent's ledger total against its journal total and return
 * only the agents whose difference exceeds {@link VERIFY_THRESHOLD_USD}. Pure,
 * so a discrepancy injected into a fixture journal is provable without any
 * filesystem involved.
 */
export function findDiscrepancies(
  ledgerTotals: ReadonlyMap<string, number>,
  journalTotals: ReadonlyMap<string, number>,
): SpendDiscrepancy[] {
  const agents = new Set([...ledgerTotals.keys(), ...journalTotals.keys()]);
  const discrepancies: SpendDiscrepancy[] = [];
  for (const agent of agents) {
    const ledgerUsd = ledgerTotals.get(agent) ?? 0;
    const journalUsd = journalTotals.get(agent) ?? 0;
    const diffUsd = Math.abs(ledgerUsd - journalUsd);
    if (diffUsd > VERIFY_THRESHOLD_USD) {
      discrepancies.push({ agent, ledgerUsd, journalUsd, diffUsd });
    }
  }
  return discrepancies.sort((a, b) => a.agent.localeCompare(b.agent));
}

export interface JournalLine {
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
}

/**
 * Parse an agent's `state/audit.ndjson` (or an archived one), skipping any
 * line that isn't valid JSON (a torn write). Exported for `aziz cost
 * backfill`, which reads the same journals (plus their archives) to extract
 * `session.usage` events.
 */
export async function readJournalLines(path: string): Promise<JournalLine[]> {
  const raw = await readFile(path, 'utf8');
  const lines: JournalLine[] = [];
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    try {
      lines.push(JSON.parse(line) as JournalLine);
    } catch {
      // Not this reader's job to police -- FileEventJournal.verify() is.
    }
  }
  return lines;
}

/**
 * Sum an agent's own `session.usage` events (one per completed turn, written
 * by the host from the exact `total_cost_usd` the `claude` CLI reported --
 * see `AgentRuntime.journalExecutionEvent`). `null` when the agent has no
 * journal at all yet, distinct from a journal that sums to zero.
 */
/** Every journal file to scan, oldest first: archives (sorted by name -- an ISO slug, so lexical = chronological), then the current journal. Shared with `aziz cost backfill`. */
export async function journalFilesInOrder(paths: ReturnType<typeof agentPaths>): Promise<string[]> {
  const archiveDir = join(paths.stateDir, 'archive');
  const files: string[] = [];
  if (await pathExists(archiveDir)) {
    const entries = await readdir(archiveDir);
    const archived = entries.filter((entry) => entry.endsWith('.ndjson')).sort();
    files.push(...archived.map((entry) => join(archiveDir, entry)));
  }
  if (await pathExists(paths.journal)) {
    files.push(paths.journal);
  }
  return files;
}

async function journalCostTotal(azizHome: string, agent: string): Promise<number | null> {
  const paths = agentPaths(azizHome, agent);
  // Archives too (`aziz journal rotate` moves the old chain aside without
  // touching its events): pre-rotation turns are still the agent's real
  // spend, and skipping them would make --verify flag every backfilled
  // ledger as an écart against a freshly rotated journal.
  const files = await journalFilesInOrder(paths);
  if (files.length === 0) {
    return null;
  }
  let total = 0;
  for (const file of files) {
    const lines = await readJournalLines(file);
    for (const line of lines) {
      if (line.type !== 'session.usage') continue;
      const cost = line.data['costUsd'];
      if (typeof cost === 'number' && Number.isFinite(cost)) {
        total += cost;
      }
    }
  }
  return total;
}

interface CostOptions {
  agent?: string;
  by?: string;
  verify?: boolean;
  json?: boolean;
}

/**
 * What `aziz cost --json` prints, and therefore what a workflow's `command`
 * step reads as `steps.<id>.output` (`docs/plans/workflows-cron.md` §2 uses
 * `${{ steps.cout.output.total_usd }}` in its very first example).
 *
 * Machine-readable OUTPUT of an existing read-only command: no new source of
 * truth, the same ledger, the same `--verify` cross-check — just not
 * column-aligned for a terminal.
 */
export interface CostJson {
  total_usd: number;
  by: CostGrouping;
  agent: string | null;
  buckets: CostBucket[];
  /** Present only with `--verify`. */
  discrepancies?: SpendDiscrepancy[];
}

/** Register `aziz cost` (and, via {@link registerCostBackfillCommand}, `aziz cost backfill`). */
export function registerCostCommand(program: Command): void {
  const cost = program
    .command('cost')
    .description('Agreger les couts (ledger de la company) par jour ou par tache')
    .option('--agent <agent>', 'limiter a cet agent')
    .option('--by <grouping>', 'jour ou tache : "day" (defaut) ou "task"', 'day')
    .option('--verify', 'recroiser avec le journal de chaque agent et signaler les ecarts')
    .option('--json', 'sortie JSON (lisible par une etape "command" de workflow)')
    .action(async (options: CostOptions) => {
      if (options.by !== 'day' && options.by !== 'task') {
        throw new Error(`--by doit valoir "day" ou "task", recu "${String(options.by)}"`);
      }
      const azizHome = resolveAzizHome();
      const company = await openCompany(azizHome);
      try {
        const rows =
          options.agent !== undefined ? company.listSpend(options.agent) : company.listAllSpend();

        if (options.json === true) {
          const payload: CostJson = {
            total_usd: totalSpend(rows),
            by: options.by,
            agent: options.agent ?? null,
            buckets: aggregateSpend(rows, options.by),
          };
          if (options.verify === true) {
            const agents = [...new Set(rows.map((row) => row.agent))].sort();
            const targets = options.agent !== undefined ? [options.agent] : agents;
            const ledgerTotals = new Map<string, number>();
            const journalTotals = new Map<string, number>();
            for (const agent of targets) {
              ledgerTotals.set(agent, totalSpend(rows.filter((row) => row.agent === agent)));
              const journalTotal = await journalCostTotal(azizHome, agent);
              if (journalTotal !== null) {
                journalTotals.set(agent, journalTotal);
              }
            }
            payload.discrepancies = findDiscrepancies(ledgerTotals, journalTotals);
          }
          // The ONLY thing on stdout in this mode: a `command` step parses it
          // whole, so a stray human line would make the parse fail.
          console.log(JSON.stringify(payload));
          return;
        }

        if (rows.length === 0) {
          console.log(
            options.agent !== undefined
              ? `Aucune depense enregistree pour "${options.agent}".`
              : 'Aucune depense enregistree.',
          );
        } else {
          const buckets = aggregateSpend(rows, options.by);
          const showAgentColumn = options.agent === undefined;
          console.log(
            showAgentColumn
              ? `${col('agent', 16)}${col(options.by === 'day' ? 'jour' : 'tache', 22)}montant`
              : `${col(options.by === 'day' ? 'jour' : 'tache', 22)}montant`,
          );
          for (const bucket of buckets) {
            console.log(
              showAgentColumn
                ? `${col(bucket.agent, 16)}${col(bucket.key, 22)}${usdCol(bucket.usd, 10)}`
                : `${col(bucket.key, 22)}${usdCol(bucket.usd, 10)}`,
            );
          }
          console.log(`${'-'.repeat(showAgentColumn ? 38 : 22)}${usdCol(totalSpend(rows), 10)}`);
          console.log(`TOTAL : ${usdCol(totalSpend(rows), 10).trim()}`);
        }

        if (options.verify === true) {
          console.log('');
          console.log('Verification (ledger vs journal) :');
          const agents = [...new Set(rows.map((row) => row.agent))].sort();
          const targets = options.agent !== undefined ? [options.agent] : agents;
          if (targets.length === 0) {
            console.log('  aucun agent a verifier.');
          }
          const ledgerTotals = new Map<string, number>();
          const journalTotals = new Map<string, number>();
          for (const agent of targets) {
            const agentRows = rows.filter((row) => row.agent === agent);
            ledgerTotals.set(agent, totalSpend(agentRows));
            const journalTotal = await journalCostTotal(azizHome, agent);
            if (journalTotal === null) {
              console.log(`  ${col(agent, 16)}aucun journal (agent jamais demarre)`);
              continue;
            }
            journalTotals.set(agent, journalTotal);
          }
          const discrepancies = findDiscrepancies(ledgerTotals, journalTotals);
          if (discrepancies.length === 0) {
            for (const agent of targets) {
              if (journalTotals.has(agent)) {
                console.log(`  ${col(agent, 16)}ok (ledger et journal concordent)`);
              }
            }
          } else {
            for (const d of discrepancies) {
              console.log(
                `  ${col(d.agent, 16)}ECART : ledger ${usdCol(d.ledgerUsd, 10).trim()} vs ` +
                  `journal ${usdCol(d.journalUsd, 10).trim()} (diff ${d.diffUsd.toFixed(4)} $)`,
              );
            }
          }
        }
      } finally {
        company.close();
      }
    });

  registerCostBackfillCommand(cost);
}
