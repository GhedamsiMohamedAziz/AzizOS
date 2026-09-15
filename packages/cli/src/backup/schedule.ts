/**
 * Scheduled backups: a `backup:` block in `config.json`, executed by the
 * process that is ALREADY resident, `aziz watch`.
 *
 * WHY NOT A WORKFLOW. A workflow runs agents; it needs the fleet to be
 * healthy to do its job. The backup is what an operator wants MOST when the
 * fleet is not healthy, so making it depend on the workflow engine would be
 * backwards. `aziz watch` is already under launchd, already the single writer
 * of its own journals, already ticking every 15s -- adding a cron check to it
 * costs one comparison per tick and no new moving part.
 *
 * ```json
 * "backup": {
 *   "cron": "0 3 * * *",
 *   "keep": 7,
 *   "out": "/Volumes/backup/aziz",
 *   "encrypt_to": "age1qz..."
 * }
 * ```
 *
 * `cron` and `out` are required; `keep` defaults to 7 and is floored at 1
 * (a retention that deletes the last surviving backup is not a retention
 * policy, it is data loss with a schedule). `encrypt_to`, when set, is passed
 * straight to `--recipient`: an UNENCRYPTED scheduled backup writes every
 * agent's age identity to `out` every night, which is fine on an encrypted
 * volume and not fine on a network share.
 *
 * FAILURE IS LOUD. A failed scheduled backup raises a `warn` alert through
 * the same `emitAlert` every other supervisor signal uses, and journals
 * `backup.failed`. Silence would make this feature worse than not having it.
 */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { emitAlert } from '@aziz/agent-host';
import { isValidCronExpression, nextRun } from '@aziz/workflows';

import { readGlobalConfig } from '../home.js';
import { ARCHIVE_EXTENSION, ENCRYPTED_ARCHIVE_EXTENSION, createBackup } from './create.js';
import { appendBackupEvent } from './journal.js';

/** The `backup:` block of `config.json`, as an operator writes it. */
export interface BackupScheduleConfig {
  cron: string;
  out: string;
  /** Archives kept in `out`; older ones are deleted after a successful run. Never below 1. */
  keep: number;
  /** age public recipient. Absent means the archive is written in clear. */
  encryptTo?: string | undefined;
  /** IANA timezone the cron is evaluated in. Defaults to the machine's. */
  timezone: string;
}

/** Where the schedule remembers its last run, so a cron fires once per occurrence. */
const SCHEDULE_STATE_FILE = join('state', 'backup-schedule.json');

/** Minimum retention. A `keep` of 0 would delete the archive that was just made. */
export const MIN_KEEP = 1;
const DEFAULT_KEEP = 7;

/** Why a `backup:` block was ignored. A `null` error means "there simply isn't one". */
export interface BackupScheduleRead {
  config: BackupScheduleConfig | null;
  /** Set when a block EXISTS but is unusable -- surfaced out loud, never swallowed. */
  error: string | null;
}

/**
 * Read and validate `config.json`'s `backup:` block.
 *
 * Fails CLOSED (no schedule) rather than guessing: a mistyped cron that
 * silently became "every minute" would fill a disk, and a mistyped `out`
 * would write backups somewhere nobody looks. The error travels back so the
 * supervisor can say so out loud instead of appearing to be scheduled.
 */
export async function readBackupSchedule(azizHome: string): Promise<BackupScheduleRead> {
  const config = await readGlobalConfig(azizHome);
  const raw = (config as { backup?: unknown } | null)?.backup;
  if (raw === undefined || raw === null) return { config: null, error: null };
  if (typeof raw !== 'object') {
    return { config: null, error: 'config.json : "backup" doit etre un objet' };
  }

  const record = raw as Record<string, unknown>;
  const cron = typeof record['cron'] === 'string' ? record['cron'].trim() : '';
  const out = typeof record['out'] === 'string' ? record['out'].trim() : '';
  const timezone =
    typeof record['timezone'] === 'string' && record['timezone'].trim() !== ''
      ? record['timezone'].trim()
      : Intl.DateTimeFormat().resolvedOptions().timeZone;

  if (cron === '') return { config: null, error: 'config.json : "backup.cron" est obligatoire' };
  if (out === '') return { config: null, error: 'config.json : "backup.out" est obligatoire' };
  if (!isValidCronExpression(cron, timezone)) {
    return { config: null, error: `config.json : "backup.cron" invalide (${cron})` };
  }

  const keepRaw = record['keep'];
  const keep =
    typeof keepRaw === 'number' && Number.isInteger(keepRaw)
      ? Math.max(MIN_KEEP, keepRaw)
      : DEFAULT_KEEP;

  const encryptToRaw = record['encrypt_to'];
  const encryptTo =
    typeof encryptToRaw === 'string' && encryptToRaw.trim() !== ''
      ? encryptToRaw.trim()
      : undefined;

  return { config: { cron, out, keep, encryptTo, timezone }, error: null };
}

