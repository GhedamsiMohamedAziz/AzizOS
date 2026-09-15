#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

import { writeAgentConfig } from './admin-actions.js';
import { registerAgentCommand } from './commands/agent-create.js';
import { registerAgentLifecycleCommands } from './commands/agent-lifecycle.js';
import { registerAgentsCommand } from './commands/agents.js';
import { registerAlertsCommand } from './commands/alerts.js';
import { registerApprovalsCommand } from './commands/approvals.js';
import { registerAuditCommand } from './commands/audit.js';
import { registerBackupCommand } from './commands/backup.js';
import { registerBudgetCommands } from './commands/budget.js';
import { registerChatCommand } from './commands/chat.js';
import { registerCompanyCommands } from './commands/company.js';
import { registerConnectCommand } from './commands/connect.js';
import { registerCostCommand } from './commands/cost.js';
import { registerDashboardCommand } from './commands/dashboard.js';
import { registerDeployCommand } from './commands/deploy.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerEvalsCommand } from './commands/evals.js';
import { registerGitCredentialCommand } from './commands/git-credential.js';
import { registerImproveCommand } from './commands/improve.js';
import { registerInitCommand } from './commands/init.js';
import { registerJournalCommand } from './commands/journal.js';
import { registerLogsCommand } from './commands/logs.js';
import { registerMemoryCommand } from './commands/memory.js';
import { registerPolicyCommand } from './commands/policy.js';
import { registerRestartCommand } from './commands/restart.js';
import { registerReviseCommands } from './commands/revise.js';
import { registerServerCommand } from './commands/server.js';
import { registerSkillsCommand } from './commands/skills.js';
import { registerReportCommand } from './commands/report.js';
import { registerStandupCommand } from './commands/standup.js';
import { registerStatusCommand } from './commands/status.js';
import { registerTeamCommand } from './commands/team.js';
import { registerUpgradeCommand } from './commands/upgrade.js';
import { registerUsersCommand } from './commands/users.js';
import { registerVersionCommand } from './commands/version-env.js';
import { registerWatchCommand } from './commands/watch.js';
import { registerWorkflowCommand } from './commands/workflow.js';
import { resolveAzizHome } from './home.js';
import { CLI_VERSION } from './version.js';

