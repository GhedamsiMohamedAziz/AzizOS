/**
 * `aziz improve list|apply` (phase 4, plan decision 5 / revision 2 §4).
 *
 * The nightly retro (`@aziz/agent-host`'s `proposeImprovement`) writes a
 * structured proposal to `state/improvements/<day>.json` and journals
 * `improvement.proposed`, but it NEVER applies anything -- "la MESURE est
 * automatique, l'APPLICATION est approuvée" (revision 2 §4). This command is
 * that approval step, entirely human-run, never an MCP tool an agent could
 * call on itself.
 *
 * - `kind: 'lesson'` proposals are already durable in the agent's own memory
 *   (the retro session that produced them writes them there directly, via
 *   `mcp__aziz__memory_note`); applying one here is bookkeeping -- an
 *   auditable acknowledgement that a human reviewed and accepted it -- and
 *   never gated on evals, since no `voice.md` (injected verbatim into every
 *   system prompt) is touched.
 * - `kind: 'voice'` proposals DO touch `voice.md`, which is why they are
 *   gated: `apply` RUNS the smoke suite against this agent, right now, and
 *   refuses unless it comes back all-green (revision 2 §4: "voice.md est
 *   injecté verbatim au prompt système ... une réécriture nocturne
 *   automatique serait une injection système persistante"). Only then is the
 *   change appended to `voice.md` -- append-only, a new dated section, never a
 *   rewrite of what is already there.
 *
 * Both kinds are journaled the same way: as a fresh `agent.yaml` revision
 * carrying the CURRENT (unchanged) config -- `Company.reviseConfig` is the
 * one API that writes an auditable, timestamped record tied to an agent's
 * name, exactly the pattern `aziz revise` already uses for "record that a
 * reviewed decision was made about this agent" (see `revise.ts`). The
 * comment field is what actually says what happened.
 *
 * ## The gate RUNS the suite; it does not go looking for a report
 *
 * It used to scan `$AZIZ_HOME/evals/` for a `<agent>-smoke-*.json` dated today
 * and pass on the first green one. That was a gate an operator walked past
 * without noticing: any smoke run from earlier in the day authorised any
 * `voice.md` change later in the day, including one written after that run —
 * and a stale report is exactly what a green report looks like.
 *
 * So `apply` now runs the smoke suite itself, against the real agent, capped
 * at {@link APPLY_SMOKE_MAX_USD}, and applies only if that fresh run is
 * all-green ({@link smokeGateFailure}). See {@link applyWithGate}, which is
 * the whole decision, isolated from the CLI plumbing so it is testable for
 * real.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Command } from 'commander';
import { SKIPPED_BUDGET_DETAIL, type SuiteReport } from '@aziz/evals';

import { humanActor, openCompany } from '../company-store.js';
import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { runSuiteForAgent } from './evals.js';

/** A structured improvement proposal, mirrors `@aziz/agent-host`'s `ImprovementProposal`. */
interface ImprovementProposal {
  kind: 'voice' | 'lesson';
  diff?: string;
  texte?: string;
  rationale: string;
}

/** Prefix of every refusal this command raises when the smoke gate is not met. */
export const SMOKE_GATE_REFUSAL = 'smoke non concluant : application refusee';

/**
 * Hard budget of the smoke run `apply` performs. Two cheap cases; a run that
 * needs more than this is not a smoke run any more.
 */
export const APPLY_SMOKE_MAX_USD = 0.5;

/** Thrown when a fresh smoke run does not authorise applying a `voice` proposal. */
export class SmokeGateError extends Error {
  /** The report that failed the gate, for the caller to print. */
  readonly report: SuiteReport;

  constructor(detail: string, report: SuiteReport) {
    super(`${SMOKE_GATE_REFUSAL} : ${detail}`);
    this.name = 'SmokeGateError';
    this.report = report;
  }
}

/** Thrown when the `<date>` argument is not a plain `YYYY-MM-DD` calendar day. */
export class InvalidDateError extends Error {
  constructor(value: string) {
    super(
      `date invalide : ${JSON.stringify(value)} (attendu YYYY-MM-DD, ` +
        'une journee calendaire, pas un chemin)',
    );
    this.name = 'InvalidDateError';
  }
}

