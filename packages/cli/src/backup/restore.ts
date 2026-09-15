/**
 * `aziz backup restore` -- put an archive back, all of it or one agent at a
 * time, without ever leaving a half-restored home behind.
 *
 * ─── THE THREE RULES ───────────────────────────────────────────────────────
 *
 *  1. NOTHING IS RESTORED OVER A LIVE FLEET. A running host owns its journal
 *     and its databases; swapping those files under it is how you corrupt an
 *     HMAC chain (incident 2026-09-07 again, from the other direction). Live
 *     pidfiles in the TARGET home are a refusal, and `--force` only exists
 *     for the operator who has already stopped everything and knows the
 *     pidfiles are stale.
 *  2. VERIFY BEFORE SWAP. Everything is materialised in a staging directory
 *     inside the target home, and every restored journal is chain-verified
 *     AND checked against the head the manifest recorded, and every restored
 *     database is put through `PRAGMA integrity_check` -- all of that BEFORE
 *     a single existing file is touched. A tampered archive is refused while
 *     the operator's current home is still intact.
 *  3. SWAP IS A RENAME. Each restore unit (a whole agent directory, a
 *     fleet-wide directory, or a single top-level file) is moved into place
 *     with `rename`, which is atomic within a filesystem. What was there is
 *     moved aside first, and only deleted once every unit has landed. A crash
 *     mid-restore therefore leaves either the old unit or the new one, never
 *     a mixture -- and a FAILURE mid-swap rolls every already-moved unit back.
 *
 * ─── WHAT A UNIT SWAP MEANS ────────────────────────────────────────────────
 *
 * Restoring `agents/leo` REPLACES that directory: a file present in the
 * target but absent from the archive is gone afterwards. That is the point --
 * "restore" means "as it was", not "merge". It is also why the volatile
 * artefacts the inventory excludes (`host.pid`, `host.sock`, `host.token`,
 * `deploy.lock`) are gone after a restore without any special code: they were
 * never in the archive, so the new unit simply does not contain them, and the
 * next `aziz deploy` mints fresh ones.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { lockLiveness } from '@aziz/core';
import { parseJournalLines, verifyJournalLines } from '@aziz/fleet';

import { watchPidPath } from '../commands/watch.js';
import { agentPaths, listAgentNames, pathExists } from '../home.js';
import { CLI_VERSION } from '../version.js';
import { extractHomeTo, openArchive, type OpenedArchive } from './archive-io.js';
import { appendBackupEvent } from './journal.js';
import { hmacKeyForJournal } from './journal-keys.js';
import { openSqliteReadOnly } from './sqlite-open.js';
import type { TarEntry } from './tar.js';

/** Thrown when the target home still has live processes and `--force` was not given. */
export class TargetHomeBusyError extends Error {
  constructor(details: readonly string[]) {
    super(
      `la cible est vivante (${details.join(' ; ')}). Arretez tout ("aziz stop <agent>", ` +
        `"aziz watch --stop", puis le dashboard) avant de restaurer, ou passez --force si vous ` +
        `avez deja verifie que ces pid sont morts.`,
    );
    this.name = 'TargetHomeBusyError';
  }
}

/** Thrown when the archive's own contents contradict its manifest, at restore time. */
export class RestoreIntegrityError extends Error {
  constructor(problems: readonly string[]) {
    super(
      `restauration refusee -- l'archive n'est pas intacte :\n  - ${problems.join('\n  - ')}\n` +
        `Aucun fichier de la cible n'a ete touche.`,
    );
    this.name = 'RestoreIntegrityError';
  }
}

export interface RestoreBackupOptions {
  archivePath: string;
  /** Target `$AZIZ_HOME`. Created (0700) when it does not exist. */
  into: string;
  /** Restrict to these agents; everything else in the archive is left alone. */
  agents?: readonly string[] | undefined;
  identityPath?: string | undefined;
  dryRun?: boolean;
  force?: boolean;
  now?: Date;
}

/** One unit the restore would (or did) replace. */
export interface RestoreUnit {
  /** `$AZIZ_HOME`-relative path of the unit: `agents/leo`, `workflows`, `config.json`... */
  unit: string;
  files: number;
  bytes: number;
  /** `true` when the target already had this unit and it is being replaced. */
  overwrites: boolean;
}

export interface RestoreBackupResult {
  dryRun: boolean;
  into: string;
  units: RestoreUnit[];
  filesRestored: number;
  journalsVerified: number;
  databasesChecked: number;
  /** Journals whose key was not in the archive; named, never silently passed. */
  journalsUnverifiable: { path: string; reason: string }[];
  archiveVersion: string;
}

