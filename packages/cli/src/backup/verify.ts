/**
 * `aziz backup verify <archive>` -- is this archive still exactly what was
 * written, and would it restore into something that works?
 *
 * Four independent questions, each of which can fail on its own and each of
 * which NAMES the file that failed. "The archive is corrupt" is not an
 * actionable sentence; "`agents/leo/state/audit.ndjson` : sha256 different de
 * celui du manifeste" is.
 *
 *  1. INTEGRITY -- every file the manifest lists is present, the right size,
 *     and hashes to the digest recorded at creation. Extra files that are not
 *     in the manifest are reported too: an archive somebody added to is not
 *     the archive that was made.
 *  2. JOURNALS -- every `.ndjson` is re-verified through `@aziz/web`'s
 *     `verifyJournalLines`, the SAME hash+HMAC chain check `aziz journal
 *     verify` and the dashboard run, with the key that travelled in the
 *     archive (a fleet `*-hmac.key`, or the agent's own age vault). This is
 *     what separates "the bytes survived" from "the history was not rewritten".
 *  3. DATABASES -- each snapshot is opened read-only and put through
 *     `PRAGMA integrity_check`.
 *  4. VERSION -- the archive's `azizVersion` against this build's, with a
 *     clear verdict rather than a refusal: a backup from an older AZIZ is
 *     normal and restorable (that is what `aziz upgrade`'s migrations are
 *     for); a backup from a NEWER one is the case worth shouting about.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseJournalLines, verifyJournalLines } from '@aziz/fleet';

import { CLI_VERSION } from '../version.js';
import { extractHomeTo, openArchive, type OpenedArchive } from './archive-io.js';
import { hmacKeyForJournal } from './journal-keys.js';
import { openSqliteReadOnly } from './sqlite-open.js';
import { BACKUP_MANIFEST_VERSION, type BackupManifest } from './manifest.js';
import { sha256Hex } from './tar.js';

/** One problem found. `file` is `$AZIZ_HOME`-relative whenever the problem has a file. */
export interface VerifyProblem {
  check: 'integrite' | 'journal' | 'sqlite' | 'version';
  file?: string;
  detail: string;
}

/** One check that could not be performed, printed rather than silently skipped. */
export interface VerifyCheck {
  check: VerifyProblem['check'];
  file?: string;
  detail: string;
}

export interface VerifyBackupResult {
  ok: boolean;
  manifest: BackupManifest;
  encrypted: boolean;
  bytesOnDisk: number;
  filesChecked: number;
  journalsChecked: number;
  databasesChecked: number;
  /** Checks that could not be performed, with the reason. Not failures -- but never silence either. */
  skipped: VerifyCheck[];
  problems: VerifyProblem[];
}

/** Compare two `x.y.z` strings. Non-numeric parts compare as 0 (a dev build never "wins"). */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** Check every manifest digest against the bytes actually in the archive. */
function verifyIntegrity(archive: OpenedArchive, problems: VerifyProblem[]): number {
  const seen = new Set<string>();
  for (const file of archive.manifest.files) {
    seen.add(file.path);
    const entry = archive.homeFiles.get(file.path);
    if (entry === undefined) {
      problems.push({
        check: 'integrite',
        file: file.path,
        detail: "liste dans le manifeste mais absent de l'archive",
      });
      continue;
    }
    if (entry.content.length !== file.size) {
      problems.push({
        check: 'integrite',
        file: file.path,
        detail: `taille ${String(entry.content.length)} octets, manifeste ${String(file.size)}`,
      });
      continue;
    }
    const digest = sha256Hex(entry.content);
    if (digest !== file.sha256) {
      problems.push({
        check: 'integrite',
        file: file.path,
        detail: `sha256 ${digest.slice(0, 16)} different de celui du manifeste (${file.sha256.slice(0, 16)})`,
      });
    }
  }
  for (const path of archive.homeFiles.keys()) {
    if (!seen.has(path)) {
      problems.push({
        check: 'integrite',
        file: path,
        detail: "present dans l'archive mais absent du manifeste (fichier ajoute apres coup)",
      });
    }
  }
  return archive.manifest.files.length;
}

