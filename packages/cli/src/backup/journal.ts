/**
 * `$AZIZ_HOME/backup-audit.ndjson` -- the hash-chained trail of every
 * `backup.*` and `upgrade.*` event.
 *
 * WHY NOT `admin-audit.ndjson`, which the lot asked for. Because it has ONE
 * legitimate writer and it is not this one. The live `aziz dashboard` process
 * caches a single `FileEventJournal` over that file for its whole lifetime
 * (`ensureAdminJournal`), keeping the chain head in memory; a second process
 * appending behind its back leaves that head stale, and the dashboard's very
 * next audit line is written with the wrong `prevHash` -- silently breaking
 * the trail that exists to be unbreakable. That is the exact shape of
 * incident 2026-09-07 (two hosts, one journal), and `aziz journal rotate`
 * exists because it is not repairable in place. So backups get their own
 * journal, and the dashboard route ALSO records `admin.backup.create` in its
 * own trail through its own writer -- both trails stay single-writer and both
 * stay true (ADR-0011).
 *
 * WHY A LOCKDIR. Unlike the dashboard, nothing here is resident: `aziz backup
 * create` is a one-shot, and `aziz watch`'s scheduled backup is another
 * process entirely. A fresh `FileEventJournal` per append re-reads the tail
 * from disk and is therefore always correct on its own -- but two of them
 * running at the same instant would still race. `backup.lock` (an atomic
 * `mkdir`, the same primitive `deploy.lock` uses) serializes them, and a lock
 * older than {@link BACKUP_LOCK_STALE_MS} is reclaimed as orphaned.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';

/** The backup trail, relative to `$AZIZ_HOME`. */
export const BACKUP_JOURNAL_FILE = 'backup-audit.ndjson';
/** 0600 file holding that journal's 32-byte HMAC key. */
export const BACKUP_HMAC_KEY_FILE = 'backup-hmac.key';
/** Lockdir serialising appends (and whole backup runs) across processes. */
export const BACKUP_LOCK_DIR = 'backup.lock';

/**
 * A `backup.lock` older than this is presumed orphaned. Generous compared to
 * `deploy.lock`'s 60s because the lock is also held for the DURATION of a
 * backup, and archiving a large home legitimately takes minutes.
 */
export const BACKUP_LOCK_STALE_MS = 30 * 60 * 1000;

/** Thrown when another backup or restore already holds `backup.lock`. */
export class BackupInProgressError extends Error {
  constructor() {
    super('une sauvegarde ou une restauration est deja en cours (verrou backup.lock).');
    this.name = 'BackupInProgressError';
  }
}

/** `$AZIZ_HOME/backup-audit.ndjson`. */
export function backupJournalPath(azizHome: string): string {
  return join(azizHome, BACKUP_JOURNAL_FILE);
}

/**
 * Read (or mint) the backup journal's HMAC key. Same contract as
 * `ensureWatchHmacKey`: no vault (the fleet trail belongs to no agent), a
 * 0600 key file inside the 0700 `$AZIZ_HOME`.
 */
export async function ensureBackupHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, BACKUP_HMAC_KEY_FILE);
  try {
    const key = Buffer.from((await readFile(path, 'utf8')).trim(), 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

/**
 * Append one event to the backup trail. A FRESH journal instance every time,
 * deliberately: it re-reads the chain head from disk, so this process never
 * holds a head that another process could invalidate.
 */
export async function appendBackupEvent(
  azizHome: string,
  type: string,
  data: Record<string, unknown>,
  now: Date = new Date(),
): Promise<void> {
  const journal = FileEventJournal.create({
    filePath: backupJournalPath(azizHome),
    hmacKey: await ensureBackupHmacKey(azizHome),
  });
  await journal.append({
    ts: now.toISOString(),
    // The trail belongs to the fleet, not to an agent: `backup` is the actor,
    // exactly as `watch` is in `watch-audit.ndjson`.
    agent: 'backup',
    type,
    data,
  });
}

/** Acquire `backup.lock`, reclaiming it when orphaned. @throws {BackupInProgressError} */
export async function acquireBackupLock(azizHome: string): Promise<void> {
  const lock = join(azizHome, BACKUP_LOCK_DIR);
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lock);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  let ageMs: number;
  try {
    ageMs = Date.now() - (await stat(lock)).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    ageMs = Number.POSITIVE_INFINITY; // released under us: treat as free
  }
  if (ageMs <= BACKUP_LOCK_STALE_MS) throw new BackupInProgressError();

  await rm(lock, { recursive: true, force: true });
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new BackupInProgressError();
    throw error;
  }
}

/** Release `backup.lock`. Idempotent. */
export async function releaseBackupLock(azizHome: string): Promise<void> {
  await rm(join(azizHome, BACKUP_LOCK_DIR), { recursive: true, force: true });
}