/**
 * The unit a `$AZIZ_HOME`-relative path belongs to.
 *
 * Per-AGENT rather than per-`agents/`: `--agents leo` must be able to put one
 * employee back without touching the rest of the company.
 */
export function restoreUnitFor(relPath: string): string {
  if (relPath.startsWith('agents/')) {
    const rest = relPath.slice('agents/'.length);
    const slash = rest.indexOf('/');
    if (slash !== -1) return `agents/${rest.slice(0, slash)}`;
  }
  const slash = relPath.indexOf('/');
  return slash === -1 ? relPath : relPath.slice(0, slash);
}

/** Everything alive in `into` that a restore must not write underneath. */
async function livenessBlockers(into: string): Promise<string[]> {
  const blockers: string[] = [];
  for (const name of await listAgentNames(into)) {
    const { alive, pid } = await lockLiveness(agentPaths(into, name).hostPid);
    if (alive) blockers.push(`hote "${name}" vivant (pid ${String(pid)})`);
  }
  const watch = await lockLiveness(watchPidPath(into));
  if (watch.alive) blockers.push(`aziz watch vivant (pid ${String(watch.pid)})`);
  if (await pathExists(join(into, 'dashboard.lock'))) {
    blockers.push('dashboard.lock present (tableau de bord demarre)');
  }
  return blockers;
}

/** What `verifyStaged` proved. */
interface StagedVerdict {
  journals: number;
  databases: number;
  unverifiable: { path: string; reason: string }[];
}

