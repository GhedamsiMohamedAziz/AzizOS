/**
 * Opening a database read-only, for the backup path only.
 *
 * TWO THINGS THIS DELIBERATELY DOES NOT DO, both of which the dashboard's
 * equivalent (`openCompanyReadOnly`, `@aziz/web`'s `server/read-worker.ts`)
 * DOES do:
 *
 *  - it does not pass `immutable=1`. That flag tells SQLite the file will
 *    never change under the handle, which makes it SKIP THE `-wal` FILE
 *    ENTIRELY. For a dashboard reading a snapshot that is exactly right; for
 *    a backup it would silently omit every transaction committed since the
 *    last checkpoint, producing an archive that restores stale data and looks
 *    perfectly healthy doing it.
 *  - it does not set `PRAGMA query_only`. `VACUUM INTO` writes to its
 *    DESTINATION, and `query_only` would refuse it.
 *
 * `readOnly: true` is still passed: the SOURCE is never written. The cast
 * below exists because the pinned `@types/node` predates the option, which
 * the pinned Node runtime does support (`packages/web`'s dashboard server
 * carries the identical shim, for the identical reason).
 */

import { DatabaseSync } from 'node:sqlite';

import { applySqlitePragmas } from '@aziz/core';

type DatabaseSyncOptionsWithReadOnly = ConstructorParameters<typeof DatabaseSync>[1] & {
  readOnly?: boolean;
};

/**
 * Open `path` read-only, with the shared busy-timeout pragma every opener in
 * this codebase applies (incident 2026-09-07: a reader with no busy timeout
 * throws `SQLITE_BUSY` the instant a live host is mid-write).
 */
export function openSqliteReadOnly(path: string): DatabaseSync {
  const options: DatabaseSyncOptionsWithReadOnly = { readOnly: true };
  const db = new DatabaseSync(path, options);
  applySqlitePragmas(db, { readOnly: true });
  return db;
}
