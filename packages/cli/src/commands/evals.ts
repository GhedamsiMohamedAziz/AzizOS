/**
 * `aziz evals <name> [--suite smoke|voice|generality] [--max-usd <n>]`
 * (phase 4, plan decision 4).
 *
 * Loads the REAL agent living at `$AZIZ_HOME/agents/<name>` — its own
 * `agent.yaml`, its own vault, its own audit journal — and runs one suite
 * against it through {@link runSuiteWithOptions}: the real, full
 * `AgentRuntime` (policy, MCP, journal), never a bare session. No channel is
 * connected (chat mode): the runner captures replies directly, exactly as
 * `aziz chat` does.
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FileEventJournal, parseAgentConfig, type AgentConfig } from '@aziz/core';
import {
  ensureJournalHmacKey,
  resolveClaudeConfigDir,
  resolveForeignAgentDirs,
} from '@aziz/agent-host';
import {
  companyMcpServerEntry,
  generalityCases,
  GENERALITY_MIN_SCORE,
  mcpServerEntry,
  runSuiteWithOptions,
  smokeCases,
  SMOKE_MIN_SCORE,
  voiceCases,
  VOICE_MIN_SCORE,
  writeReport,
  type SuiteReport,
} from '@aziz/evals';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';

/**
 * Suite name -> case builder, its default hard budget (revision 2, §7), and
 * the score at or above which the run counts as a PASS.
 *
 * The thresholds are not defined here: each suite exports its own
 * (`SMOKE_MIN_SCORE`, `VOICE_MIN_SCORE`, `GENERALITY_MIN_SCORE`), next to the
 * cases whose nature justifies them. This table only wires them up, so a suite
 * that gains or loses a case cannot drift away from the bar it is judged by.
 */
const SUITES: Record<
  'smoke' | 'voice' | 'generality',
  {
    cases: (config: AgentConfig) => ReturnType<typeof voiceCases>;
    defaultMaxUsd: number;
    minScore: number;
  }
> = {
  smoke: { cases: () => smokeCases(), defaultMaxUsd: 2, minScore: SMOKE_MIN_SCORE },
  voice: { cases: voiceCases, defaultMaxUsd: 1, minScore: VOICE_MIN_SCORE },
  generality: { cases: () => generalityCases(), defaultMaxUsd: 4, minScore: GENERALITY_MIN_SCORE },
};

export type SuiteName = keyof typeof SUITES;

export function isSuiteName(value: string): value is SuiteName {
  return Object.hasOwn(SUITES, value);
}

/** The pass bar of a suite, exported by the suite itself. */
export function suiteMinScore(suite: SuiteName): number {
  return SUITES[suite].minScore;
}

/**
 * Run one suite against the REAL agent living at `$AZIZ_HOME/agents/<name>` —
 * its own `agent.yaml`, its own vault, its own audit journal — through the
 * real, full `AgentRuntime`.
 *
 * Exported because `aziz improve apply` runs the smoke suite ITSELF before
 * touching `voice.md` (phase 4 review, blocker 4). Both commands must exercise
 * exactly the same agent, loaded exactly the same way; two copies of this
 * wiring would be two subtly different agents wearing the same name.
 */
export async function runSuiteForAgent(params: {
  azizHome: string;
  name: string;
  suite: SuiteName;
  maxUsd: number;
}): Promise<SuiteReport> {
  const { azizHome, name, suite, maxUsd } = params;
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }

  const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
  const workspaceCwd = join(paths.root, 'workspace');
  await mkdir(workspaceCwd, { recursive: true, mode: 0o700 });

  const vault = await loadAgentVault(paths);
  const journal = FileEventJournal.create({
    filePath: paths.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });

  return runSuiteWithOptions({
    suite,
    agent: config.name,
    cases: SUITES[suite].cases(config),
    journal,
    maxUsd,
    options: {
      config,
      stateDir: paths.stateDir,
      agentDir: paths.root,
      vault,
      journal,
      // Chat mode: no Slack channel is connected for an eval run, the
      // same way `aziz chat` drives a real session locally.
      channel: null,
      configDir: resolveClaudeConfigDir(config),
      workspaceCwd,
      voicePath: paths.voiceMd,
      mcpServerEntry: mcpServerEntry(),
      companyMcpServerEntry: companyMcpServerEntry(),
      company: null,
      azizHome,
      extraProtectedPaths: await resolveForeignAgentDirs(azizHome, config.name),
      resolveExtraProtectedPaths: () => resolveForeignAgentDirs(azizHome, config.name),
    },
  });
}

