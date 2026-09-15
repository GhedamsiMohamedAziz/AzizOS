/**
 * `manifest.json` -- the archive's own description of itself.
 *
 * It is stored INSIDE the archive (as `manifest.json`, beside a `home/`
 * directory holding the backed-up tree) and written NEXT TO the archive as a
 * sidecar, so an operator can answer "what is in this file, and from when"
 * without unpacking gigabytes -- and so `aziz backup verify` has something to
 * check the contents AGAINST rather than merely checking that gzip is happy.
 *
 * Three of its fields exist specifically to make tampering visible:
 *
 *  - `files[].sha256` -- per-file digests, so a single flipped byte is
 *    reported with the file's NAME, not as a vague "archive corrupted".
 *  - `journals[]` -- each hash-chained journal's head (`lastSeq`, `lastHash`)
 *    at the instant of the backup. Restore refuses when a restored journal's
 *    real head disagrees with this: that is the difference between "an intact
 *    archive" and "an archive somebody edited and re-digested".
 *  - `sqlite[]` -- each database's schema fingerprint and `user_version`, so
 *    a restore into a NEWER AZIZ can tell whether migrations are owed.
 */

import type { BackupCategory } from './inventory.js';

/**
 * Bumped only when the archive LAYOUT changes (where files sit, what the
 * manifest promises). Independent of the AZIZ version, which also travels in
 * `azizVersion` and is what the human-facing compatibility message uses.
 */
export const BACKUP_MANIFEST_VERSION = 1;

/** Path of the manifest inside the archive. */
export const MANIFEST_ENTRY = 'manifest.json';

/** Prefix, inside the archive, under which the `$AZIZ_HOME` tree is stored. */
export const HOME_PREFIX = 'home';

/** One backed-up file. `path` is relative to `$AZIZ_HOME` (never to the archive). */
export interface ManifestFile {
  path: string;
  category: BackupCategory;
  size: number;
  sha256: string;
  /** Permission bits, restored verbatim (`0o600` for every secret). */
  mode: number;
}

/** One hash-chained journal's head at backup time. */
export interface ManifestJournal {
  /** `$AZIZ_HOME`-relative path of the `.ndjson` file. */
  path: string;
  /** Highest `seq` present, `0` for an empty journal. */
  lastSeq: number;
  /** That entry's `hash`, or `null` when the journal is empty. */
  lastHash: string | null;
  /**
   * What the sibling `<path>.head` file claimed, when one exists. A mismatch
   * with `lastHash` is recorded rather than hidden: it means the journal was
   * already inconsistent BEFORE the backup, and an operator restoring it
   * needs to know that the archive is faithful to a broken original.
   */
  persistedHead: { seq: number; hash: string } | null;
}

/** One SQLite database's identity, for a restore into a possibly newer AZIZ. */
export interface ManifestSqlite {
  path: string;
  /** `PRAGMA user_version`. AZIZ does not use it today (migrations are detected by shape), so it is normally 0. */
  userVersion: number;
  /** Table and index names, sorted -- readable at a glance in the manifest. */
  objects: string[];
  /** sha256 of the concatenated `sqlite_master.sql`, ordered by name: the schema's fingerprint. */
  schemaSha256: string;
}

/** The whole manifest. */
export interface BackupManifest {
  manifestVersion: number;
  /** The `aziz` version that produced this archive (`CLI_VERSION`). */
  azizVersion: string;
  createdAt: string;
  hostname: string;
  /** `$AZIZ_HOME` the backup was taken FROM, for the operator's benefit only -- restore never uses it. */
  sourceHome: string;
  withLogs: boolean;
  /** Agent names present in the archive (live agents; archived ones are not listed here). */
  agents: string[];
  files: ManifestFile[];
  journals: ManifestJournal[];
  sqlite: ManifestSqlite[];
  /** Paths deliberately left out, with the reason, so the archive documents its own gaps. */
  excluded: { path: string; reason: string }[];
}

/** Total bytes of everything in `files`. */
export function manifestTotalBytes(manifest: BackupManifest): number {
  return manifest.files.reduce((sum, file) => sum + file.size, 0);
}
