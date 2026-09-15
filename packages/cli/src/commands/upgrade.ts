/**
 * `aziz upgrade [--check] [--to vX.Y.Z] [--dry-run]` -- the CLI face of
 * `../upgrade/upgrade.ts`.
 *
 * `aziz version` already exists (`version-env.ts`); this command only ever
 * answers "is there a newer one, and how do I get there safely".
 */

import type { Command } from 'commander';

import { resolveAzizHome } from '../home.js';
import { checkForUpgrade, runUpgrade } from '../upgrade/upgrade.js';
import { runMigrations } from '../upgrade/migrations.js';

interface UpgradeOptions {
  check?: boolean;
  to?: string;
  dryRun?: boolean;
  out?: string;
  recipient?: string;
}

/** Register `aziz upgrade` and `aziz migrations`. */
export function registerUpgradeCommand(program: Command): void {
  program
    .command('upgrade')
    .description(
      'Mettre AZIZ a jour : sauvegarde prealable, checkout du tag, build, migrations, ' +
        'redemarrage ordonne, doctor -- avec rollback automatique si le build echoue',
    )
    .option('--check', 'comparer la version locale au dernier tag du depot, sans rien changer')
    .option('--to <tag>', 'tag cible (defaut : le plus recent)')
    .option('--dry-run', 'imprimer le plan sans rien executer')
    .option('--out <dir>', 'repertoire de la sauvegarde prealable')
    .option('--recipient <age1...>', 'chiffrer la sauvegarde prealable pour cette cle age')
    .action(async (options: UpgradeOptions) => {
      if (options.check === true) {
        const result = await checkForUpgrade();
        console.log(`version locale  : ${result.localVersion}`);
        console.log(`dernier tag     : ${result.latestTag ?? `inconnu (${result.reason ?? '?'})`}`);
        console.log(
          result.upgradeAvailable
            ? `Une mise a jour est disponible : "aziz upgrade --to ${result.latestTag ?? ''}".`
            : result.latestTag === null
              ? "Impossible de conclure : le distant n'a pas repondu."
              : 'A jour.',
        );
        return;
      }

      const azizHome = resolveAzizHome();
      const result = await runUpgrade({
        azizHome,
        to: options.to,
        dryRun: options.dryRun === true,
        backupOutDir: options.out,
        backupRecipient: options.recipient,
      });

      console.log(
        `${result.dryRun ? '(--dry-run) ' : ''}Mise a jour ${result.fromVersion} -> ${result.targetTag ?? '?'}`,
      );
      for (const step of result.plan) {
        console.log(`  ${step.step.padEnd(24)} ${step.detail}`);
      }
      if (result.migrations !== undefined) {
        for (const outcome of result.migrations.outcomes) {
          console.log(
            `  migration ${outcome.id} : ${outcome.status}${
              outcome.error === undefined ? '' : ` (${outcome.error})`
            }`,
          );
        }
      }
      if (result.dryRun) {
        console.log('(--dry-run) rien n’a ete execute.');
        return;
      }
      if (!result.ok) {
        console.log(`ECHEC : ${result.error ?? 'inconnu'}`);
        if (result.rolledBackTo !== undefined) {
          console.log(`Depot revenu sur ${result.rolledBackTo.slice(0, 12)}.`);
        }
        if (result.backup !== undefined) {
          console.log(`Sauvegarde conservee : ${result.backup.archivePath}`);
        }
        process.exitCode = 1;
        return;
      }
      console.log(
        'Mise a jour terminee. Lancez "aziz doctor" pour confirmer la sante de la flotte.',
      );
    });

  program
    .command('migrations')
    .description(
      "Lister l'etat du registre de migrations de $AZIZ_HOME (et, avec --apply, appliquer ce qui manque)",
    )
    .option('--apply', 'appliquer les migrations manquantes (sinon : lecture seule)')
    .action(async (options: { apply?: boolean }) => {
      const azizHome = resolveAzizHome();
      const result = await runMigrations(azizHome, { dryRun: options.apply !== true });
      for (const outcome of result.outcomes) {
        console.log(
          `${outcome.id.padEnd(28)} ${outcome.status.padEnd(9)} ${outcome.description}` +
            (outcome.error === undefined ? '' : ` -- ${outcome.error}`),
        );
      }
      if (options.apply !== true) {
        console.log('(lecture seule -- relancez avec --apply pour ecrire)');
      }
      if (!result.ok) process.exitCode = 1;
    });
}
