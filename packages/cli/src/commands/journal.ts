/**
 * The `aziz journal` command group: `rotate`, `verify`, `tail`. One file
 * (and one `registerJournalCommand`) because commander only allows a single
 * `program.command('journal')` to own that subcommand name -- registering it
 * twice from two files would collide, so every journal subcommand shares
 * this registration function even though `rotate` (below) and
 * `verify`/`tail` (further down) are otherwise independent features.
 *
 * `aziz journal rotate <agent> [--reason <text>] [--dry-run]`.
 *
 * Incident 2026-09-07 (double-writer host, see `deploy.ts`'s
 * `DeployInProgressError` doc) left two agents' audit journals with a broken
 * hash chain. The journal is append-only by design (phase 0, `events.ts`),
 * so a broken chain is irreparable in place -- the only honest move is to
 * archive the damaged chain untouched and start a fresh one, with a single
 * `journal.rotated` event recording exactly what was archived and whether
 * its chain still verified.
 *
 * Refuses to run while the agent's host is alive: `FileEventJournal`
 * supports exactly one writing process per file (same constraint `aziz
 * deploy`'s double-start guard exists for), and rotating out from under a
 * live writer would recreate the exact incident this command exists to
 * clean up after.
 */

import { mkdir, readFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { FileEventJournal, lockLiveness } from '@aziz/core';
import { ensureJournalHmacKey } from '@aziz/agent-host';
import {
  buildThreadDetail,
  journalFilesInOrder,
  parseJournalLines,
  readAllJournalLines,
  readJournalBounded,
  searchJournalLines,
  verifyJournalLines,
  type JournalVerifyStatus,
} from '@aziz/fleet';
import type { Command } from 'commander';

import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { readTailLines } from '../tail-read.js';

/** ISO timestamp with filesystem-safe separators, e.g. `2026-09-07T10-15-00-000Z`. */
function safeIsoSlug(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** Human-readable summary of the archived chain's own integrity, for the `journal.rotated` event. */
function describeVerifyStatus(status: ReturnType<typeof verifyJournalLines>): string {
  switch (status.status) {
    case 'ok':
      return 'ok';
    case 'empty':
      return 'ok';
    case 'broken':
      return `broken à seq ${String(status.brokenAtSeq)}`;
    case 'unverifiable':
      return `unverifiable : ${status.reason}`;
  }
}

interface JournalRotateOptions {
  reason?: string;
  dryRun?: boolean;
}

// ---------------------------------------------------------------------------
// `aziz journal verify <name>` / `aziz journal verify --all`
// ---------------------------------------------------------------------------

/** One agent's verification outcome, as printed by `aziz journal verify`. */
export interface JournalVerifyResult {
  name: string;
  /** `'ok'` | `'broken'` | `'empty'` | `'unverifiable'` -- distinct from `describeVerifyStatus`, which folds `empty` into `ok`. */
  outcome: string;
  detail: string;
}

/** Human-readable outcome for `aziz journal verify`, keeping `empty` distinct from `ok`. */
function describeVerifyOutcome(status: JournalVerifyStatus): { outcome: string; detail: string } {
  switch (status.status) {
    case 'ok':
      return { outcome: 'ok', detail: 'ok' };
    case 'empty':
      return { outcome: 'empty', detail: 'empty' };
    case 'broken':
      return { outcome: 'broken', detail: `broken à seq ${String(status.brokenAtSeq)}` };
    case 'unverifiable':
      return { outcome: 'unverifiable', detail: `unverifiable : ${status.reason}` };
  }
}

/**
 * Verify one agent's CURRENT journal chain, read-only -- the exact same
 * `parseJournalLines`/`verifyJournalLines` (`@aziz/web`) + HMAC key (vault,
 * via `ensureJournalHmacKey`) `aziz journal rotate` already uses to check the
 * chain it is about to archive, applied here to the live journal instead.
 *
 * @throws {Error} when the agent doesn't exist.
 */
export async function verifyAgentJournal(
  azizHome: string,
  name: string,
): Promise<JournalVerifyResult> {
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  if (!(await pathExists(paths.journal))) {
    return { name, outcome: 'empty', detail: 'empty (aucun journal)' };
  }

  const raw = await readFile(paths.journal, 'utf8');
  const lines = parseJournalLines(raw);
  if (lines.length === 0) {
    return { name, outcome: 'empty', detail: 'empty' };
  }

  let hmacKey: Buffer | undefined;
  try {
    const vault = await loadAgentVault(paths);
    hmacKey = await ensureJournalHmacKey(vault);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name, outcome: 'unverifiable', detail: `unverifiable : ${message}` };
  }

  const status = verifyJournalLines(lines, hmacKey);
  const { outcome, detail } = describeVerifyOutcome(status);
  return { name, outcome, detail };
}

interface JournalVerifyOptions {
  all?: boolean;
}

// ---------------------------------------------------------------------------
// `aziz journal tail <name> [--n N]`
// ---------------------------------------------------------------------------

/** One event as printed by `aziz journal tail`. */
export interface JournalTailEntry {
  seq: number;
  ts: string;
  type: string;
  preview: string;
}

const TAIL_DEFAULT_N = 20;
const TAIL_PREVIEW_MAX_CHARS = 120;

function truncatePreview(text: string): string {
  return text.length > TAIL_PREVIEW_MAX_CHARS ? `${text.slice(0, TAIL_PREVIEW_MAX_CHARS)}…` : text;
}

/**
 * The last `n` events of an agent's current journal, read with a bounded
 * tail read ({@link readTailLines}) -- never the whole file, which matters
 * for a busy `state/audit.ndjson`. Lines that fail to parse (a torn
 * in-progress append) are silently dropped, same as {@link parseJournalLines}.
 *
 * @throws {Error} when the agent doesn't exist.
 */
export async function tailAgentJournal(
  azizHome: string,
  name: string,
  n: number = TAIL_DEFAULT_N,
): Promise<JournalTailEntry[]> {
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  if (!(await pathExists(paths.journal))) {
    return [];
  }

  const lines = await readTailLines(paths.journal, n);
  const entries: JournalTailEntry[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        seq?: unknown;
        ts?: unknown;
        type?: unknown;
        data?: unknown;
      };
      if (
        typeof parsed.seq === 'number' &&
        typeof parsed.ts === 'string' &&
        typeof parsed.type === 'string'
      ) {
        entries.push({
          seq: parsed.seq,
          ts: parsed.ts,
          type: parsed.type,
          preview: truncatePreview(JSON.stringify(parsed.data ?? {})),
        });
      }
    } catch {
      // Torn line: dropped, not thrown.
    }
  }
  return entries;
}