/** Re-run the real chain verification on every journal that travelled. */
async function verifyJournals(
  archive: OpenedArchive,
  extractedHome: string,
  problems: VerifyProblem[],
  skipped: VerifyCheck[],
): Promise<number> {
  let checked = 0;
  for (const journal of archive.manifest.journals) {
    const entry = archive.homeFiles.get(journal.path);
    if (entry === undefined) continue; // already reported by verifyIntegrity

    const lookup = await hmacKeyForJournal(extractedHome, journal.path);
    if (lookup.kind !== 'key') {
      skipped.push({
        check: 'journal',
        file: journal.path,
        detail:
          lookup.kind === 'not-a-journal'
            ? 'pas un journal'
            : `verification impossible : ${lookup.reason}`,
      });
      continue;
    }

    checked += 1;
    const lines = parseJournalLines(entry.content.toString('utf8'));
    const status = verifyJournalLines(lines, lookup.key);
    if (status.status === 'broken') {
      problems.push({
        check: 'journal',
        file: journal.path,
        detail: `chaine rompue a seq ${String(status.brokenAtSeq)}`,
      });
      continue;
    }
    if (status.status === 'unverifiable') {
      problems.push({ check: 'journal', file: journal.path, detail: status.reason });
      continue;
    }
    const head = lines.at(-1);
    const actualSeq = head?.seq ?? 0;
    const actualHash = head?.hash ?? null;
    if (actualSeq !== journal.lastSeq || actualHash !== journal.lastHash) {
      problems.push({
        check: 'journal',
        file: journal.path,
        detail:
          `tete de chaine ${String(actualSeq)} != celle enregistree a la sauvegarde ` +
          `(${String(journal.lastSeq)}) : des lignes ont ete retirees ou ajoutees`,
      });
    }
  }
  return checked;
}

/** `PRAGMA integrity_check` on every snapshot. */
function verifyDatabases(
  archive: OpenedArchive,
  extractedHome: string,
  problems: VerifyProblem[],
): number {
  let checked = 0;
  for (const database of archive.manifest.sqlite) {
    if (!archive.homeFiles.has(database.path)) continue; // already reported
    checked += 1;
    const db = openSqliteReadOnly(join(extractedHome, database.path));
    try {
      const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check?: unknown }[];
      const raw = rows[0]?.['integrity_check'];
      const verdict = typeof raw === 'string' ? raw : 'inconnu';
      if (verdict !== 'ok') {
        problems.push({ check: 'sqlite', file: database.path, detail: verdict });
      }
    } catch (error) {
      problems.push({
        check: 'sqlite',
        file: database.path,
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      db.close();
    }
  }
  return checked;
}

export interface VerifyBackupOptions {
  archivePath: string;
  /** age identity file, required only for a `.tar.gz.age` archive. */
  identityPath?: string | undefined;
}

/**
 * Verify one archive end to end. Never throws for a FINDING (that is what
 * `problems` is for); it throws only when the archive cannot be opened at
 * all, which is a different kind of answer.
 */
export async function verifyBackup(options: VerifyBackupOptions): Promise<VerifyBackupResult> {
  const archive = await openArchive(options.archivePath, options.identityPath);
  const problems: VerifyProblem[] = [];
  const skipped: VerifyCheck[] = [];

  if (archive.manifest.manifestVersion > BACKUP_MANIFEST_VERSION) {
    problems.push({
      check: 'version',
      detail:
        `manifeste v${String(archive.manifest.manifestVersion)} produit par un AZIZ plus recent ` +
        `(cette version lit jusqu'a v${String(BACKUP_MANIFEST_VERSION)}) : mettez aziz a jour avant de restaurer.`,
    });
  }
  if (compareVersions(archive.manifest.azizVersion, CLI_VERSION) > 0) {
    problems.push({
      check: 'version',
      detail:
        `archive produite par aziz ${archive.manifest.azizVersion}, plus recent que ce binaire ` +
        `(${CLI_VERSION}) : restaurer en arriere peut perdre des donnees ecrites par la version recente.`,
    });
  }

  const filesChecked = verifyIntegrity(archive, problems);

  const scratch = await mkdtemp(join(tmpdir(), 'aziz-backup-verify-'));
  try {
    const extractedHome = join(scratch, 'home');
    await extractHomeTo(archive, extractedHome);
    const journalsChecked = await verifyJournals(archive, extractedHome, problems, skipped);
    const databasesChecked = verifyDatabases(archive, extractedHome, problems);

    return {
      ok: problems.length === 0,
      manifest: archive.manifest,
      encrypted: archive.encrypted,
      bytesOnDisk: archive.bytesOnDisk,
      filesChecked,
      journalsChecked,
      databasesChecked,
      skipped,
      problems,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * The sidecar manifest written beside an archive (`<archive>.manifest.json`),
 * or `null` when it is missing -- which is not an error: the authoritative
 * copy lives INSIDE the archive, and the sidecar only exists so an operator
 * (and the dashboard's backup list) can read an archive's date, size and
 * agent list without unpacking it.
 */
export async function readSidecarManifest(archivePath: string): Promise<BackupManifest | null> {
  try {
    return JSON.parse(await readFile(`${archivePath}.manifest.json`, 'utf8')) as BackupManifest;
  } catch {
    return null;
  }
}