/** A calendar day, and nothing that could be a path segment. */
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate the `<date>` argument (phase 4 review, major 5).
 *
 * It is concatenated into a filename (`<date>.json`) and into a `voice.md`
 * section heading, so `../../../etc/passwd` would have read a JSON file
 * outside the improvements directory, and `..` alone would have named a
 * directory. The shape is also the shape the retro WRITES, so anything else is
 * a typo or an attack, never a legitimate call.
 *
 * @throws {InvalidDateError} on anything but `YYYY-MM-DD`.
 */
export function assertValidDay(value: string): string {
  if (!DAY_PATTERN.test(value)) {
    throw new InvalidDateError(value);
  }
  return value;
}

/**
 * Why `report` does not authorise applying a `voice` proposal, or `null` when
 * it does (phase 4 review, blocker 4 / major 6).
 *
 * The contract, stated once and enforced here:
 *
 * - the report must be a **smoke** report for **this** agent — a gate reading
 *   somebody else's suite is not a gate;
 * - `total > 0`. An empty suite scores a perfect 0/0, which is the most
 *   flattering possible result and means nothing was measured;
 * - **no case skipped for budget**. A `skipped_budget` case did not pass, it
 *   never ran. Counting a skip as anything but a failure would let
 *   `--max-usd 0.0001` buy a green gate for free;
 * - `score === total`. Smoke is two deterministic cases (see
 *   `@aziz/evals`'s `SMOKE_MIN_SCORE`): all-green, or no apply. The plan's
 *   "régression ≥ 2 points" threshold (revision 2 §7) governs the WIDE suites;
 *   applied to a two-case smoke it would mean nothing could ever fail.
 */
export function smokeGateFailure(report: SuiteReport, agent: string): string | null {
  if (report.suite !== 'smoke') {
    return `le rapport porte sur la suite "${report.suite}", pas sur smoke`;
  }
  if (report.agent !== agent) {
    return `le rapport porte sur l'agent "${report.agent}", pas sur "${agent}"`;
  }
  if (report.total === 0) {
    return 'suite vide : rien n a ete mesure';
  }
  const skipped = report.results.filter((result) => result.detail === SKIPPED_BUDGET_DETAIL);
  if (skipped.length > 0) {
    return (
      `${String(skipped.length)}/${String(report.total)} cas non executes (budget) : ` +
      'un cas saute n est pas un cas reussi'
    );
  }
  if (report.score !== report.total) {
    return `score ${String(report.score)}/${String(report.total)} : smoke doit etre tout vert`;
  }
  return null;
}

/**
 * Run the smoke suite, then apply — or refuse, having applied nothing.
 *
 * `runSmoke` is a parameter rather than an inlined call for one reason: it is
 * what makes this decision testable against the REAL runner without spending
 * anything. A test hands it the real `runSuiteWithOptions` capped at a budget
 * below the runner's per-case reserve; every case comes back
 * `skipped_budget`, no `claude` session is ever spawned, and the gate must
 * still refuse — which is exactly the property that matters (a skip is not a
 * success) and exactly the one a "suite with zero cases" test would have got
 * backwards.
 *
 * @throws {SmokeGateError} when the fresh report fails {@link smokeGateFailure};
 *   `apply` is then never called.
 */
export async function applyWithGate<T>(
  runSmoke: () => Promise<SuiteReport>,
  agent: string,
  apply: (report: SuiteReport) => Promise<T>,
): Promise<T> {
  let report: SuiteReport;
  try {
    report = await runSmoke();
  } catch (error) {
    // A smoke run that cannot even start (claude CLI absent, spawn failure)
    // is a gate failure, not an infrastructure exception to let escape:
    // fail-closed, `apply` never runs. Surfaced live on CI runners that have
    // no `claude` binary.
    const message = error instanceof Error ? error.message : String(error);
    throw new SmokeGateError(`impossible d'executer la passe smoke (${message})`, {
      suite: 'smoke',
      agent,
      date: new Date().toISOString(),
      results: [],
      score: 0,
      total: 0,
      costUsd: 0,
    });
  }
  const failure = smokeGateFailure(report, agent);
  if (failure !== null) {
    throw new SmokeGateError(failure, report);
  }
  return apply(report);
}

/** Directory `improvements/*.json` proposals live under, for one agent. */
function improvementsDir(azizHome: string, agent: string): string {
  return join(agentPaths(azizHome, agent).stateDir, 'improvements');
}

