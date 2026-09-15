/**
 * `aziz workflow` — the read/validate surface of workflows (lot 1 of
 * `docs/plans/workflows-cron.md`).
 *
 * Everything here is about *definitions*: validating a file, listing what is
 * installed, showing one with its next cron occurrences, importing an
 * example, turning one on or off. Nothing here runs anything — the engine is
 * lot 2, and it lives in `aziz watch`, not in a CLI invocation an operator
 * could close halfway through.
 *
 * Failures set `process.exitCode = 1` rather than calling `process.exit()`:
 * the errors have just been printed, and a hard exit truncates stdout when it
 * is a pipe.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  importDefinition,
  isCronTrigger,
  isEventTrigger,
  listDefinitions,
  loadDefinition,
  nextRun,
  parseWorkflowDefinition,
  setEnabled,
  WorkflowValidationError,
  type RunStatus,
  type WorkflowDefinition,
} from '@aziz/workflows';
import type { Command } from 'commander';

import { humanActor } from '../company-store.js';
import { resolveAzizHome } from '../home.js';

/** Pad `value` to `width` columns (never truncates -- alignment, not layout). */
function col(value: string, width: number): string {
  return value.length >= width ? `${value} ` : value.padEnd(width);
}

/** `--var k=v`, repeatable. Commander hands us the accumulator back each time. */
function collectVar(raw: string, previous: Record<string, string>): Record<string, string> {
  const index = raw.indexOf('=');
  if (index <= 0) {
    throw new Error(`--var attend "cle=valeur", recu "${raw}"`);
  }
  return { ...previous, [raw.slice(0, index)]: raw.slice(index + 1) };
}

/** `1h 20m`, `45s`, from two ISO instants. */
function describeDuration(from: string, to: string): string {
  const ms = Math.max(0, new Date(to).getTime() - new Date(from).getTime());
  if (ms < 60_000) {
    return `${String(Math.round(ms / 1000))}s`;
  }
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60
    ? `${String(minutes)}m`
    : `${String(Math.floor(minutes / 60))}h ${String(minutes % 60)}m`;
}

/** One-line human summary of a definition's triggers. */
function describeTriggers(definition: WorkflowDefinition): string {
  return definition.triggers
    .map((trigger) => {
      if (isCronTrigger(trigger)) {
        return `cron ${trigger.cron}`;
      }
      if (isEventTrigger(trigger)) {
        return `event ${trigger.event}`;
      }
      return 'manual';
    })
    .join(', ');
}

/** Print a validation failure as one line per problem, and fail the command. */
function reportValidationError(error: unknown): void {
  if (!(error instanceof WorkflowValidationError)) {
    throw error;
  }
  console.error('Workflow invalide :');
  for (const issue of error.issues) {
    console.error(`  ${issue.path} : ${issue.message}`);
  }
  process.exitCode = 1;
}