interface JournalTailOptions {
  n?: string;
}

// ---------------------------------------------------------------------------
// `aziz journal thread <name> <threadId> [--json]` / `aziz journal search
// <name> <q> [--limit N] [--json]` (phase 8, LOGS & DECISIONS)
// ---------------------------------------------------------------------------

interface JournalThreadOptions {
  json?: boolean;
}

/** Same bound `@aziz/web`'s `/api/journal/search` route uses (`dashboard-server.ts`'s `THREADS_SCAN_MAX_BYTES`) -- 5 MiB of trailing NDJSON per agent, documented there. */
const SEARCH_SCAN_MAX_BYTES = 5 * 1024 * 1024;
const SEARCH_DEFAULT_LIMIT = 100;

interface JournalSearchOptions {
  limit?: string;
  json?: boolean;
}

/** Register `aziz journal thread` / `aziz journal search`. */
function registerThreadAndSearchCommands(journal: Command): void {
  journal
    .command('thread')
    .description(
      "Afficher la sequence d'evenements et les iterations d'un fil (lecture complete, archives incluses)",
    )
    .argument('<name>', "nom de l'agent")
    .argument('<threadId>', 'identifiant du fil (threadId ou messageId)')
    .option('--json', 'sortie JSON brute (ThreadDetail complet)')
    .action(async (name: string, threadId: string, options: JournalThreadOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }
      const lines = await readAllJournalLines(paths);
      const detail = buildThreadDetail(lines, threadId);

      if (options.json === true) {
        console.log(JSON.stringify(detail, null, 2));
        return;
      }

      if (detail.events.length === 0) {
        console.log(`Aucun evenement pour le fil "${threadId}" (agent "${name}").`);
        return;
      }
      console.log(
        `Fil ${threadId} (${name}) : ${String(detail.events.length)} evenement(s), ` +
          `${String(detail.iterations.length)} iteration(s)`,
      );
      console.log(
        `  tours : ${String(detail.totals.turns)}   outils : ${String(detail.totals.toolCalls)}   ` +
          `cout : ${detail.totals.costUsd.toFixed(4)} $`,
      );
      console.log(
        `  approbations : demandees ${String(detail.totals.approvals.requested)}, ` +
          `accordees ${String(detail.totals.approvals.granted)}, ` +
          `refusees ${String(detail.totals.approvals.denied)}, ` +
          `expirees ${String(detail.totals.approvals.expired)}`,
      );
      for (const iteration of detail.iterations) {
        console.log(
          `  - session ${iteration.sessionId ?? '(aucune)'} : ${iteration.startedAt} -> ` +
            `${iteration.endedAt ?? 'en cours'} (${iteration.outcome}), ` +
            `${String(iteration.toolCalls)} outil(s), ${iteration.costUsd.toFixed(4)} $`,
        );
      }
    });

  journal
    .command('search')
    .description(
      "Rechercher un motif dans le journal d'un agent (type OU data, insensible a la casse, lecture bornee)",
    )
    .argument('<name>', "nom de l'agent")
    .argument('<q>', 'motif recherche')
    .option('--limit <n>', 'nombre maximal de resultats', String(SEARCH_DEFAULT_LIMIT))
    .option('--json', 'sortie JSON brute')
    .action(async (name: string, q: string, options: JournalSearchOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);
      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }
      const parsedLimit = Number.parseInt(options.limit ?? String(SEARCH_DEFAULT_LIMIT), 10);
      const limit =
        Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : SEARCH_DEFAULT_LIMIT;

      const files = await journalFilesInOrder(paths);
      const { lines, truncated } = await readJournalBounded(files, SEARCH_SCAN_MAX_BYTES);
      const hits = searchJournalLines(lines, q).slice(0, limit);

      if (options.json === true) {
        console.log(JSON.stringify({ hits, truncated }, null, 2));
        return;
      }

      if (truncated) {
        console.log(
          `(lecture bornee a ${String(SEARCH_SCAN_MAX_BYTES)} octets -- resultats possiblement incomplets)`,
        );
      }
      if (hits.length === 0) {
        console.log(`Aucun resultat pour "${q}" (agent "${name}").`);
        return;
      }
      for (const hit of hits) {
        console.log(`${String(hit.seq)}  ${hit.ts}  ${hit.type}  ${JSON.stringify(hit.data)}`);
      }
    });
}

