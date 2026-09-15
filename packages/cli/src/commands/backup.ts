/**
 * `aziz backup create|verify|restore|list` -- the operator-facing half of the
 * lot « Sauvegarde, restauration, mise a jour ».
 *
 * Every decision worth arguing about lives in `../backup/*.ts` (which is also
 * what the dashboard's `POST /api/admin/backup/create` calls, so the button
 * and the command can never drift). This file is presentation: parse the
 * flags, print a report a human can act on, set a non-zero exit code when
 * something is wrong.
 *
 * THE ONE THING TO READ TWICE: without `--encrypt`, the archive contains
 * every agent's `identity/age.key`, and therefore every secret in every
 * vault, in clear. That is not a bug -- an archive WITHOUT the age keys would
 * restore agents that can decrypt nothing -- it is a property, and both the
 * command's output and the RUNBOOK say so every single run.
 */

import { dirname, join, resolve } from 'node:path';

import type { Command } from 'commander';

import { openArchive } from '../backup/archive-io.js';
import { createBackup } from '../backup/create.js';
import { acquireBackupLock, releaseBackupLock } from '../backup/journal.js';
import { restoreBackup } from '../backup/restore.js';
import { applyRetention, listArchives } from '../backup/schedule.js';
import { readSidecarManifest, verifyBackup } from '../backup/verify.js';
import { resolveAzizHome } from '../home.js';

/**
 * Default output directory: `aziz-backups/` NEXT TO `$AZIZ_HOME`, never
 * inside it. A backup stored inside the thing it backs up survives exactly
 * none of the failures it exists for, and would be swept into the next
 * archive as unknown content.
 */
export function defaultBackupOutDir(azizHome: string): string {
  return join(dirname(resolve(azizHome)), 'aziz-backups');
}

