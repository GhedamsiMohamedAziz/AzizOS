/**
 * `aziz doctor <name>` (phase 5, CTO volet exigence 6).
 *
 * Born from a real failure mode named in the phase-5 plan: an execution
 * agent that "plans instead of executing" because its budgets/turns are too
 * low or it has no GitHub credentials -- the agent looks healthy (it talks
 * fine) but cannot actually finish a real task. This command answers, before
 * a single Claude turn is spent, "can this agent execute?" and exits
 * non-zero when the answer is no for a `profile: execution` agent.
 *
 * Deliberately does NOT run a real Claude turn to check the login: a 1-turn
 * probe costs real subscription budget for a health check that should be
 * free and instant. It checks the binary is on PATH and, when a dedicated
 * `accounts.claude.config_dir` is configured, that the directory exists --
 * the actual OAuth state inside it is opaque without spending a turn.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import {
  resolveClaudeConfigDir,
  resolvePlaybooksDir,
  resolveSkillsCatalogPath,
} from '@aziz/agent-host';
import {
  assertSecureAzizHome,
  GITHUB_APP_PRIVATE_KEY,
  GITHUB_PAT,
  parseAgentConfig,
} from '@aziz/core';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { findPeerAsymmetries } from './team.js';

const execFileAsync = promisify(execFile);

/** Severity of one check. */
export type CheckStatus = 'ok' | 'warn' | 'fail';

/** One line of `aziz doctor` output. */
export interface DoctorCheck {
  status: CheckStatus;
  message: string;
}

/** Full result of {@link runDoctor}. */
export interface DoctorReport {
  name: string;
  profile: 'execution' | 'conversation';
  checks: DoctorCheck[];
  /** `false` only for a `profile: execution` agent missing a hard requirement. */
  canExecute: boolean;
}

const STATUS_PREFIX: Record<CheckStatus, string> = {
  ok: '[OK]  ',
  warn: '[WARN]',
  fail: '[FAIL]',
};