/** Register `aziz workflow`. */
export function registerWorkflowCommand(program: Command): void {
  const workflow = program
    .command('workflow')
    .description('Definitions de workflows (validation, inventaire, activation)');

  workflow
    .command('validate')
    .description('Valider un fichier de definition et afficher son ordre topologique')
    .argument('<file>', 'chemin du fichier YAML')
    .action(async (file: string) => {
      const path = resolve(file);
      try {
        const { definition, order } = parseWorkflowDefinition(await readFile(path, 'utf8'));
        console.log(`OK : ${definition.name} (version ${String(definition.version)})`);
        console.log(`  declencheurs : ${describeTriggers(definition)}`);
        console.log(`  fuseau       : ${definition.timezone}`);
        console.log(`  budget       : ${definition.limits.budget_usd.toFixed(2)} $ par run`);
        console.log(`  ordre        : ${order.join(' -> ')}`);
      } catch (error) {
        reportValidationError(error);
      }
    });

  workflow
    .command('list')
    .description('Lister les workflows installes dans $AZIZ_HOME/workflows')
    .action(async () => {
      const stored = await listDefinitions(resolveAzizHome());
      if (stored.length === 0) {
        console.log(
          'Aucun workflow. Importez un exemple : "aziz workflow import workflows/examples/rapport-hebdo.yaml".',
        );
        return;
      }
      for (const { definition } of stored) {
        console.log(
          `${col(definition.name, 26)}${col(definition.enabled ? 'actif' : 'inactif', 9)}` +
            `${col(`v${String(definition.version)}`, 5)}${describeTriggers(definition)}`,
        );
      }
    });

  workflow
    .command('show')
    .description('Afficher une definition et le prochain passage de chaque declencheur cron')
    .argument('<name>', 'nom du workflow')
    .action(async (name: string) => {
      const { definition, order, path } = await loadDefinition(resolveAzizHome(), name);
      console.log(`${definition.name} — ${definition.description}`);
      console.log(`  fichier      : ${path}`);
      console.log(`  version      : ${String(definition.version)}`);
      console.log(`  etat         : ${definition.enabled ? 'actif' : 'inactif'}`);
      console.log(`  fuseau       : ${definition.timezone}`);
      console.log(
        `  limites      : ${definition.limits.budget_usd.toFixed(2)} $ / run, ` +
          `concurrence ${String(definition.limits.concurrency)} (${definition.limits.on_concurrent}), ` +
          `manque ${definition.limits.missed}`,
      );
      console.log('  declencheurs :');
      const from = new Date();
      for (const trigger of definition.triggers) {
        if (isCronTrigger(trigger)) {
          const next = nextRun(trigger.cron, definition.timezone, from);
          console.log(
            `    cron ${trigger.cron} — prochain passage : ${next?.toISOString() ?? 'aucun'}`,
          );
        } else if (isEventTrigger(trigger)) {
          const filters = Object.entries(trigger.filters ?? {})
            .map(([key, value]) => `${key}=${value}`)
            .join(' ');
          console.log(`    event ${trigger.event}${filters === '' ? '' : ` (${filters})`}`);
        } else {
          console.log('    manual');
        }
      }
      console.log('  etapes       :');
      for (const stepId of order) {
        const step = definition.steps.find((candidate) => candidate.id === stepId);
        if (step === undefined) {
          continue;
        }
        const needs = step.needs.length === 0 ? '' : ` <- ${step.needs.join(', ')}`;
        console.log(`    ${col(step.id, 20)}${col(step.type, 10)}${needs}`);
      }
    });

  workflow
    .command('import')
    .description('Copier une definition validee dans $AZIZ_HOME/workflows')
    .argument('<file>', 'chemin du fichier YAML')
    .action(async (file: string) => {
      try {
        const stored = await importDefinition(resolveAzizHome(), resolve(file));
        console.log(`Workflow importe : ${stored.definition.name} -> ${stored.path}`);
      } catch (error) {
        reportValidationError(error);
      }
    });

  // -------------------------------------------------------------------------
  // Runs (lot 2). None of these executes a step: the engine lives in
  // `aziz watch`. `run` creates a run row the supervisor picks up on its next
  // tick, `cancel`/`retry` move it, and the rest only read.
  // -------------------------------------------------------------------------

  workflow
    .command('run')
    .description("Creer un run manuel (le superviseur l'execute a son prochain tick)")
    .argument('<name>', 'nom du workflow')
    .option('--dry-run', 'afficher le plan et les substitutions, sans rien creer')
    .option('--var <k=v>', 'surcharger une variable (repetable)', collectVar, {})
    .action(async (name: string, options: { dryRun?: boolean; var: Record<string, string> }) => {
      const { openWorkflowSession } = await import('../workflows/engine.js');
      const session = await openWorkflowSession({ azizHome: resolveAzizHome() });
      try {
        if (options.dryRun === true) {
          const plan = session.engine.dryRun(name, options.var);
          console.log(`${plan.workflow} (version ${String(plan.version)}) — essai a blanc`);
          console.log(`  budget       : ${plan.budgetUsd.toFixed(2)} $ par run`);
          for (const step of plan.steps) {
            const needs = step.needs.length === 0 ? '' : ` <- ${step.needs.join(', ')}`;
            console.log(`  ${col(step.id, 20)}${col(step.type, 10)}${needs}`);
            for (const [field, value] of Object.entries(step.rendered)) {
              console.log(`      ${col(field, 14)}${value.replace(/\n/g, '\n' + ' '.repeat(24))}`);
            }
            for (const field of step.pending) {
              console.log(
                `      ${col(field, 14)}<non resolu : depend d'une etape qui n'a pas encore tourne>`,
              );
            }
          }
          console.log("Rien n'a ete cree (--dry-run).");
          return;
        }
        const result = await session.engine.createManualRun(name, {
          vars: options.var,
          actor: humanActor().name,
        });
        if (!result.created) {
          console.error(
            `Run non cree : ${String(result.reason)} (concurrence atteinte, "on_concurrent: skip").`,
          );
          process.exitCode = 1;
          return;
        }
        console.log(
          `Run cree : ${result.run.id} (${result.run.status}). ` +
            'Le superviseur "aziz watch" l\'execute a son prochain tick.',
        );
      } catch (error) {
        // An unknown name, or a workflow with no `manual: true` -- both are
        // operator mistakes with a clear sentence, not stack traces.
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      } finally {
        await session.close();
      }
    });

  workflow
    .command('runs')
    .description('Lister les runs, du plus recent au plus ancien')
    .option('--name <name>', 'limiter a ce workflow')
    .option('--status <status>', 'limiter a ce statut')
    .option('--limit <n>', 'nombre maximum de lignes (defaut 20)', '20')
    .action(async (options: { name?: string; status?: string; limit: string }) => {
      const { openWorkflowSession } = await import('../workflows/engine.js');
      const session = await openWorkflowSession({ azizHome: resolveAzizHome() });
      try {
        const runs = session.store.listRuns({
          ...(options.name === undefined ? {} : { workflow: options.name }),
          ...(options.status === undefined ? {} : { status: options.status as RunStatus }),
          limit: Number.parseInt(options.limit, 10) || 20,
        });
        if (runs.length === 0) {
          console.log('Aucun run.');
          return;
        }
        console.log(
          `${col('run', 18)}${col('workflow', 26)}${col('statut', 18)}${col('declencheur', 9)}cout`,
        );
        for (const run of runs) {
          console.log(
            `${col(run.id, 18)}${col(run.workflow, 26)}${col(run.status, 18)}` +
              `${col(run.trigger_kind, 9)}${run.cost_usd.toFixed(2)} $`,
          );
        }
      } finally {
        await session.close();
      }
    });

  workflow
    .command('show-run')
    .description('Afficher un run : etapes, statuts, cout, durees')
    .argument('<run_id>', 'identifiant du run')
    .action(async (runId: string) => {
      const { openWorkflowSession } = await import('../workflows/engine.js');
      const session = await openWorkflowSession({ azizHome: resolveAzizHome() });
      try {
        const run = session.store.getRun(runId);
        if (run === null) {
          console.error(`Run inconnu : ${runId}`);
          process.exitCode = 1;
          return;
        }
        console.log(`${run.id} — ${run.workflow} (version ${String(run.version)})`);
        console.log(`  statut       : ${run.status}${run.error === null ? '' : ` (${run.error})`}`);
        console.log(`  declencheur  : ${run.trigger_kind}`);
        console.log(`  cout         : ${run.cost_usd.toFixed(2)} $`);
        console.log(`  cree le      : ${run.created_at}`);
        console.log(
          `  duree        : ${describeDuration(run.created_at, run.finished_at ?? run.updated_at)}`,
        );
        console.log('  etapes       :');
        for (const step of session.store.listStepRuns(run.id)) {
          console.log(
            `    ${col(step.step_id, 20)}${col(step.status, 12)}` +
              `${col(`essai ${String(step.attempt)}`, 10)}` +
              `${col(`${step.cost_usd.toFixed(2)} $`, 10)}` +
              describeDuration(step.created_at, step.updated_at),
          );
          if (step.error !== null) {
            console.log(`      erreur : ${step.error}`);
          }
        }
      } finally {
        await session.close();
      }
    });

  workflow
    .command('cancel')
    .description('Annuler un run en cours')
    .argument('<run_id>', 'identifiant du run')
    .action(async (runId: string) => {
      const { openWorkflowSession } = await import('../workflows/engine.js');
      const session = await openWorkflowSession({ azizHome: resolveAzizHome() });
      try {
        const run = await session.engine.cancelRun(runId, `annule par ${humanActor().name}`);
        console.log(`Run annule : ${run.id}`);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      } finally {
        await session.close();
      }
    });

  workflow
    .command('retry')
    .description('Relancer une etape en echec (nouvelle tentative)')
    .argument('<run_id>', 'identifiant du run')
    .argument('<step_id>', "identifiant de l'etape")
    .option('--force', 'relancer meme si l\'etape ne declare pas "on_failure: retry"')
    .action(async (runId: string, stepId: string, options: { force?: boolean }) => {
      const { openWorkflowSession } = await import('../workflows/engine.js');
      const session = await openWorkflowSession({ azizHome: resolveAzizHome() });
      try {
        const run = session.store.getRun(runId);
        if (run === null) {
          console.error(`Run inconnu : ${runId}`);
          process.exitCode = 1;
          return;
        }
        const definition = session.engine
          .loaded()
          .find((entry) => entry.definition.name === run.workflow)?.definition;
        const step = definition?.steps.find((candidate) => candidate.id === stepId);
        if (step !== undefined && step.on_failure !== 'retry' && options.force !== true) {
          console.error(
            `L'etape "${stepId}" declare "on_failure: ${step.on_failure}". ` +
              'Ajoutez --force pour la relancer quand meme.',
          );
          process.exitCode = 1;
          return;
        }
        const { attempt } = session.store.retryStep(runId, stepId);
        console.log(
          `Etape "${stepId}" relancee (tentative ${String(attempt)}). ` +
            'Le superviseur "aziz watch" la reprend a son prochain tick.',
        );
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      } finally {
        await session.close();
      }
    });

  // -------------------------------------------------------------------------
  // Rédaction assistée (lot « Prompt → Workflow »). La génération est faite par
  // un VRAI agent de la flotte, sur son propre abonnement Claude Code et sur
  // son propre budget : cette commande n'appelle aucun modèle elle-même, et
  // n'écrit rien dans $AZIZ_HOME/workflows/ (c'est `import` qui installe).
  // -------------------------------------------------------------------------

  workflow
    .command('draft')
    .description('Faire rédiger une définition par un agent, à partir d’une phrase')
    .argument('<prompt>', 'ce que le workflow doit faire, en français')
    .option('--agent <name>', 'agent qui rédige (défaut : le premier agent vivant)')
    .option('--out <file>', 'écrire le YAML dans ce fichier au lieu de le seul afficher')
    .action(async (prompt: string, options: { agent?: string; out?: string }) => {
      const { buildAdminActions } = await import('../admin-actions.js');
      const actions = buildAdminActions(resolveAzizHome());
      if (actions.draftWorkflow === undefined) {
        console.error('Rédaction indisponible sur cette installation.');
        process.exitCode = 1;
        return;
      }
      const result = await actions.draftWorkflow({
        prompt,
        ...(options.agent === undefined ? {} : { agent: options.agent }),
      });
      if (!result.ok) {
        console.error(result.error ?? 'echec');
        process.exitCode = 1;
        return;
      }
      console.log(`Rédigé par : ${result.agent ?? 'inconnu'}`);
      if (result.costUsd !== undefined) {
        console.log(`Coût       : ${result.costUsd.toFixed(2)} $ (budget de l'agent)`);
      }
      console.log('');
      console.log(result.explanation ?? '');
      for (const question of result.questions ?? []) {
        console.log(`  ? ${question}`);
      }
      console.log('');
      console.log(result.yaml ?? '');
      if (options.out !== undefined) {
        await writeFile(resolve(options.out), `${(result.yaml ?? '').trimEnd()}\n`, {
          mode: 0o600,
        });
        console.log(`\nÉcrit dans ${resolve(options.out)}`);
      }
      if (result.validation?.ok !== true) {
        console.error('\nWorkflow invalide :');
        for (const issue of result.validation?.issues ?? []) {
          console.error(`  ${issue.path} : ${issue.message}`);
        }
        console.error(
          'Corrigez le document puis "aziz workflow validate", ou relancez avec une consigne plus précise.',
        );
        process.exitCode = 1;
        return;
      }
      console.log(
        '\nDéfinition valide. Installez-la avec "aziz workflow import <fichier>" après relecture.',
      );
    });

  workflow
    .command('enable')
    .description('Activer un workflow (les commentaires du fichier sont preserves)')
    .argument('<name>', 'nom du workflow')
    .action(async (name: string) => {
      const stored = await setEnabled(resolveAzizHome(), name, true);
      console.log(`Workflow actif : ${stored.definition.name}`);
    });

  workflow
    .command('disable')
    .description('Desactiver un workflow (les commentaires du fichier sont preserves)')
    .argument('<name>', 'nom du workflow')
    .action(async (name: string) => {
      const stored = await setEnabled(resolveAzizHome(), name, false);
      console.log(`Workflow inactif : ${stored.definition.name}`);
    });
}
