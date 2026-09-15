/**
 * `aziz cost backfill <agent> [--apply]`.
 *
 * Some hosts ran on an old build without `AutonomyLoop.recordTurnCost`: they
 * journaled every turn's `session.usage` event (the exact cost the `claude`
 * CLI reported) but never called `Company.recordSpend`, so that money is
 * real and journaled yet invisible to `aziz cost` / `aziz cost --verify`.
 * This command replays those journaled turns into the ledger, with each
 * row's `ts` set to the turn's ORIGINAL timestamp (not "now") so it lands in
 * the day/month window it actually happened in.
 *
 * Reads the agent's current journal (`state/audit.ndjson`) AND any archived
 * ones (`state/archive/*.ndjson`, from `aziz journal rotate`), oldest first,
 * so a rotation never hides pre-rotation spend from the backfill.
 */

import type { Command } from 'commander';
import type { SpendRow } from '@aziz/company';

import { humanActor, openCompany } from '../company-store.js';
import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { journalFilesInOrder, readJournalLines } from './cost.js';

/** One `session.usage` turn extracted from a journal, ready to insert. */
interface BackfillTurn {
  ts: string;
  usd: number;
}

/**
 * Extract every `session.usage` turn from `files`, in file order then
 * on-disk order within each file (i.e. chronological, given
 * {@link journalFilesInOrder}'s ordering).
 */
async function extractTurns(files: readonly string[]): Promise<BackfillTurn[]> {
  const turns: BackfillTurn[] = [];
  for (const file of files) {
    const lines = await readJournalLines(file);
    for (const line of lines) {
      if (line.type !== 'session.usage') continue;
      const cost = line.data['costUsd'];
      if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
        turns.push({ ts: line.ts, usd: cost });
      }
    }
  }
  return turns;
}

/**
 * Idempotency key: `(ts, usd)` exact match against what is already in the
 * ledger for this agent.
 *
 * LIMITATION: two distinct turns that happen to share both the exact same
 * timestamp AND the exact same cost would collide under this key -- the
 * second would be (wrongly) treated as already backfilled and skipped. In
 * practice `session.usage` timestamps carry millisecond precision and two
 * turns never complete at the same millisecond, so this has not been
 * observed; it is a real, documented gap, not a proof of correctness.
 */
function turnKey(ts: string, usd: number): string {
  return `${ts}\u0000${usd}`;
}

function existingKeys(rows: readonly SpendRow[]): Set<string> {
  return new Set(rows.map((row) => turnKey(row.ts, row.usd)));
}

interface CostBackfillOptions {
  apply?: boolean;
}

/** Register `aziz cost backfill <agent>` under the given `cost` command. */
export function registerCostBackfillCommand(cost: Command): void {
  cost
    .command('backfill')
    .description(
      "Rejouer les tours journalises (session.usage) jamais ecrits dans le ledger vers le ledger, avec leur ts d'origine",
    )
    .argument('<name>', "nom de l'agent")
    .option('--apply', "ecrire dans le ledger (sans cette option : dry-run, rien n'est ecrit)")
    .action(async (name: string, options: CostBackfillOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);

      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }

      const files = await journalFilesInOrder(paths);
      if (files.length === 0) {
        console.log(`Aucun journal pour "${name}" -- rien a rejouer.`);
        return;
      }

      const turns = await extractTurns(files);

      const company = await openCompany(azizHome);
      try {
        const already = existingKeys(company.listSpend(name));
        const toInsert = turns.filter((turn) => !already.has(turnKey(turn.ts, turn.usd)));
        const alreadyPresentCount = turns.length - toInsert.length;
        const totalUsd = turns.reduce((sum, turn) => sum + turn.usd, 0);
        const toInsertUsd = toInsert.reduce((sum, turn) => sum + turn.usd, 0);

        console.log(`Agent "${name}" -- ${String(files.length)} journal(aux) lu(s).`);
        console.log(`  tours trouves       : ${String(turns.length)} (${totalUsd.toFixed(4)} $)`);
        console.log(`  deja dans le ledger : ${String(alreadyPresentCount)}`);
        console.log(
          `  a inserer           : ${String(toInsert.length)} (${toInsertUsd.toFixed(4)} $)`,
        );

        if (options.apply !== true) {
          console.log('(dry-run -- relancez avec --apply pour ecrire dans le ledger)');
          return;
        }

        const actor = humanActor();
        for (const turn of toInsert) {
          await company.recordSpend(actor, name, turn.usd, null, turn.ts);
        }
        console.log(`${String(toInsert.length)} ligne(s) inseree(s) dans le ledger.`);
      } finally {
        company.close();
      }
    });
}