async function readProposal(
  azizHome: string,
  agent: string,
  day: string,
): Promise<ImprovementProposal> {
  const path = join(improvementsDir(azizHome, agent), `${assertValidDay(day)}.json`);
  if (!(await pathExists(path))) {
    throw new Error(`aucune proposition pour "${agent}" a la date "${day}" (${path} absent)`);
  }
  return JSON.parse(await readFile(path, 'utf8')) as ImprovementProposal;
}

/**
 * Append a dated, append-only section to `voice.md`. Never rewrites existing
 * content.
 *
 * Exported so the append-only property can be asserted on a real file without
 * running the smoke suite the CLI path now (correctly) insists on.
 */
export async function appendVoiceSection(
  voiceMdPath: string,
  day: string,
  proposal: ImprovementProposal,
): Promise<void> {
  const current = await readFile(voiceMdPath, 'utf8');
  const body = proposal.diff ?? proposal.texte ?? proposal.rationale;
  const section = `\n\n## Amelioration ${day}\n\n${body}\n`;
  await writeFile(voiceMdPath, current + section, 'utf8');
}

/** Register `aziz improve list` and `aziz improve apply`. */
export function registerImproveCommand(program: Command): void {
  const improve = program
    .command('improve')
    .description("Gerer les propositions d'auto-amelioration");

  improve
    .command('list')
    .description("Lister les propositions d'amelioration d'un agent")
    .argument('<agent>', "nom de l'agent")
    .action(async (agent: string) => {
      const azizHome = resolveAzizHome();
      const dir = improvementsDir(azizHome, agent);
      if (!(await pathExists(dir))) {
        console.log(`Aucune proposition pour "${agent}".`);
        return;
      }
      const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
      if (files.length === 0) {
        console.log(`Aucune proposition pour "${agent}".`);
        return;
      }
      for (const file of files) {
        const day = file.slice(0, -'.json'.length);
        const proposal = JSON.parse(await readFile(join(dir, file), 'utf8')) as ImprovementProposal;
        console.log(`${day}  [${proposal.kind}]  ${proposal.rationale}`);
      }
    });

  improve
    .command('apply')
    .description(
      "Appliquer une proposition d'amelioration (kind voice : execute la suite smoke " +
        'sur l agent reel et refuse si elle n est pas tout verte)',
    )
    .argument('<agent>', "nom de l'agent")
    .argument('<date>', 'date de la proposition (YYYY-MM-DD)')
    .action(async (agent: string, rawDate: string) => {
      const date = assertValidDay(rawDate);
      const azizHome = resolveAzizHome();
      const proposal = await readProposal(azizHome, agent, date);

      if (proposal.kind === 'voice') {
        console.log(
          `Execution de la suite smoke sur "${agent}" (plafond $${APPLY_SMOKE_MAX_USD.toFixed(2)})...`,
        );
        await applyWithGate(
          () =>
            runSuiteForAgent({
              azizHome,
              name: agent,
              suite: 'smoke',
              maxUsd: APPLY_SMOKE_MAX_USD,
            }),
          agent,
          async (report) => {
            console.log(
              `Smoke : ${String(report.score)}/${String(report.total)} ` +
                `($${report.costUsd.toFixed(4)}).`,
            );
            const paths = agentPaths(azizHome, agent);
            // Explicit 0700 (threat model B1): matches `mkdirPrivate`
            // (../home.ts) rather than inheriting the process umask, which
            // on most setups leaves a world-readable agent directory.
            await mkdir(paths.root, { recursive: true, mode: 0o700 });
            await appendVoiceSection(paths.voiceMd, date, proposal);
            console.log(`voice.md mis a jour pour "${agent}" (section "${date}" ajoutee).`);
          },
        );
      } else {
        console.log(
          `Lecon du ${date} pour "${agent}" acceptee (deja durable en memoire ; ceci n'est ` +
            'qu-un accuse de reception audite).',
        );
      }

      const paths = agentPaths(azizHome, agent);
      const yamlText = await readFile(paths.agentYaml, 'utf8');
      const actor = humanActor();
      const company = await openCompany(azizHome);
      try {
        const meta = await company.reviseConfig(
          actor,
          agent,
          yamlText,
          actor.name,
          `improve apply ${date} (${proposal.kind}) : ${proposal.rationale}`,
        );
        console.log(`Journalise : revision ${meta.id}`);
      } finally {
        company.close();
      }
    });
}