/** Build the `aziz` commander program (no side effects; safe to call from tests). */
export function buildProgram(): Command {
  const program = new Command();
  program
    .name('aziz')
    .description("AZIZ -- systeme d'exploitation pour employes IA")
    .version(CLI_VERSION)
    // Throw instead of calling process.exit() on parse errors, so the CLI
    // API (parseAsync) stays usable in-process from tests.
    .exitOverride();

  registerInitCommand(program);
  // Phase 8 : le groupe `aziz agent` porte aussi le cycle de vie complet
  // (archive/restore/duplicate/identity/avatar). Il est accroche ici, et non
  // depuis `agent-create.ts`, pour que `agent-lifecycle.ts` puisse reutiliser
  // le `writeAgentConfig` d'`admin-actions.ts` sans cycle d'import.
  registerAgentLifecycleCommands(registerAgentCommand(program), resolveAzizHome, writeAgentConfig);
  registerConnectCommand(program);
  // Lot « Identite GitHub par agent » : le helper de credential git que
  // `GIT_CONFIG_GLOBAL` de chaque agent designe. Invoque par git, jamais par
  // un humain -- c'est ce qui permet a un agent de pousser sous SON identite
  // plutot que sous celle de la machine.
  registerGitCredentialCommand(program);
  registerStatusCommand(program);
  registerChatCommand(program);
  registerDeployCommand(program);
  registerLogsCommand(program);
  registerServerCommand(program);

  // Phase 3, lot F: company OS (goal/project/task/member), versioned config
  // (revise/rollback), CLI approvals, standup.
  registerCompanyCommands(program);
  registerReviseCommands(program);
  registerApprovalsCommand(program);
  registerStandupCommand(program);

  // Lot « Tâches ++ » §4 : le bilan de la semaine, agrégé une fois depuis les
  // sources existantes (journal de la company, journaux d'agents, ledger,
  // mémoire) — ce que l'étape `ask` du workflow `rapport-hebdo` reçoit.
  registerReportCommand(program);

  // Phase 4, lot C: evals against a real agent (`aziz evals`).
  registerEvalsCommand(program);

  // Phase 4, lot D: costs and governed self-improvement.
  registerCostCommand(program);
  registerImproveCommand(program);

  // Phase 5, CTO volet (exigence 6): team of role-templated agents, health check.
  registerTeamCommand(program);
  registerDoctorCommand(program);

  // Phase 6, lot B: read-only local dashboard and the resident supervisor.
  registerDashboardCommand(program);
  registerWatchCommand(program);

  // Lot « Utilisateurs & rôles » : plusieurs humains sur le meme dashboard,
  // chacun avec son jeton et son role. `dashboard.token` reste valable.
  registerUsersCommand(program);

  // Incident 2026-09-07 cleanup: rotate a broken audit journal, backfill
  // ledger spend the journal recorded but a stale host never wrote. Also
  // registers `journal verify`/`journal tail` (feature blitz, iteration 1).
  registerJournalCommand(program);

  // Feature blitz, iteration 1: CLI ops (status --json, agents list,
  // bounded log/journal tail, restart, version --env).
  registerAgentsCommand(program);
  registerRestartCommand(program);
  registerVersionCommand(program);

  // Feature blitz, iteration 2: budgets contraignants (jour/mois) sur la
  // table `budgets` de company.sqlite, jusque-la jamais remplie.
  registerBudgetCommands(program);

  // Feature blitz, iteration 4: editeur de politique depuis le dashboard.
  // `aziz policy test` reuses the exact same engine call as the dashboard's
  // simulator and `AdminActions.testPolicy`.
  registerPolicyCommand(program);

  // Phase 8: real operator alerts (crash loop, unhealthy, suspended, circuit
  // opened, budget exceeded, policy violation, journal integrity) -- read
  // back with `aziz alerts list`, proved end-to-end with `aziz alerts test`.
  registerAlertsCommand(program);
  // Lot « P1 produit » : lecture seule du journal d'audit d'administration,
  // exactement le code que sert `GET /api/admin/audit`.
  registerAuditCommand(program);

  // Phase 8: skills & capacites gerables depuis le dashboard (`aziz skills
  // list|catalog|add|remove`, mirroring `AdminActions.{list,acquire,remove}Skill`).
  registerSkillsCommand(program);

  // Mémoire v2 (ADR-0008): lire, chercher, epingler, oublier et consolider la
  // memoire d'un agent -- et la memoire d'equipe partagee, sous le nom "team".
  registerMemoryCommand(program);

  // Lot « Sauvegarde, restauration, mise a jour » : `aziz backup
  // create|verify|restore|list` et `aziz upgrade` (+ `aziz migrations`). Les
  // deux vivent ici et non dans un binaire separe parce qu'une sauvegarde qui
  // ne s'installe pas avec le produit n'est jamais lancee.
  registerBackupCommand(program);
  registerUpgradeCommand(program);

  // Workflows (lot 1 de docs/plans/workflows-cron.md) : valider, inventorier,
  // importer et (des)activer des definitions. Le moteur qui les execute est
  // le lot 2 et vit dans `aziz watch`, pas ici.
  registerWorkflowCommand(program);

  return program;
}

async function main(): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(process.argv);
}

/**
 * True when this file IS the program (`node main.js …`), not an import from a
 * test. Compared on real paths: an installed copy is reached through a
 * `current` symlink (see RUNBOOK « Copie installée »), and a textual
 * comparison made the whole CLI a silent no-op there (2026-09-09).
 */
function isDirectExecution(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return false;
  }
}
if (isDirectExecution()) {
  main().catch((error: unknown) => {
    // `--version`/`--help` (and commander's own usage errors) come through
    // here too: `exitOverride()` makes commander throw instead of calling
    // process.exit() so parseAsync() stays usable in-process from tests, but
    // that means the *expected* `--version` output also lands in this catch.
    // Commander already wrote it (stdout for version/help, stderr for usage
    // errors) and carries the correct process exit code on the error --
    // printing error.message again here would duplicate it, and forcing
    // exitCode = 1 would turn a successful `aziz --version` into a failure.
    if (error instanceof CommanderError) {
      process.exitCode = error.exitCode;
      return;
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
