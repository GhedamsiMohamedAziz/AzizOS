/**
 * `aziz backup create` -- turn a live `$AZIZ_HOME` into one verifiable
 * archive, without stopping anything.
 *
 * The three things that make it more than `tar -czf`:
 *
 *  1. SQLITE IS SNAPSHOTTED, NOT COPIED. Every `.sqlite` in the inventory is
 *     read through a read-only connection and written out with `VACUUM INTO`,
 *     which folds the WAL into a single self-consistent file. A byte copy of
 *     a live main file (with its `-wal` alongside, or worse without) is the
 *     classic way to produce a backup that restores into a corrupt database.
 *  2. IT REFUSES TO RUN DURING A DEPLOYMENT. A held `deploy.lock` means an
 *     agent is mid-spawn: its pidfile, `deploy.json` and journal are between
 *     two consistent states. Waiting is free; capturing that instant is not.
 *  3. IT WRITES DOWN WHAT IT SAW. Per-file digests, every journal's chain
 *     head, every database's schema fingerprint (`manifest.ts`) -- so `verify`
 *     can prove the archive was not edited, and `restore` can prove the
 *     journals it puts back are the ones that were taken.
 *
 * NOTHING IS STOPPED and nothing in `$AZIZ_HOME` is written except the
 * backup's own trail entry: this command must be safe to run on a fleet in
 * full flight, which is the only kind of fleet anybody actually backs up.
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptAgeBlob, looksLikeAgeRecipient } from '@aziz/core';

import { agentPaths, listAgentNames, pathExists } from '../home.js';
import { CLI_VERSION } from '../version.js';
import { inventoryHome } from './inventory.js';
import { appendBackupEvent } from './journal.js';
import {
  BACKUP_MANIFEST_VERSION,
  HOME_PREFIX,
  MANIFEST_ENTRY,
  type BackupManifest,
  type ManifestFile,
  type ManifestJournal,
  type ManifestSqlite,
} from './manifest.js';
import { openSqliteReadOnly } from './sqlite-open.js';
import { buildTarGz, sha256Hex, type TarEntry } from './tar.js';

/** Extension of an unencrypted archive. */
export const ARCHIVE_EXTENSION = '.tar.gz';
/** Extension added by `--encrypt`. */
export const ENCRYPTED_ARCHIVE_EXTENSION = '.tar.gz.age';

/** Thrown when a deployment is in flight and the backup refuses to capture a half state. */
export class DeployInProgressDuringBackupError extends Error {
  constructor(agents: readonly string[]) {
    super(
      `deploiement en cours (${agents.join(', ')}) : relancez la sauvegarde apres. ` +
        `Capturer un agent entre deux etats coherents produirait une archive qui restaure mal.`,
    );
    this.name = 'DeployInProgressDuringBackupError';
  }
}

export interface CreateBackupOptions {
  azizHome: string;
  /** Directory the archive is written to. Created (0700) when absent. */
  outDir: string;
  withLogs?: boolean;
  /** age public recipient (`age1...`). Its presence is what turns on `--encrypt`. */
  recipient?: string | undefined;
  /** Injected in tests so a run is reproducible; defaults to now. */
  now?: Date;
}

export interface CreateBackupResult {
  /** Absolute path of the archive written. */
  archivePath: string;
  /** Absolute path of the sidecar manifest (`<archive>.manifest.json`). */
  manifestPath: string;
  manifest: BackupManifest;
  /** Size of the archive on disk, after gzip (and after age, when encrypted). */
  archiveBytes: number;
  encrypted: boolean;
}

/** ISO timestamp with filesystem-safe separators -- same convention as `aziz journal rotate`. */
function safeIsoSlug(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** A hostname reduced to what is safe in a filename. */
function safeHost(): string {
  const raw = hostname().split('.')[0] ?? 'host';
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '-');
  return cleaned === '' ? 'host' : cleaned;
}

/** `aziz-backup-<iso>-<host>` -- the archive's basename, extension excluded. */
export function backupBasename(now: Date): string {
  return `aziz-backup-${safeIsoSlug(now)}-${safeHost()}`;
}

/** Every agent currently holding a `deploy.lock`. */
async function agentsMidDeploy(azizHome: string): Promise<string[]> {
  const busy: string[] = [];
  for (const name of await listAgentNames(azizHome)) {
    if (await pathExists(agentPaths(azizHome, name).deployLock)) busy.push(name);
  }
  return busy;
}

/**
 * `VACUUM INTO` a consistent copy of `source` at `destination`, and describe
 * its schema.
 *
 * The connection is READ-ONLY: `VACUUM INTO` only reads the source, and a
 * read-write connection on a live database would create a `-wal` beside a
 * file this command has no business touching. `applySqlitePragmas` supplies
 * the 5s busy timeout every opener in this codebase shares, which is what
 * turns "another process is mid-write" into a bounded wait instead of a
 * failed backup.
 */
function snapshotSqlite(source: string, destination: string): ManifestSqlite {
  const db = openSqliteReadOnly(source);
  try {
    db.exec(`VACUUM INTO '${destination.replace(/'/g, "''")}'`);
    const userVersion = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.[
        'user_version'
      ] ?? 0,
    );
    const rows = db
      .prepare('SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name')
      .all() as { name: string; sql: string }[];
    return {
      path: source,
      userVersion,
      objects: rows.map((row) => row.name),
      schemaSha256: createHash('sha256')
        .update(rows.map((row) => row.sql).join('\n'))
        .digest('hex'),
    };
  } finally {
    db.close();
  }
}