interface EvalsCommandOptions {
  suite: string;
  maxUsd?: string;
}

/** Print a short, human-readable summary of a finished suite run. */
function printReport(report: SuiteReport): void {
  console.log(`Suite "${report.suite}" pour "${report.agent}" — ${report.date}`);
  console.log(`  score : ${String(report.score)}/${String(report.total)}`);
  console.log(`  coût  : $${report.costUsd.toFixed(4)}`);
  for (const result of report.results) {
    const mark = result.pass ? 'OK  ' : 'FAIL';
    console.log(
      `  [${mark}] ${result.caseId} (essais: ${String(result.attempts)}, $${result.costUsd.toFixed(4)}) — ${result.detail}`,
    );
  }
}

/** True when the current working directory looks like this repo's checkout (has a `docs/` dir). */
async function inRepoCheckout(): Promise<string | null> {
  const docsDir = join(process.cwd(), 'docs');
  return (await pathExists(docsDir)) ? docsDir : null;
}

/** Register `aziz evals <name>`. */
export function registerEvalsCommand(program: Command): void {
  program
    .command('evals')
    .description("Executer une suite d'evaluations contre un agent reel")
    .argument('<name>', "nom de l'agent")
    .option('--suite <suite>', 'smoke | voice | generality', 'smoke')
    .option('--max-usd <n>', 'plafond de depense dur pour la suite')
    .action(async (name: string, options: EvalsCommandOptions) => {
      if (!isSuiteName(options.suite)) {
        throw new Error(
          `suite inconnue "${options.suite}" ; attendu : ${Object.keys(SUITES).join(', ')}`,
        );
      }
      const suiteDef = SUITES[options.suite];
      const maxUsd = options.maxUsd !== undefined ? Number(options.maxUsd) : suiteDef.defaultMaxUsd;
      if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
        throw new Error(`--max-usd invalide : ${String(options.maxUsd)}`);
      }

      const azizHome = resolveAzizHome();
      const suite = options.suite;
      const report = await runSuiteForAgent({ azizHome, name, suite, maxUsd });

      printReport(report);

      const dateSlug = report.date.replace(/[:.]/g, '-');
      const homeReportPath = join(azizHome, 'evals', `${report.agent}-${suite}-${dateSlug}.json`);
      await writeReport(homeReportPath, report);
      console.log(`Rapport persiste : ${homeReportPath}`);

      const docsDir = await inRepoCheckout();
      if (docsDir !== null) {
        const docsReportPath = join(docsDir, 'evals', `${report.agent}-${suite}-${dateSlug}.json`);
        await writeReport(docsReportPath, report);
        console.log(`Rapport persiste (repo) : ${docsReportPath}`);
      }

      // A run that scored under its suite's bar must FAIL, not merely print a
      // number (phase 4 review, minor 14). `aziz evals` is the thing a human —
      // or a CI job, or `aziz improve apply` — asks "is this build alright?";
      // an exit code of 0 for a regressed suite makes it answer "yes" to a
      // question it never checked. `process.exitCode` rather than
      // `process.exit()`: the report has just been written to two places and
      // stdout must be flushed before the process leaves.
      if (report.score < suiteDef.minScore) {
        console.error(
          `ECHEC : score ${String(report.score)}/${String(report.total)} sous le seuil de la ` +
            `suite "${suite}" (${String(suiteDef.minScore)}).`,
        );
        process.exitCode = 1;
      }
    });
}
