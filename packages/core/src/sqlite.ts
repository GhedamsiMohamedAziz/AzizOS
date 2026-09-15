/**
 * Shared `node:sqlite` opening pragmas (incident 2026-09-07, 20:29-20:35:
 * `aziz-agent-host: fatal: Error: database is locked`).
 *
 * `company.sqlite` is shared, in WAL mode, by up to three agent hosts, the
 * dashboard's read-only server and the CLI's own store; `state/aziz.sqlite`
 * (inbox) and `state/memory.sqlite` are each opened by their own agent AND by
 * the CLI's admin surface. Every one of those openers must apply the same two
 * pragmas, or a connection that skips them can hit `SQLITE_BUSY` the instant
 * another opener holds so much as a short write transaction — WAL readers are
 * not exempt from this: a reader can still collide with a writer's checkpoint.
 *
 * This is the ONE place that sets them, precisely so no opener can drift from
 * it: a bare `new DatabaseSync(...)` anywhere in this codebase is a bug.
 */

import { chmodSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export interface ApplySqlitePragmasOptions {
  /**
   * Path of the database file, so its mode can be forced to 0600 (threat
   * model M10).
   *
   * SQLite creates a database (and its `-wal`/`-shm` companions) with 0666
   * masked by the umask — 0644 under the common `022` — which made five of
   * this product's files the ONLY sensitive artefacts not at 0600. The parent
   * directory is 0700, so the practical exposure was bounded; the point is
   * that "sensitive files are 0600" should be true without a footnote, and a
   * database restored, copied or moved out of that directory keeps its own
   * mode.
   *
   * Omitting it is not an error — a read-only opener has nothing to fix, and
   * a caller with no path (an in-memory database) has no file at all.
   */
  dbPath?: string | undefined;
  /**
   * `true` for a connection that never writes (the dashboard's live reader,
   * the CLI's read-only memory viewer). `journal_mode` is left untouched —
   * WAL is a property of the FILE, not the connection, and a read-only
   * connection has no business (and, under `PRAGMA query_only`, no ability)
   * setting it. Only the writer(s) of a given file are expected to pass
   * `false` (the default).
   */
  readOnly?: boolean;
  /**
   * How long a statement waits on a lock before `node:sqlite` throws
   * `SQLITE_BUSY`. Defaults to {@link DEFAULT_SQLITE_BUSY_TIMEOUT_MS}.
   *
   * `node:sqlite` is SYNCHRONOUS: this timeout is not a background wait, it
   * is how long the calling thread STOPS. In a one-thread server that means
   * the whole event loop, including requests that touch no database at all.
   * A process whose only job is to answer requests should therefore pass a
   * SHORT value and treat the resulting `SQLITE_BUSY` as an answer ("busy,
   * retry") rather than pay a long freeze for it; the writers, whose work
   * cannot be retried by a client, keep the long default.
   */
  busyTimeoutMs?: number;
}

/**
 * The wait every WRITER keeps (incident 2026-09-07): long enough to absorb
 * another opener's short write transaction or checkpoint without failing.
 */
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5000;

/**
 * Apply the busy-timeout (and, for a writer, WAL) pragmas every `DatabaseSync`
 * connection in this codebase must carry. Call this immediately after
 * `new DatabaseSync(...)`, before any other statement.
 *
 * `busy_timeout = 5000` (5s) is set unconditionally: it is what turns a
 * transient `SQLITE_BUSY` — another opener mid-write, or mid-checkpoint —
 * into a bounded wait instead of an immediate throw. `journal_mode = WAL` is
 * only applied for a writer: it is the mode that lets readers proceed without
 * blocking on a writer's transaction (and vice versa), so a file's WRITERS
 * are what must turn it on; a read-only connection would refuse or no-op the
 * pragma anyway.
 */
export function applySqlitePragmas(
  db: DatabaseSync,
  options: ApplySqlitePragmasOptions = {},
): void {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS;
  db.exec(`PRAGMA busy_timeout = ${String(Math.trunc(busyTimeoutMs))}`);
  if (options.readOnly !== true) {
    db.exec('PRAGMA journal_mode = WAL');
  }
  // Forced AFTER `journal_mode = WAL`, which is what creates the `-wal` and
  // `-shm` companions: doing it before would leave those two at 0644. Forced
  // rather than set at creation because the file usually already exists, and
  // because a mode is a property to assert on every open, not once ever.
  const dbPath = options.dbPath;
  if (dbPath !== undefined && dbPath !== '' && dbPath !== ':memory:') {
    for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try {
        chmodSync(path, 0o600);
      } catch {
        // Absent (`-wal`/`-shm` only exist once WAL is active) or owned by
        // someone else: a mode that cannot be tightened is not a reason to
        // refuse to open the database.
      }
    }
  }
}

/**
 * The journal mode `db` is really in, as SQLite reports it (`'wal'`,
 * `'delete'`, ...). Exists so a test can assert the mode a file actually
 * carries instead of assuming {@link applySqlitePragmas} took: WAL is the
 * one property that decides whether a reader can proceed while a writer
 * works, and "we sent the pragma" is not the same claim as "the file is in
 * WAL". Also usable on a read-only connection, which may not SET the mode
 * but can always read it.
 */
export function readJournalMode(db: DatabaseSync): string {
  const row = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: unknown } | undefined;
  return typeof row?.journal_mode === 'string' ? row.journal_mode : '';
}

/**
 * True when `error` is a `SQLITE_BUSY` ("database is locked") failure — the
 * one `node:sqlite` throws when `busy_timeout` itself expires because another
 * connection held a write lock for longer than that.
 *
 * `node:sqlite` does not (as of the pinned Node version) expose a stable
 * `error.code`/`errcode` for this, so this matches on the message SQLite
 * itself produces (`"database is locked"`) as well as the raw `SQLITE_BUSY`
 * string a future Node version's structured error might carry instead.
 * Matching on message is the same posture `isRateLimitError`
 * (`packages/agent-host/src/autonomy.ts`) already takes for a different
 * provider-side string.
 */
export function isSqliteBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('database is locked') || message.includes('SQLITE_BUSY');
}