/** Register `aziz journal rotate <agent>`. */
export function registerJournalCommand(program: Command): void {
  const journal = program.command('journal').description("Gerer le journal d'audit d'un agent");

  journal
    .command('rotate')
    .description(
      "Archiver le journal d'audit courant et en demarrer un nouveau (chaine cassee, incident double-ecrivain)",
    )
    .argument('<name>', "nom de l'agent")
    .option('--reason <text>', 'raison de la rotation, journalisee', 'rotation')
    .option('--dry-run', 'afficher ce qui serait fait sans rien toucher')
    .action(async (name: string, options: JournalRotateOptions) => {
      const azizHome = resolveAzizHome();
      const paths = agentPaths(azizHome, name);

      if (!(await pathExists(paths.agentYaml))) {
        throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
      }

      const { alive, pid } = await lockLiveness(paths.hostPid);
      if (alive) {
        throw new Error(
          `agent "${name}" : hote vivant (pid ${String(pid)}). Arretez-le d'abord ` +
            `("aziz stop ${name}" ou equivalent) -- la rotation exige un seul ecrivain sur le journal.`,
        );
      }

      if (!(await pathExists(paths.journal))) {
        console.log(`Aucun journal pour "${name}" (${paths.journal} absent) -- rien a faire.`);
        return;
      }

      const archiveDir = join(dirname(paths.journal), 'archive');
      const slug = safeIsoSlug(new Date());
      const archivedFile = join(archiveDir, `audit-${slug}.ndjson`);
      const archivedHeadFile = `${archivedFile}.head`;
      const headFile = `${paths.journal}.head`;

      if (options.dryRun === true) {
        console.log(`(--dry-run) deplacerait :`);
        console.log(`  ${paths.journal} -> ${archivedFile}`);
        if (await pathExists(headFile)) {
          console.log(`  ${headFile} -> ${archivedHeadFile}`);
        }
        console.log(`puis demarrerait une nouvelle chaine avec un evenement journal.rotated.`);
        return;
      }

      await mkdir(archiveDir, { recursive: true, mode: 0o700 });
      await rename(paths.journal, archivedFile);
      if (await pathExists(headFile)) {
        await rename(headFile, archivedHeadFile);
      }

      // Verify the ARCHIVED chain, read-only, with the same hash+HMAC logic
      // the dashboard uses (`@aziz/web`'s journal-verify) -- never through a
      // second `FileEventJournal` pointed at it, which would try to recover
      // a torn tail by rewriting the very evidence this command is
      // preserving.
      const vault = await loadAgentVault(paths);
      const hmacKey = await ensureJournalHmacKey(vault);
      const archivedRaw = await readFile(archivedFile, 'utf8');
      const archivedLines = parseJournalLines(archivedRaw);
      const verifyStatus = verifyJournalLines(archivedLines, hmacKey);
      const archivedLastSeq = archivedLines.at(-1)?.seq ?? 0;
      const archivedVerifyStatus = describeVerifyStatus(verifyStatus);

      const newJournal = FileEventJournal.create({
        filePath: paths.journal,
        hmacKey,
      });
      await newJournal.append({
        ts: new Date().toISOString(),
        agent: name,
        type: 'journal.rotated',
        data: {
          archivedFile,
          archivedLastSeq,
          archivedVerifyStatus,
          reason: options.reason ?? 'rotation',
        },
      });

      console.log(`Journal de "${name}" archive : ${archivedFile}`);
      console.log(`  seq archivee la plus haute : ${String(archivedLastSeq)}`);
      console.log(`  verification de la chaine archivee : ${archivedVerifyStatus}`);
      console.log(`Nouvelle chaine demarree : ${paths.journal} (1 evenement : journal.rotated).`);
    });

  journal
    .command('verify')
    .description(
      "Verifier la chaine du journal d'audit courant d'un agent (lecture seule) : " +
        'ok / broken a seq N / empty / unverifiable',
    )
    .argument('[name]', "nom de l'agent (omis si --all)")
    .option('--all', 'verifier tous les agents')
    .action(async (name: string | undefined, options: JournalVerifyOptions) => {
      const azizHome = resolveAzizHome();

      const names =
        options.all === true
          ? await listAgentNames(azizHome)
          : (() => {
              if (name === undefined) {
                throw new Error('precisez <name>, ou --all pour verifier tous les agents');
              }
              return [name];
            })();

      let anyBroken = false;
      for (const agentName of names) {
        const result = await verifyAgentJournal(azizHome, agentName);
        if (result.outcome === 'broken') anyBroken = true;
        console.log(`${agentName} : ${result.detail}`);
      }

      if (anyBroken) {
        process.exitCode = 1;
      }
    });

  journal
    .command('tail')
    .description(
      "Afficher les derniers evenements du journal d'audit courant d'un agent (lecture bornee)",
    )
    .argument('<name>', "nom de l'agent")
    .option('--n <count>', "nombre d'evenements a afficher", String(TAIL_DEFAULT_N))
    .action(async (name: string, options: JournalTailOptions) => {
      const azizHome = resolveAzizHome();
      const parsedN = Number.parseInt(options.n ?? String(TAIL_DEFAULT_N), 10);
      const n = Number.isInteger(parsedN) && parsedN > 0 ? parsedN : TAIL_DEFAULT_N;

      const entries = await tailAgentJournal(azizHome, name, n);
      if (entries.length === 0) {
        console.log(`Aucun evenement dans le journal de "${name}".`);
        return;
      }
      for (const entry of entries) {
        console.log(`${String(entry.seq)}  ${entry.ts}  ${entry.type}  ${entry.preview}`);
      }
    });

  registerThreadAndSearchCommands(journal);
}