/** The chain head actually present at the end of `raw` (an NDJSON journal). */
function journalHead(raw: string): { lastSeq: number; lastHash: string | null } {
  let lastSeq = 0;
  let lastHash: string | null = null;
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line) as { seq?: unknown; hash?: unknown };
      if (typeof parsed.seq === 'number' && typeof parsed.hash === 'string') {
        lastSeq = parsed.seq;
        lastHash = parsed.hash;
      }
    } catch {
      // A torn in-progress append: not part of the chain, and not this
      // command's job to repair. The head below reflects the last COMPLETE
      // line, which is exactly what a restore must reproduce.
    }
  }
  return { lastSeq, lastHash };
}

/** The `<journal>.head` file's contents, when one exists in the home. */
async function persistedHead(
  azizHome: string,
  relPath: string,
): Promise<{ seq: number; hash: string } | null> {
  try {
    const parsed = JSON.parse(await readFile(join(azizHome, `${relPath}.head`), 'utf8')) as {
      seq?: unknown;
      hash?: unknown;
    };
    return typeof parsed.seq === 'number' && typeof parsed.hash === 'string'
      ? { seq: parsed.seq, hash: parsed.hash }
      : null;
  } catch {
    return null;
  }
}

/**
 * Build (and write) one backup archive.
 *
 * @throws {DeployInProgressDuringBackupError} when an agent is mid-deploy.
 * @throws {Error} when `--recipient` is not a plausible age recipient.
 */
export async function createBackup(options: CreateBackupOptions): Promise<CreateBackupResult> {
  const { azizHome, outDir } = options;
  const now = options.now ?? new Date();
  const withLogs = options.withLogs === true;
  const recipient = options.recipient?.trim();

  if (recipient !== undefined && recipient !== '' && !looksLikeAgeRecipient(recipient)) {
    throw new Error(
      `--recipient "${recipient}" ne ressemble pas a une cle publique age (age1...) ; ` +
        `refus avant de construire une archive qui ne pourrait pas etre chiffree.`,
    );
  }

  const busy = await agentsMidDeploy(azizHome);
  if (busy.length > 0) throw new DeployInProgressDuringBackupError(busy);

  const inventory = await inventoryHome(azizHome, { withLogs });

  const scratch = await mkdtemp(join(tmpdir(), 'aziz-backup-'));
  try {
    const entries: TarEntry[] = [];
    const files: ManifestFile[] = [];
    const journals: ManifestJournal[] = [];
    const sqlite: ManifestSqlite[] = [];
    const mtimeSeconds = Math.floor(now.getTime() / 1000);

    for (const file of inventory.included) {
      const absolute = join(azizHome, file.path);
      let content: Buffer;
      let mode: number;

      if (file.category === 'sqlite') {
        const snapshotPath = join(scratch, `${sha256Hex(Buffer.from(file.path)).slice(0, 16)}.db`);
        const schema = snapshotSqlite(absolute, snapshotPath);
        sqlite.push({ ...schema, path: file.path });
        content = await readFile(snapshotPath);
        // A database holds every secret the vault does not: always 0600.
        mode = 0o600;
      } else {
        content = await readFile(absolute);
        mode = (await stat(absolute)).mode & 0o777;
      }

      if (file.category === 'journal' && file.path.endsWith('.ndjson')) {
        const head = journalHead(content.toString('utf8'));
        journals.push({
          path: file.path,
          lastSeq: head.lastSeq,
          lastHash: head.lastHash,
          persistedHead: await persistedHead(azizHome, file.path),
        });
      }

      entries.push({ path: `${HOME_PREFIX}/${file.path}`, mode, mtimeSeconds, content });
      files.push({
        path: file.path,
        category: file.category,
        size: content.length,
        sha256: sha256Hex(content),
        mode,
      });
    }

    const manifest: BackupManifest = {
      manifestVersion: BACKUP_MANIFEST_VERSION,
      azizVersion: CLI_VERSION,
      createdAt: now.toISOString(),
      hostname: hostname(),
      sourceHome: azizHome,
      withLogs,
      agents: await listAgentNames(azizHome),
      files,
      journals,
      sqlite,
      excluded: inventory.excluded,
    };

    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    // The manifest goes FIRST in the archive so `tar -xOzf archive manifest.json`
    // reads it without streaming past gigabytes of agent state.
    entries.unshift({
      path: MANIFEST_ENTRY,
      mode: 0o600,
      mtimeSeconds,
      content: Buffer.from(manifestJson, 'utf8'),
    });

    const tarGz = buildTarGz(entries);
    const encrypt = recipient !== undefined && recipient !== '';
    const payload = encrypt ? await encryptAgeBlob(tarGz, recipient) : tarGz;

    await mkdir(outDir, { recursive: true, mode: 0o700 });
    const base = backupBasename(now);
    const archivePath = join(
      outDir,
      `${base}${encrypt ? ENCRYPTED_ARCHIVE_EXTENSION : ARCHIVE_EXTENSION}`,
    );
    const manifestPath = `${archivePath}.manifest.json`;

    // 0600: unencrypted, this archive contains every agent's age identity.
    await writeFile(archivePath, payload, { mode: 0o600 });
    await writeFile(manifestPath, manifestJson, { mode: 0o600 });

    await appendBackupEvent(
      azizHome,
      'backup.created',
      {
        archive: archivePath,
        bytes: payload.length,
        files: files.length,
        agents: manifest.agents,
        encrypted: encrypt,
        withLogs,
        azizVersion: CLI_VERSION,
      },
      now,
    );

    return {
      archivePath,
      manifestPath,
      manifest,
      archiveBytes: payload.length,
      encrypted: encrypt,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
