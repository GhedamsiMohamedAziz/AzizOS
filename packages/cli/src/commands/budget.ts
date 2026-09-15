/**
 * `aziz budget set|show|unset|sync` -- makes the company OS's `budgets`
 * table (phase 3's `Company.setBudget`/`remaining`) an actual operator
 * surface (feature blitz, iteration 2).
 *
 * Until this command existed, nothing ever wrote to `company.sqlite`'s
 * `budgets` table: `Company.remaining()` always returned `null`, and the
 * agent-host's day/month enforcement (already wired in `runtime.ts`) was
 * dead code. `set`/`unset` are the direct lever; `sync` is the declarative
 * bridge from `agent.yaml`'s `limits.budget_usd` to that same table, so an
 * operator can promote what is declared to what is actually enforced without
 * retyping the numbers.
 *
 * All of these act as a human ({@link humanActor}) -- same rule as
 * `commands/company.ts`: an agent never sets its own budget.
 */

import { readFile } from 'node:fs/promises';

import type { Company } from '@aziz/company';
import { parseAgentConfig } from '@aziz/core';
import type { AdminBudgetMutationResult } from '@aziz/web';
import type { Command } from 'commander';

import { humanActor, openCompany } from '../company-store.js';
import { agentPaths, listAgentNames, pathExists, resolveAzizHome } from '../home.js';

/** `12.30 $`, two decimals. */
function usd(amount: number): string {
  return `${amount.toFixed(2)} $`;
}

/** Pad `value` to `width` columns (never truncates -- alignment, not layout). */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