/** Verify the staged tree, in place, before anything is swapped. */
async function verifyStaged(
  archive: OpenedArchive,
  stagedHome: string,
  selected: readonly string[],
): Promise<StagedVerdict> {
  const problems: string[] = [];
  const unverifiable: { path: string; reason: string }[] = [];
  let journals = 0;
  let databases = 0;

  const selectedSet = new Set(selected);

  for (const journal of archive.manifest.journals) {
    if (!selectedSet.has(journal.path)) continue;
    const lookup = await hmacKeyForJournal(stagedHome, journal.path);
    if (lookup.kind !== 'key') {
      unverifiable.push({
        path: journal.path,
        reason: lookup.kind === 'not-a-journal' ? 'pas un journal' : lookup.reason,
      });
      continue;
    }
    journals += 1;
    const raw = await readFile(join(stagedHome, journal.path), 'utf8');
    const lines = parseJournalLines(raw);
    const status = verifyJournalLines(lines, lookup.key);
    if (status.status === 'broken') {
      problems.push(`${journal.path} : chaine rompue a seq ${String(status.brokenAtSeq)}`);
      continue;
    }
    if (status.status === 'unverifiable') {
      problems.push(`${journal.path} : ${status.reason}`);
      continue;
    }

    // The persisted head is the tamper evidence the lot asks for: an archive
    // whose journal was edited and re-hashed still fails here, because the
    // head recorded at CREATION time no longer matches the chain.
    const head = lines.at(-1);
    const seq = head?.seq ?? 0;
    const hash = head?.hash ?? null;
    if (seq !== journal.lastSeq || hash !== journal.lastHash) {
      problems.push(
        `${journal.path} : tete de chaine restauree seq ${String(seq)} ` +
          `!= seq ${String(journal.lastSeq)} enregistree dans le manifeste`,
      );
      continue;
    }
    if (
      journal.persistedHead !== null &&
      (journal.persistedHead.seq !== seq || journal.persistedHead.hash !== hash)
    ) {
      problems.push(
        `${journal.path} : le fichier .head restaure (seq ${String(journal.persistedHead.seq)}) ` +
          `ne correspond pas a la derniere ligne (seq ${String(seq)})`,
      );
    }
  }

  for (const database of archive.manifest.sqlite) {
    if (!selectedSet.has(database.path)) continue;
    databases += 1;
    const db = openSqliteReadOnly(join(stagedHome, database.path));
    try {
      const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check?: unknown }[];
      const raw = rows[0]?.['integrity_check'];
      const verdict = typeof raw === 'string' ? raw : 'inconnu';
      if (verdict !== 'ok') problems.push(`${database.path} : integrity_check = ${verdict}`);
    } catch (error) {
      problems.push(`${database.path} : ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      db.close();
    }
  }

  if (problems.length > 0) throw new RestoreIntegrityError(problems);
  return { journals, databases, unverifiable };
}

/** Restore an archive into `into`. */
export async function restoreBackup(options: RestoreBackupOptions): Promise<RestoreBackupResult> {
  const { archivePath, into } = options;
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;

  const archive = await openArchive(archivePath, options.identityPath);

  // --- which files does this restore concern? ------------------------------
  const agentFilter = options.agents?.filter((name) => name.trim() !== '');
  const selected: string[] = [];
  for (const path of archive.homeFiles.keys()) {
    if (agentFilter !== undefined && agentFilter.length > 0) {
      const unit = restoreUnitFor(path);
      if (!agentFilter.some((name) => unit === `agents/${name}`)) continue;
    }
    selected.push(path);
  }
  selected.sort();
  if (selected.length === 0) {
    throw new Error(
      agentFilter !== undefined && agentFilter.length > 0
        ? `aucun des agents demandes (${agentFilter.join(', ')}) n'est dans l'archive ` +
            `(elle contient : ${archive.manifest.agents.join(', ') || 'aucun'})`
        : "l'archive ne contient aucun fichier de $AZIZ_HOME",
    );
  }

  // --- the units, and whether each would overwrite something ---------------
  const unitMap = new Map<string, RestoreUnit>();
  for (const path of selected) {
    const unitName = restoreUnitFor(path);
    const entry = archive.homeFiles.get(path);
    const existing = unitMap.get(unitName) ?? {
      unit: unitName,
      files: 0,
      bytes: 0,
      overwrites: await pathExists(join(into, unitName)),
    };
    existing.files += 1;
    existing.bytes += entry?.content.length ?? 0;
    unitMap.set(unitName, existing);
  }
  const units = [...unitMap.values()].sort((a, b) => a.unit.localeCompare(b.unit));

  if (dryRun) {
    return {
      dryRun: true,
      into,
      units,
      filesRestored: 0,
      journalsVerified: 0,
      databasesChecked: 0,
      journalsUnverifiable: [],
      archiveVersion: archive.manifest.azizVersion,
    };
  }

  if (options.force !== true) {
    const blockers = await livenessBlockers(into);
    if (blockers.length > 0) throw new TargetHomeBusyError(blockers);
  }

  await mkdir(into, { recursive: true, mode: 0o700 });
  const token = randomBytes(6).toString('hex');
  const staging = join(into, `.aziz-restore-${token}`);
  const aside = join(into, `.aziz-restore-aside-${token}`);

  // Stage the SELECTED subset only, so `--agents leo` never materialises the
  // whole fleet just to throw it away.
  const stagedFiles = new Map<string, TarEntry>();
  for (const path of selected) {
    const entry = archive.homeFiles.get(path);
    if (entry !== undefined) stagedFiles.set(path, entry);
  }
  const subset: OpenedArchive = { ...archive, homeFiles: stagedFiles };

  let swapCompleted = false;
  const movedAside: string[] = [];
  try {
    const filesRestored = await extractHomeTo(subset, staging);
    const verdict = await verifyStaged(archive, staging, selected);

    // --- swap, unit by unit ------------------------------------------------
    await mkdir(aside, { recursive: true, mode: 0o700 });
    try {
      for (const unit of units) {
        const target = join(into, unit.unit);
        const staged = join(staging, unit.unit);
        if (unit.overwrites) {
          const asideTarget = join(aside, unit.unit);
          await mkdir(join(asideTarget, '..'), { recursive: true, mode: 0o700 });
          await rename(target, asideTarget);
          movedAside.push(unit.unit);
        } else {
          await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
        }
        await rename(staged, target);
      }
    } catch (error) {
      // Rule 3, the other half: a failure mid-swap puts every unit already
      // moved back where it was, so the operator's home is exactly as it was
      // before the command ran rather than half old and half new.
      for (const unit of [...movedAside].reverse()) {
        await rm(join(into, unit), { recursive: true, force: true }).catch(() => undefined);
        await rename(join(aside, unit), join(into, unit)).catch(() => undefined);
      }
      throw error;
    }
    swapCompleted = true;

    await appendBackupEvent(
      into,
      'backup.restored',
      {
        archive: archivePath,
        archiveCreatedAt: archive.manifest.createdAt,
        archiveVersion: archive.manifest.azizVersion,
        azizVersion: CLI_VERSION,
        units: units.map((unit) => unit.unit),
        files: filesRestored,
        agents: agentFilter ?? archive.manifest.agents,
        replaced: movedAside,
      },
      now,
    );

    return {
      dryRun: false,
      into,
      units,
      filesRestored,
      journalsVerified: verdict.journals,
      databasesChecked: verdict.databases,
      journalsUnverifiable: verdict.unverifiable,
      archiveVersion: archive.manifest.azizVersion,
    };
  } finally {
    // The staging tree is dropped whether the restore landed or was refused.
    // The aside copy of the OLD units is only deleted once every unit has
    // landed: until then it is the rollback material, and deleting it early
    // is how a "safe" restore loses the data it was protecting.
    await rm(staging, { recursive: true, force: true });
    if (swapCompleted) await rm(aside, { recursive: true, force: true });
  }
}