async function readLastRunAt(azizHome: string): Promise<Date | null> {
  try {
    const parsed = JSON.parse(await readFile(join(azizHome, SCHEDULE_STATE_FILE), 'utf8')) as {
      lastRunAt?: unknown;
    };
    if (typeof parsed.lastRunAt !== 'string') return null;
    const date = new Date(parsed.lastRunAt);
    return Number.isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

async function writeLastRunAt(azizHome: string, at: Date): Promise<void> {
  await mkdir(join(azizHome, 'state'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(azizHome, SCHEDULE_STATE_FILE),
    `${JSON.stringify({ lastRunAt: at.toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Whether the schedule is due at `now`.
 *
 * The FIRST tick after a schedule appears never fires: `lastRunAt` is unset,
 * and the honest answer to "was an occurrence missed?" when nothing has ever
 * run is "nothing was missed". {@link runScheduledBackupTick} records `now` as
 * the baseline instead, so the first real backup happens at the first real
 * occurrence -- rather than the instant an operator saves `config.json`,
 * which is the moment they are least expecting a long-running job.
 */
export function isBackupDue(
  config: BackupScheduleConfig,
  lastRunAt: Date | null,
  now: Date,
): boolean {
  if (lastRunAt === null) return false;
  const next = nextRun(config.cron, config.timezone, lastRunAt);
  return next !== null && next.getTime() <= now.getTime();
}

/** An archive file in the output directory. */
export interface ArchiveOnDisk {
  path: string;
  mtimeMs: number;
  bytes: number;
}

/** Archives this tool produced in `outDir`, newest first. Foreign files are never touched. */
export async function listArchives(outDir: string): Promise<ArchiveOnDisk[]> {
  let names: string[];
  try {
    names = await readdir(outDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const archives: ArchiveOnDisk[] = [];
  for (const name of names) {
    if (!name.startsWith('aziz-backup-')) continue;
    if (!name.endsWith(ARCHIVE_EXTENSION) && !name.endsWith(ENCRYPTED_ARCHIVE_EXTENSION)) continue;
    const path = join(outDir, name);
    const info = await stat(path);
    archives.push({ path, mtimeMs: info.mtimeMs, bytes: info.size });
  }
  return archives.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * Delete every archive past the `keep` newest, with its sidecar manifest.
 * Returns what was removed.
 *
 * Only files this tool named (`aziz-backup-*`) are ever considered: an
 * operator's own files in the same directory are not ours to delete.
 */
export async function applyRetention(outDir: string, keep: number): Promise<string[]> {
  const effective = Math.max(MIN_KEEP, keep);
  const archives = await listArchives(outDir);
  const removed: string[] = [];
  for (const archive of archives.slice(effective)) {
    await rm(archive.path, { force: true });
    await rm(`${archive.path}.manifest.json`, { force: true });
    removed.push(archive.path);
  }
  return removed;
}

/** One scheduled run's outcome. */
export interface ScheduledBackupResult {
  ran: boolean;
  archivePath?: string;
  removed?: string[];
  error?: string;
}

/**
 * The whole scheduled-backup tick: read the config, decide, run, prune,
 * journal, alert on failure. Called once per `aziz watch` tick, and directly
 * by the tests (with a cron a few seconds away, against a real home).
 */
export async function runScheduledBackupTick(
  azizHome: string,
  now: Date = new Date(),
): Promise<ScheduledBackupResult> {
  const { config, error } = await readBackupSchedule(azizHome);
  if (config === null) {
    if (error !== null) {
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'backup.config',
        agent: 'backup',
        title: 'Sauvegarde planifiee invalide',
        detail: error,
        dedupeKey: `backup.config:${error}`,
        now: now.getTime(),
      });
    }
    return { ran: false };
  }

  const lastRunAt = await readLastRunAt(azizHome);
  if (lastRunAt === null) {
    // Baseline: from here on, occurrences are measurable.
    await writeLastRunAt(azizHome, now);
    return { ran: false };
  }
  if (!isBackupDue(config, lastRunAt, now)) return { ran: false };

  // The baseline moves BEFORE the attempt: a backup that fails must not be
  // retried every 15s for the rest of the night.
  await writeLastRunAt(azizHome, now);

  try {
    const result = await createBackup({
      azizHome,
      outDir: config.out,
      recipient: config.encryptTo,
      now,
    });
    const removed = await applyRetention(config.out, config.keep);
    await appendBackupEvent(
      azizHome,
      'backup.scheduled',
      {
        archive: result.archivePath,
        bytes: result.archiveBytes,
        encrypted: result.encrypted,
        keep: config.keep,
        removed,
      },
      now,
    );
    return { ran: true, archivePath: result.archivePath, removed };
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : String(caught);
    await appendBackupEvent(azizHome, 'backup.failed', { reason: message, out: config.out }, now)
      // The trail may itself be what broke; the alert below is the fallback.
      .catch(() => undefined);
    await emitAlert({
      azizHome,
      severity: 'warn',
      kind: 'backup.failed',
      agent: 'backup',
      title: 'Sauvegarde planifiee en echec',
      detail: message,
      dedupeKey: 'backup.failed',
      now: now.getTime(),
    });
    return { ran: false, error: message };
  }
}