function parseAmount(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${flag} doit etre un nombre >= 0, recu "${raw}"`);
  }
  return value;
}

interface BudgetSetOptions {
  day?: string;
  month?: string;
  task?: string;
}

/**
 * The three ENFORCED-budget mutations, as plain functions -- the shared
 * implementation behind both `aziz budget set|sync|unset` below and the
 * dashboard's `POST /api/admin/budget[/sync|/unset]` (wired through
 * `AdminActions` in `admin-actions.ts`). Same shape as `policy.ts` and
 * `memory.ts`: no CLI or HTTP concern baked in, and exactly ONE code path
 * writing `company.sqlite`'s `budgets` table.
 *
 * Every one of them acts as {@link humanActor}: an agent never sets its own
 * budget, whether the click came from a terminal or from a browser.
 */
export async function setAgentBudget(
  azizHome: string,
  agent: string,
  caps: { perTaskUsd: number; perDayUsd: number; perMonthUsd: number },
): Promise<AdminBudgetMutationResult> {
  for (const [label, value] of [
    ['par tache', caps.perTaskUsd],
    ['jour', caps.perDayUsd],
    ['mois', caps.perMonthUsd],
  ] as const) {
    if (!Number.isFinite(value) || value <= 0) {
      return { ok: false, error: `plafond ${label} invalide : attendu un nombre > 0` };
    }
  }
  const company = await openCompany(azizHome);
  try {
    const created = await company.setBudget(humanActor(), agent, {
      per_task_usd: caps.perTaskUsd,
      per_day_usd: caps.perDayUsd,
      per_month_usd: caps.perMonthUsd,
    });
    return {
      ok: true,
      perTaskUsd: created.per_task_usd,
      perDayUsd: created.per_day_usd,
      perMonthUsd: created.per_month_usd,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    company.close();
  }
}

/** Promote what `agent.yaml` DECLARES (`limits.budget_usd`) to what is ENFORCED. */
export async function syncAgentBudget(
  azizHome: string,
  agent: string,
): Promise<AdminBudgetMutationResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    return { ok: false, error: `agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas` };
  }
  let config;
  try {
    config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return setAgentBudget(azizHome, agent, {
    perTaskUsd: config.limits.budget_usd.per_task,
    perDayUsd: config.limits.budget_usd.per_day,
    perMonthUsd: config.limits.budget_usd.per_month,
  });
}

/** Remove the row: back to unconstrained operation. Removing nothing is still `ok`. */
export async function unsetAgentBudget(
  azizHome: string,
  agent: string,
): Promise<AdminBudgetMutationResult> {
  const company = await openCompany(azizHome);
  try {
    await company.unsetBudget(humanActor(), agent);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    company.close();
  }
}

/** Print one agent's caps + current spend + remaining (or "sans plafond"). */
function printBudgetRow(agent: string, company: Company): void {
  const budget = company.getBudget(agent);
  if (budget === null) {
    console.log(`${col(agent, 16)}sans plafond (aucune ligne budgets -- non contraint)`);
    return;
  }
  const remaining = company.remaining(agent);
  const spentDay = company.spentToday(agent);
  const spentMonth = company.spentThisMonth(agent);
  console.log(col(agent, 16));
  console.log(`  tache : ${usd(budget.per_task_usd)}`);
  console.log(
    `  jour  : ${usd(spentDay)} / ${usd(budget.per_day_usd)}  (reste ${usd(remaining?.day ?? 0)})`,
  );
  console.log(
    `  mois  : ${usd(spentMonth)} / ${usd(budget.per_month_usd)}  (reste ${usd(remaining?.month ?? 0)})`,
  );
}

/** Register `aziz budget set|show|unset|sync`. */
export function registerBudgetCommands(program: Command): void {
  const budget = program
    .command('budget')
    .description('Gerer les plafonds de depense CONTRAIGNANTS (table budgets, company OS)');

  budget
    .command('set')
    .description("Fixer (ou remplacer) le plafond d'un agent")
    .argument('<agent>', "nom de l'agent")
    .option('--task <usd>', 'plafond par tache en USD', '1')
    .requiredOption('--day <usd>', 'plafond journalier en USD')
    .requiredOption('--month <usd>', 'plafond mensuel en USD')
    .action(async (agent: string, options: Required<BudgetSetOptions>) => {
      const result = await setAgentBudget(resolveAzizHome(), agent, {
        perTaskUsd: parseAmount(options.task ?? '1', '--task'),
        perDayUsd: parseAmount(options.day, '--day'),
        perMonthUsd: parseAmount(options.month, '--month'),
      });
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Budget fixe pour ${agent} :`);
      console.log(`  tache : ${usd(result.perTaskUsd ?? 0)}`);
      console.log(`  jour  : ${usd(result.perDayUsd ?? 0)}`);
      console.log(`  mois  : ${usd(result.perMonthUsd ?? 0)}`);
    });

  budget
    .command('show')
    .description('Afficher le(s) plafond(s) applique(s), la depense courante et le reste')
    .argument('[agent]', "nom de l'agent (omis = tous les agents connus)")
    .action(async (agent?: string) => {
      const azizHome = resolveAzizHome();
      const company = await openCompany(azizHome);
      try {
        const agents = agent !== undefined ? [agent] : await listAgentNames(azizHome);
        if (agents.length === 0) {
          console.log('Aucun agent connu.');
          return;
        }
        for (const name of agents) {
          printBudgetRow(name, company);
        }
      } finally {
        company.close();
      }
    });

  budget
    .command('unset')
    .description("Supprimer la ligne budgets d'un agent (retour a un fonctionnement non contraint)")
    .argument('<agent>', "nom de l'agent")
    .action(async (agent: string) => {
      const azizHome = resolveAzizHome();
      // Read the row BEFORE removing it, so the message can still tell an
      // operator whether anything was actually constraining this agent.
      const company = await openCompany(azizHome);
      let hadRow: boolean;
      try {
        hadRow = company.getBudget(agent) !== null;
      } finally {
        company.close();
      }
      const result = await unsetAgentBudget(azizHome, agent);
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        hadRow
          ? `Budget supprime pour ${agent} : plus aucun plafond jour/mois contraignant.`
          : `${agent} n'avait aucune ligne budgets.`,
      );
    });

  budget
    .command('sync')
    .description(
      "Recopier les plafonds declares d'agent.yaml (limits.budget_usd) dans la table budgets",
    )
    .argument('[agent]', "nom de l'agent (omis avec --all)")
    .option('--all', 'synchroniser tous les agents connus')
    .action(async (agent: string | undefined, options: { all?: boolean }) => {
      const azizHome = resolveAzizHome();
      if (options.all !== true && agent === undefined) {
        throw new Error('precisez un agent, ou "--all" pour tous les synchroniser');
      }
      const targets = options.all === true ? await listAgentNames(azizHome) : [agent as string];
      if (targets.length === 0) {
        console.log('Aucun agent a synchroniser.');
        return;
      }
      for (const name of targets) {
        const result = await syncAgentBudget(azizHome, name);
        if (!result.ok) {
          console.log(`${col(name, 16)}ignore -- ${result.error ?? 'raison inconnue'}`);
          continue;
        }
        console.log(
          `${col(name, 16)}synchronise -- tache ${usd(result.perTaskUsd ?? 0)}, jour ${usd(
            result.perDayUsd ?? 0,
          )}, mois ${usd(result.perMonthUsd ?? 0)}`,
        );
      }
    });
}