/** Human-readable size. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} o`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} Kio`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} Mio`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} Gio`;
}

interface CreateOptions {
  out?: string;
  withLogs?: boolean;
  encrypt?: boolean;
  recipient?: string;
  keep?: string;
}

interface VerifyOptions {
  identity?: string;
}

interface RestoreOptions {
  into?: string;
  agents?: string;
  identity?: string;
  dryRun?: boolean;
  force?: boolean;
}

/** Register the `aziz backup` command group. */
export function registerBackupCommand(program: Command): void {
  const backup = program
    .command('backup')
    .description('Sauvegarder, verifier et restaurer $AZIZ_HOME');

  backup
    .command('create')
    .description(
      'Creer une archive verifiable de $AZIZ_HOME (bases sqlite copiees de facon coherente, ' +
        "rien n'est arrete)",
    )
    .option('--out <dir>', "repertoire de sortie (defaut : aziz-backups/ a cote d'AZIZ_HOME)")
    .option('--with-logs', 'inclure aussi les journaux texte (host.log, watch.log)')
    .option('--encrypt', 'chiffrer l archive avec age (exige --recipient)')
    .option('--recipient <age1...>', 'cle publique age destinataire du chiffrement')
    .option('--keep <n>', 'apres la creation, ne garder que les N archives les plus recentes')
    .action(async (options: CreateOptions) => {
      const azizHome = resolveAzizHome();
      const outDir = options.out ?? defaultBackupOutDir(azizHome);

      if (options.encrypt === true && (options.recipient ?? '') === '') {
        throw new Error('--encrypt exige --recipient <age1...> (la cle publique du destinataire)');
      }
      const recipient = options.encrypt === true ? options.recipient : undefined;

      await acquireBackupLock(azizHome);
      try {
        const result = await createBackup({
          azizHome,
          outDir,
          withLogs: options.withLogs === true,
          recipient,
        });

        console.log(`Archive : ${result.archivePath}`);
        console.log(`  taille        : ${formatBytes(result.archiveBytes)}`);
        console.log(
          `  contenu       : ${String(result.manifest.files.length)} fichier(s), ` +
            `${String(result.manifest.agents.length)} agent(s), ` +
            `${String(result.manifest.journals.length)} journal(aux), ` +
            `${String(result.manifest.sqlite.length)} base(s) sqlite`,
        );
        console.log(`  manifeste     : ${result.manifestPath}`);
        console.log(
          result.encrypted
            ? `  chiffrement   : age, destinataire ${recipient ?? '?'}`
            : '  chiffrement   : AUCUN -- cette archive contient les cles age des coffres ' +
                '(identity/age.key) et donc TOUS les secrets de la flotte en clair. ' +
                'Stockez-la comme un secret, ou relancez avec --encrypt --recipient age1...',
        );

        if (options.keep !== undefined) {
          const keep = Number.parseInt(options.keep, 10);
          if (!Number.isInteger(keep) || keep < 1) {
            throw new Error('--keep attend un entier >= 1');
          }
          const removed = await applyRetention(outDir, keep);
          console.log(
            removed.length === 0
              ? `  retention     : ${String(keep)} archives gardees, rien a supprimer`
              : `  retention     : ${String(removed.length)} archive(s) supprimee(s)`,
          );
        }
      } finally {
        await releaseBackupLock(azizHome);
      }
    });

  backup
    .command('verify')
    .description(
      'Verifier une archive : sha256 de chaque fichier, chaine HMAC de chaque journal, ' +
        'integrite sqlite, compatibilite de version (code 1 si un point echoue)',
    )
    .argument('<archive>', "chemin de l'archive")
    .option('--identity <file>', 'cle privee age (obligatoire pour une archive .age)')
    .action(async (archive: string, options: VerifyOptions) => {
      const result = await verifyBackup({ archivePath: archive, identityPath: options.identity });

      console.log(`Archive : ${archive}`);
      console.log(
        `  creee le      : ${result.manifest.createdAt} par aziz ${result.manifest.azizVersion} ` +
          `sur ${result.manifest.hostname}`,
      );
      console.log(`  taille        : ${formatBytes(result.bytesOnDisk)}`);
      console.log(`  chiffrement   : ${result.encrypted ? 'age' : 'aucun'}`);
      console.log(
        `  verifie       : ${String(result.filesChecked)} fichier(s), ` +
          `${String(result.journalsChecked)} journal(aux), ` +
          `${String(result.databasesChecked)} base(s)`,
      );
      for (const skipped of result.skipped) {
        console.log(`  non verifie   : ${skipped.file ?? '-'} -- ${skipped.detail}`);
      }

      if (result.ok) {
        console.log('VERIFICATION OK');
        return;
      }
      for (const problem of result.problems) {
        console.log(`  ECHEC [${problem.check}] ${problem.file ?? ''} : ${problem.detail}`);
      }
      console.log(`VERIFICATION EN ECHEC (${String(result.problems.length)} probleme(s))`);
      process.exitCode = 1;
    });

  backup
    .command('restore')
    .description(
      'Restaurer une archive dans un AZIZ_HOME (refuse si des hotes tournent ; ' +
        'echange atomique par unite ; verifie les journaux avant de toucher quoi que ce soit)',
    )
    .argument('<archive>', "chemin de l'archive")
    .option('--into <dir>', 'AZIZ_HOME cible (defaut : $AZIZ_HOME courant)')
    .option('--agents <a,b>', 'ne restaurer que ces agents')
    .option('--identity <file>', 'cle privee age (obligatoire pour une archive .age)')
    .option('--dry-run', 'lister ce qui serait ecrit ou ecrase, sans rien ecrire')
    .option('--force', 'passer outre les pid vivants de la cible (apres arret explicite)')
    .action(async (archive: string, options: RestoreOptions) => {
      const into = options.into ?? resolveAzizHome();
      const agents =
        options.agents === undefined
          ? undefined
          : options.agents
              .split(',')
              .map((name) => name.trim())
              .filter((name) => name !== '');

      const dryRun = options.dryRun === true;
      // A dry run writes nothing, so it does not claim the lock either -- an
      // operator must be able to inspect a plan while a scheduled backup runs.
      if (!dryRun) await acquireBackupLock(into);
      try {
        const result = await restoreBackup({
          archivePath: archive,
          into,
          agents,
          identityPath: options.identity,
          dryRun,
          force: options.force === true,
        });

        console.log(
          `${dryRun ? '(--dry-run) ' : ''}Restauration de ${archive} ` +
            `(aziz ${result.archiveVersion}) vers ${into}`,
        );
        for (const unit of result.units) {
          console.log(
            `  ${unit.overwrites ? 'REMPLACE' : 'cree    '} ${unit.unit} ` +
              `(${String(unit.files)} fichier(s), ${formatBytes(unit.bytes)})`,
          );
        }
        if (dryRun) {
          console.log("(--dry-run) rien n'a ete ecrit.");
          return;
        }
        console.log(`  fichiers restaures     : ${String(result.filesRestored)}`);
        console.log(`  journaux verifies      : ${String(result.journalsVerified)}`);
        console.log(`  bases verifiees        : ${String(result.databasesChecked)}`);
        for (const item of result.journalsUnverifiable) {
          console.log(`  journal non verifiable : ${item.path} -- ${item.reason}`);
        }
        console.log(
          'Les artefacts de vivacite (host.pid, host.sock, host.token, deploy.lock) ne sont ' +
            'pas restaures : le prochain "aziz deploy" les regenere.',
        );
      } finally {
        if (!dryRun) await releaseBackupLock(into);
      }
    });

  backup
    .command('list')
    .description("Lister les archives d'un repertoire de sauvegarde")
    .option('--out <dir>', "repertoire des archives (defaut : aziz-backups/ a cote d'AZIZ_HOME)")
    .action(async (options: { out?: string }) => {
      const outDir = options.out ?? defaultBackupOutDir(resolveAzizHome());
      const archives = await listArchives(outDir);
      if (archives.length === 0) {
        console.log(`Aucune archive dans ${outDir}.`);
        return;
      }
      for (const archive of archives) {
        // The sidecar is only a convenience; an archive without one is still
        // fully described by the manifest INSIDE it, read here on demand.
        const described =
          (await readSidecarManifest(archive.path)) ??
          (await openArchive(archive.path).then(
            (opened) => opened.manifest,
            () => null,
          ));
        console.log(
          `${archive.path}\n  ${described?.createdAt ?? '(date inconnue)'} · aziz ` +
            `${described?.azizVersion ?? '?'} · ${String(described?.agents.length ?? 0)} agent(s) · ` +
            `${String(described?.files.length ?? 0)} fichier(s) · ${formatBytes(archive.bytes)}`,
        );
      }
    });
}