async function claudeCliPresent(): Promise<boolean> {
  try {
    await execFileAsync('claude', ['--version']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Report on `$AZIZ_HOME`'s own shape (threat model H7).
 *
 * Uses the very function every command resolves the home with, so the check
 * can never drift from the rule it reports on: if `assertSecureAzizHome`
 * accepts the path, doctor says `ok`; if it refuses it, doctor prints the
 * refusal — which already carries the `chmod 700` that fixes the usual case.
 */
function azizHomeCheck(azizHome: string): DoctorCheck {
  try {
    const canonical = assertSecureAzizHome(azizHome);
    return { status: 'ok', message: `AZIZ_HOME sain (${canonical}, 0700, proprietaire courant).` };
  } catch (error) {
    return { status: 'fail', message: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Run every health check for agent `name` under `azizHome`. Pure of
 * `console.log`/`process.exit` so it is directly testable and reusable.
 *
 * @throws {Error} When the agent does not exist at all.
 */
export async function runDoctor(azizHome: string, name: string): Promise<DoctorReport> {
  const paths = agentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${name}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  const isExecution = config.profile === 'execution';
  const checks: DoctorCheck[] = [];

  // 0. `$AZIZ_HOME` itself. Threat model H7: it is the root of trust of the
  // whole system, and since 2026-09-09 a root that is not a directory owned by
  // this uid in mode 0700 is REFUSED at resolution. A home created before that
  // change (or by an `umask 022` shell) still has mode 0755 and every command
  // now fails; doctor is where an operator finds out why, and what to type.
  checks.push(azizHomeCheck(azizHome));

  // 1. claude CLI present + config dir sanity.
  const claudePresent = await claudeCliPresent();
  checks.push(
    claudePresent
      ? { status: 'ok', message: '`claude` present sur le PATH.' }
      : {
          status: 'fail',
          message: '`claude` introuvable sur le PATH -- aucune session ne peut demarrer.',
        },
  );
  const configDir = resolveClaudeConfigDir(config);
  if (configDir !== '') {
    const dirExists = await pathExists(configDir);
    checks.push(
      dirExists
        ? {
            status: 'ok',
            message: `accounts.claude.config_dir existe (${configDir}) -- login a verifier manuellement (aucun tour depense ici).`,
          }
        : {
            status: 'fail',
            message: `accounts.claude.config_dir (${configDir}) n'existe pas -- lancez \`aziz connect claude ${name}\`.`,
          },
    );
  } else {
    checks.push({
      status: 'ok',
      message: 'accounts.claude absent -- herite du login abonnement de l hote (normal).',
    });
  }

  // 2. Slack tokens in the vault.
  const vault = await loadAgentVault(paths);
  const hasSlackBot = await vault.has('SLACK_BOT_TOKEN');
  const hasSlackApp = await vault.has('SLACK_APP_TOKEN');
  if (hasSlackBot && hasSlackApp) {
    checks.push({ status: 'ok', message: 'Jetons Slack presents dans le coffre.' });
  } else if (!hasSlackBot && !hasSlackApp) {
    checks.push({
      status: 'warn',
      message: 'Aucun jeton Slack -- `aziz connect slack` si cet agent doit parler sur Slack.',
    });
  } else {
    checks.push({
      status: 'warn',
      message: 'Jeton Slack partiel (bot ou app manquant) -- `aziz connect slack` a refaire.',
    });
  }

  // 3. GitHub credentials.
  let hasGithub: boolean;
  if (config.accounts.github === undefined) {
    hasGithub = false;
    checks.push({
      status: isExecution ? 'fail' : 'warn',
      message: isExecution
        ? 'Aucune identite GitHub (accounts.github absent) -- un agent execution ne peut pas ouvrir de PR.'
        : 'Aucune identite GitHub -- normal pour un profil conversation, sinon `aziz connect github`.',
    });
  } else if (config.accounts.github.kind === 'pat') {
    hasGithub = await vault.has(GITHUB_PAT);
    checks.push(
      hasGithub
        ? { status: 'ok', message: 'GitHub (PAT) connecte.' }
        : {
            status: isExecution ? 'fail' : 'warn',
            message: `accounts.github declare un PAT mais ${GITHUB_PAT} est absent du coffre -- relancez \`aziz connect github\`.`,
          },
    );
  } else {
    hasGithub = await vault.has(GITHUB_APP_PRIVATE_KEY);
    checks.push(
      hasGithub
        ? { status: 'ok', message: 'GitHub (App) connecte.' }
        : {
            status: isExecution ? 'fail' : 'warn',
            message: `accounts.github declare une App mais ${GITHUB_APP_PRIVATE_KEY} est absent du coffre -- relancez \`aziz connect github\`.`,
          },
    );
  }

  // 4. Budgets/turns compatible with the declared profile (findings review
  // §10): the hard floor below which a profile-execution agent genuinely
  // CANNOT finish a real task (max_turns_per_task=30, budget_usd.per_task=1)
  // stays a `fail`, but the REAL execution profile the templates ship
  // (`aziz agent create --template engineer`, `aziz team create`) expects
  // 80 turns / 4 $ -- anything between the hard floor and that expectation
  // is technically executable but was never verified against, so it is a
  // `warn`, not a silent `ok`.
  const HARD_MIN_TURNS = 30;
  const HARD_MIN_BUDGET_USD = 1;
  const EXPECTED_TURNS = 80;
  const EXPECTED_BUDGET_USD = 4;
  const turnsOk = config.limits.max_turns_per_task >= HARD_MIN_TURNS;
  const budgetOk = config.limits.budget_usd.per_task >= HARD_MIN_BUDGET_USD;
  const turnsExpected = config.limits.max_turns_per_task >= EXPECTED_TURNS;
  const budgetExpected = config.limits.budget_usd.per_task >= EXPECTED_BUDGET_USD;
  if (isExecution && (!turnsOk || !budgetOk)) {
    checks.push({
      status: 'fail',
      message:
        `Budgets trop bas pour un profil execution (max_turns_per_task=${config.limits.max_turns_per_task}, ` +
        `budget_usd.per_task=${config.limits.budget_usd.per_task}) -- l'agent planifiera au lieu ` +
        `d'executer. Minimum absolu : max_turns_per_task >= ${String(HARD_MIN_TURNS)}, ` +
        `budget_usd.per_task >= ${String(HARD_MIN_BUDGET_USD)}.`,
    });
  } else if (isExecution && (!turnsExpected || !budgetExpected)) {
    checks.push({
      status: 'warn',
      message:
        `Budgets sous le seuil attendu pour un profil execution (max_turns_per_task=${config.limits.max_turns_per_task}, ` +
        `budget_usd.per_task=${config.limits.budget_usd.per_task}) -- au-dessus du minimum absolu ` +
        `(>= ${String(HARD_MIN_TURNS)}/${String(HARD_MIN_BUDGET_USD)}$), mais en dessous de ce qu'un ` +
        `profil execution attend reellement (>= ${String(EXPECTED_TURNS)}/${String(EXPECTED_BUDGET_USD)}$).`,
    });
  } else {
    checks.push({
      status: 'ok',
      message: `Budgets : max_turns_per_task=${config.limits.max_turns_per_task}, budget_usd.per_task=${config.limits.budget_usd.per_task}$.`,
    });
  }

  // 5. Workspace repos present for an execution agent.
  if (isExecution && config.workspace.repos.length === 0) {
    checks.push({
      status: 'warn',
      message: 'workspace.repos est vide -- un agent execution n a rien a cloner/livrer.',
    });
  } else if (config.workspace.repos.length > 0) {
    checks.push({
      status: 'ok',
      message: `workspace.repos : ${config.workspace.repos.join(', ')}.`,
    });
  }

  // 6. Plugins/content resolvable (playbooks, skills catalogue).
  const playbooksDir = await resolvePlaybooksDir();
  checks.push(
    playbooksDir !== undefined
      ? { status: 'ok', message: `playbooks/ resolu : ${playbooksDir}.` }
      : { status: 'warn', message: 'playbooks/ introuvable -- aucun playbook ne sera disponible.' },
  );
  const skillsCatalog = await resolveSkillsCatalogPath();
  checks.push(
    skillsCatalog !== undefined
      ? { status: 'ok', message: `skills-catalog.json resolu : ${skillsCatalog}.` }
      : {
          status: 'warn',
          message: 'skills-catalog.json introuvable -- skill_acquire n aura rien a proposer.',
        },
  );

  // 7. Peer symmetry (findings review §3): a declared peer not declared
  // BACK is counted as a HUMAN by that peer's own `passesPeerGates`
  // (`isPeerUser` returns `false` there), which silently disarms the
  // anti-loop guard and the designated-responder rule for every message
  // that peer sends. `warn` rather than `fail`: the agent can still
  // execute, it just runs with a disarmed native-collaboration guard.
  if (config.slack.peer_agents.length > 0) {
    const asymmetries = await findPeerAsymmetries(azizHome, name, config.slack.peer_agents);
    if (asymmetries.length > 0) {
      checks.push({
        status: 'warn',
        message:
          'Asymetrie de peer_agents : ' +
          asymmetries.map((a) => `${a.peer} ne declare pas ${a.agent} en retour`).join(', ') +
          ' -- relancez `aziz team link`.',
      });
    } else {
      checks.push({ status: 'ok', message: 'slack.peer_agents symetriques.' });
    }
  }

  const canExecute = !isExecution || (claudePresent && hasGithub && turnsOk && budgetOk);

  return { name, profile: config.profile, checks, canExecute };
}

/** Register `aziz doctor <name>`. */
export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description(
      "Verifier qu'un agent peut reellement executer : CLI claude, coffre (Slack/GitHub), " +
        'budgets/tours compatibles avec son profil, workspace, plugins.',
    )
    .argument('<name>', "nom de l'agent")
    .action(async (name: string) => {
      const azizHome = resolveAzizHome();
      const report = await runDoctor(azizHome, name);

      console.log(`aziz doctor ${name} -- profil: ${report.profile}`);
      console.log('');
      for (const check of report.checks) {
        console.log(`${STATUS_PREFIX[check.status]} ${check.message}`);
      }
      console.log('');
      if (report.profile === 'execution') {
        console.log(
          report.canExecute
            ? 'Verdict : cet agent execution peut executer une tache reelle.'
            : 'Verdict : cet agent execution NE PEUT PAS executer une tache reelle.',
        );
      } else {
        console.log('Verdict : profil conversation -- pas de garde execution a l appliquer.');
      }

      if (!report.canExecute) {
        process.exitCode = 1;
      }
    });
}
