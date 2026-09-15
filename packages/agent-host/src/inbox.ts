/**
 * Persistent inbox + thread->session router (phase 1, lot C).
 *
 * Backed by `node:sqlite` (Node >= 24, no native dependency). Three tables:
 *
 * - `messages`  — the durable queue ({@link InboxRow}). The primary key IS the
 *   channel-side dedupe key (Slack `event_id`, or `action_ts:trigger_id` for
 *   interactive payloads), so idempotence is enforced by `INSERT OR IGNORE`
 *   BEFORE anything is spawned (phase 1 rev. 2, §7).
 * - `sessions`  — `thread_id -> claude session_id` router ({@link SessionRow}).
 * - `locks`     — one running turn per thread at a time (rev. 2, §9). The lock
 *   lives in the database, not in process memory, so `aziz status` and a
 *   restarted host see the same truth.
 *
 * Crash recovery: {@link Inbox.recoverOrphans} moves every message left in
 * `processing` back to `queued` and drops every stale thread lock, so a hard
 * kill mid-turn never strands a conversation.
 */

import { DatabaseSync } from 'node:sqlite';

import { applySqlitePragmas } from '@aziz/core';

import type { InboxRow, SessionRow } from './protocol.js';

/** A message handed to {@link Inbox.enqueue}, before it becomes an {@link InboxRow}. */
export interface InboxMessage {
  /** Channel-side idempotence key; becomes the row's primary key. */
  dedupeKey: string;
  channelId: string;
  threadId?: string | null | undefined;
  userId: string;
  text: string;
  kind: InboxRow['kind'];
  /**
   * Ordered user ids mentioned in the RAW channel text (phase 5, volet CTO
   * §2). Stored as a JSON array so the designated-responder rule can read a
   * thread's ROOT message and know who was addressed first, long after the
   * turn that handled it ended. `undefined` (adapter reports nothing) and
   * `[]` (nobody was mentioned) are stored differently: `NULL` vs `'[]'`.
   */
  mentions?: readonly string[] | undefined;
}

// Table creation only (no indexes yet): `CREATE INDEX ... (state, deferred_until)`
// must not run before {@link Inbox.migrateDeferredState} has guaranteed that
// column exists — including on a pre-migration database, where the table
// already exists (so `CREATE TABLE IF NOT EXISTS` is a no-op) and the index
// would otherwise fail with "no such column: deferred_until".
const SCHEMA_TABLES = `
CREATE TABLE IF NOT EXISTS messages (
  id         TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  thread_id  TEXT,
  user_id    TEXT NOT NULL,
  text       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action', 'ambient', 'mail')),
  state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
  deferred_until TEXT,
  mentions   TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  thread_id      TEXT PRIMARY KEY,
  channel_id     TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  last_active_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS locks (
  thread_id   TEXT PRIMARY KEY,
  acquired_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_exchanges (
  thread_key TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS messages_state_idx ON messages (state, created_at);
CREATE INDEX IF NOT EXISTS messages_deferred_idx ON messages (state, deferred_until);
`;

export class Inbox {
  private readonly db: DatabaseSync;

  /**
   * @param dbPath Path to the SQLite file (inside the agent's 0700 state
   * directory), or `':memory:'`. Missing tables are created.
   */
  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    // WAL keeps readers (status/CLI) from blocking the host's writes and
    // survives a crash without corrupting the queue; busy_timeout (via the
    // shared helper) is what turns a concurrent opener's SQLITE_BUSY into a
    // bounded wait instead of an immediate throw (incident 2026-09-07).
    applySqlitePragmas(this.db, { dbPath });
    this.db.exec('PRAGMA synchronous = FULL');
    this.db.exec(SCHEMA_TABLES);
    this.migrateDeferredState();
    this.migrateAmbientKind();
    this.migrateMentionsColumn();
    this.migrateMailKind();
    this.db.exec(SCHEMA_INDEXES);
  }

  /**
   * Migration (phase 3, plan rev. 2 §13): add the `deferred` message state
   * and a `deferred_until` column, for the active-hours "hold non-urgent
   * outbound work" feature (plan Décision §5).
   *
   * `SCHEMA` above only ever runs `CREATE TABLE IF NOT EXISTS`, so a database
   * created before this migration keeps its original `CHECK (state IN
   * ('queued', 'processing', 'done', 'failed'))` — SQLite cannot `ALTER` a
   * `CHECK` constraint or add it to an existing column, so the only way to
   * widen it is the documented rebuild-via-temp-table dance: create a new
   * table with the wider CHECK, copy every row across, drop the old table,
   * rename the new one into place, recreate the indexes. Guarded by
   * `deferred_until`'s presence (via `PRAGMA table_info`) so it runs at most
   * once per database file and is a no-op on a fresh one (already created
   * with the wide CHECK by `SCHEMA`).
   */
  private migrateDeferredState(): void {
    const columns = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{
      name: string;
    }>;
    const hasDeferredUntil = columns.some((column) => column.name === 'deferred_until');
    if (hasDeferredUntil) {
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE messages_migrating (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action', 'ambient')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
          deferred_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO messages_migrating
          (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, created_at, updated_at)
        SELECT id, channel_id, thread_id, user_id, text, kind, state, NULL, created_at, updated_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_migrating RENAME TO messages;
        CREATE INDEX IF NOT EXISTS messages_state_idx ON messages (state, created_at);
        CREATE INDEX IF NOT EXISTS messages_deferred_idx ON messages (state, deferred_until);
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Migration (phase 5 — 'ambient' inbound kind, ADR-0005): widen the
   * `kind` CHECK to accept `'ambient'`, the same rebuild-via-temp-table dance
   * as {@link migrateDeferredState} for the same reason: SQLite cannot
   * `ALTER` a `CHECK` constraint in place.
   *
   * Guarded by inspecting the table's own `CREATE TABLE` SQL in
   * `sqlite_master` (there is no new column to gate on here, unlike
   * `deferred_until`), so it runs at most once per database file and is a
   * no-op on a fresh one (already created with the wide CHECK by `SCHEMA`).
   * Runs AFTER {@link migrateDeferredState} so a phase-1 database missing
   * both gets `deferred_until` first and this rebuild — now a no-op on that
   * column — only has to widen `kind`.
   */
  private migrateAmbientKind(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
      .get() as { sql: string } | undefined;
    if (row === undefined || row.sql.includes("'ambient'")) {
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE messages_migrating (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action', 'ambient')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
          deferred_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO messages_migrating
          (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, created_at, updated_at)
        SELECT id, channel_id, thread_id, user_id, text, kind, state, deferred_until, created_at, updated_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_migrating RENAME TO messages;
        CREATE INDEX IF NOT EXISTS messages_state_idx ON messages (state, created_at);
        CREATE INDEX IF NOT EXISTS messages_deferred_idx ON messages (state, deferred_until);
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Migration (phase 5, volet CTO §2): add the `mentions` column — the ordered
   * list of user ids the message's RAW text mentioned, as JSON.
   *
   * Same rebuild-via-temp-table dance as {@link migrateAmbientKind}, and for
   * the same reason of keeping ONE migration shape in this file rather than
   * two: an inbox holds at most a few thousand rows, so copying the table is
   * cheaper than a second idiom to reason about. Guarded on the column's
   * presence (`PRAGMA table_info`), so it runs at most once per database file
   * and is a no-op on a fresh one, which `SCHEMA_TABLES` already creates with
   * the column.
   *
   * Runs LAST, after the two earlier migrations: each of them rebuilds
   * `messages` with the column list it knew about, so this one adds `mentions`
   * on top of whatever they left behind.
   *
   * Existing rows get `NULL`, which the designated-responder rule reads as
   * "unknown", never as "mentioned nobody" — a message enqueued before this
   * migration genuinely carries no evidence either way.
   *
   * `peer_exchanges` needs no migration of its own: it is a NEW table, and
   * `SCHEMA_TABLES`' `CREATE TABLE IF NOT EXISTS` runs on every open, so a
   * legacy database gets it the first time this version opens it.
   */
  private migrateMentionsColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{
      name: string;
    }>;
    if (columns.some((column) => column.name === 'mentions')) {
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE messages_migrating (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action', 'ambient')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
          deferred_until TEXT,
          mentions   TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO messages_migrating
          (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, mentions, created_at, updated_at)
        SELECT id, channel_id, thread_id, user_id, text, kind, state, deferred_until, NULL, created_at, updated_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_migrating RENAME TO messages;
        CREATE INDEX IF NOT EXISTS messages_state_idx ON messages (state, created_at);
        CREATE INDEX IF NOT EXISTS messages_deferred_idx ON messages (state, deferred_until);
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Migration (phase 9 — the mail channel): widen the `kind` CHECK to accept
   * `'mail'`, the same rebuild-via-temp-table dance as
   * {@link migrateAmbientKind}, for the same reason (SQLite cannot `ALTER` a
   * `CHECK` constraint in place) and with the same guard on the table's own
   * `CREATE TABLE` SQL.
   *
   * Runs LAST, after {@link migrateMentionsColumn}, so it rebuilds whatever
   * the earlier migrations left behind — `mentions` included — and is a no-op
   * on a fresh database, which `SCHEMA_TABLES` already creates with the wide
   * CHECK.
   */
  private migrateMailKind(): void {
    const row = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'")
      .get() as { sql: string } | undefined;
    if (row === undefined || row.sql.includes("'mail'")) {
      return;
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec(`
        CREATE TABLE messages_migrating (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action', 'ambient', 'mail')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
          deferred_until TEXT,
          mentions   TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO messages_migrating
          (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, mentions, created_at, updated_at)
        SELECT id, channel_id, thread_id, user_id, text, kind, state, deferred_until, mentions, created_at, updated_at
        FROM messages;
        DROP TABLE messages;
        ALTER TABLE messages_migrating RENAME TO messages;
        CREATE INDEX IF NOT EXISTS messages_state_idx ON messages (state, created_at);
        CREATE INDEX IF NOT EXISTS messages_deferred_idx ON messages (state, deferred_until);
      `);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Close the underlying connection. */
  close(): void {
    this.db.close();
  }

  /**
   * Persist an inbound message. Returns `false` when `dedupeKey` was already
   * seen (duplicate delivery), in which case nothing is written and no work
   * must be started for it.
   */
  enqueue(message: InboxMessage): boolean {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages
           (id, channel_id, thread_id, user_id, text, kind, state, mentions, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(
        message.dedupeKey,
        message.channelId,
        message.threadId ?? null,
        message.userId,
        message.text,
        message.kind,
        message.mentions === undefined ? null : JSON.stringify([...message.mentions]),
        now,
        now,
      );
    return Number(result.changes) === 1;
  }

  /**
   * Claim the oldest queued message, moving it `queued -> processing` in the
   * same transaction so two workers can never take the same row.
   */
  nextQueued(): InboxRow | null {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidate = this.db
        .prepare(
          `SELECT id FROM messages
             WHERE state = 'queued'
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (candidate === undefined) {
        this.db.exec('COMMIT');
        return null;
      }
      this.db
        .prepare(`UPDATE messages SET state = 'processing', updated_at = ? WHERE id = ?`)
        .run(now, candidate.id);
      const row = this.db
        .prepare('SELECT * FROM messages WHERE id = ?')
        .get(candidate.id) as InboxRow;
      this.db.exec('COMMIT');
      return row;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * The queue state of one message, or `null` when the id is unknown.
   *
   * Used by the autonomy loop (phase 3, lot D) to tell "my previous attempt
   * at this task is still queued or running" from "it finished, I may try
   * again": the attempt counter — and therefore the dedupe key — must only
   * advance once the previous attempt has left the queue, or a second tick
   * would enqueue the same work under a fresh key.
   */
  getState(id: string): InboxRow['state'] | null {
    const row = this.db.prepare('SELECT state FROM messages WHERE id = ?').get(id) as
      { state: InboxRow['state'] } | undefined;
    return row?.state ?? null;
  }

  /** Mark a claimed message terminal. */
  complete(id: string, state: 'done' | 'failed'): void {
    this.db
      .prepare('UPDATE messages SET state = ?, updated_at = ? WHERE id = ?')
      .run(state, new Date().toISOString(), id);
  }

  /**
   * Return a claimed message to the queue without consuming it — used when a
   * turn cannot start because another one already holds the thread lock.
   */
  requeue(id: string): void {
    this.db
      .prepare(`UPDATE messages SET state = 'queued', updated_at = ? WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  /**
   * Startup recovery: every message stuck in `processing` (host killed
   * mid-turn) returns to `queued`, and every thread lock is released.
   * Returns the number of messages requeued.
   */
  recoverOrphans(): number {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db
        .prepare(`UPDATE messages SET state = 'queued', updated_at = ? WHERE state = 'processing'`)
        .run(now);
      this.db.prepare('DELETE FROM locks').run();
      this.db.exec('COMMIT');
      return Number(result.changes);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Look up the Claude session bound to a thread, creating one with
   * `makeSessionId()` on first contact. `isNew` tells the caller whether to
   * pass `--session-id` (new) or `--resume` (existing).
   */
  getOrCreateSession(
    threadId: string,
    channelId: string,
    makeSessionId: () => string,
  ): { sessionId: string; isNew: boolean } {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.db
        .prepare('SELECT * FROM sessions WHERE thread_id = ?')
        .get(threadId) as SessionRow | undefined;
      if (existing !== undefined) {
        this.db
          .prepare('UPDATE sessions SET last_active_at = ? WHERE thread_id = ?')
          .run(now, threadId);
        this.db.exec('COMMIT');
        return { sessionId: existing.session_id, isNew: false };
      }
      const sessionId = makeSessionId();
      this.db
        .prepare(
          `INSERT INTO sessions (thread_id, channel_id, session_id, created_at, last_active_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(threadId, channelId, sessionId, now, now);
      this.db.exec('COMMIT');
      return { sessionId, isNew: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Bind a thread to the Claude session id the CLI actually used.
   *
   * The id cannot be chosen up front: {@link ExecutionBackend} mints one for
   * a new run and only reports it in its `done` event, so the router row is
   * written after the first turn rather than before it. Re-binding an
   * existing thread overwrites the id (a resumed run may fork a new session).
   */
  bindSession(threadId: string, channelId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (thread_id, channel_id, session_id, created_at, last_active_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (thread_id)
         DO UPDATE SET session_id = excluded.session_id, last_active_at = excluded.last_active_at`,
      )
      .run(threadId, channelId, sessionId, now, now);
  }

  /** Bump `last_active_at` for a thread (no-op if unknown). */
  touchSession(threadId: string): void {
    this.db
      .prepare('UPDATE sessions SET last_active_at = ? WHERE thread_id = ?')
      .run(new Date().toISOString(), threadId);
  }

  /** Read the router row for a thread, or `null`. */
  getSession(threadId: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE thread_id = ?').get(threadId) as
      SessionRow | undefined;
    return row ?? null;
  }

  /**
   * True when this agent OWNS the thread: its root message was addressed to
   * him (a `mention` or `dm` — the root row's id IS the thread id, and later
   * addressed messages inside the thread carry it as `thread_id`).
   *
   * Discovered live with two agents in one channel: both listen to
   * `thread_reply`, so a reply in a thread belonging to agent A was also
   * processed by agent B, who answered "I lack context" in A's thread. A
   * bare thread reply must only reach the agent the thread belongs to; a
   * reply that explicitly mentions another agent still reaches him, because
   * Slack delivers that as an `app_mention` (kind `mention`), not as a
   * `thread_reply`.
   */
  threadWasAddressed(threadId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS one FROM messages WHERE kind IN ('mention','dm') AND (id = ? OR thread_id = ?) LIMIT 1",
      )
      .get(threadId, threadId) as { one: number } | undefined;
    return row !== undefined;
  }

  /**
   * The ordered mentions recorded for one message id, or `null` when the id is
   * unknown or predates the `mentions` column.
   *
   * The designated-responder rule reads this on the thread's ROOT row (whose
   * id IS the thread id) to answer "who was asked first?" without a session.
   * A stored value that is not a JSON array of strings is treated as unknown:
   * this column is written by the host, but a database is a file, and a
   * corrupted row must degrade to the documented fallback rather than throw
   * inside the inbound path.
   */
  getMentions(id: string): string[] | null {
    const row = this.db.prepare('SELECT mentions FROM messages WHERE id = ?').get(id) as
      { mentions: string | null } | undefined;
    if (row?.mentions === undefined || row.mentions === null) return null;
    try {
      const parsed: unknown = JSON.parse(row.mentions);
      if (!Array.isArray(parsed)) return null;
      return parsed.every((entry): entry is string => typeof entry === 'string') ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * The `user_id` that authored message `id` (typically a thread's root),
   * or `null` when the id is unknown.
   *
   * Used by the designated-responder rule (findings review §4) to tell
   * whether a thread's root was written by a PEER: `rootMentions` — who the
   * root ADDRESSED — only designates a primary when the root itself is a
   * HUMAN message, since a peer's own root is not evidence of who a human
   * wants to talk to.
   */
  getMessageUserId(id: string): string | null {
    const row = this.db.prepare('SELECT user_id FROM messages WHERE id = ?').get(id) as
      { user_id: string } | undefined;
    return row?.user_id ?? null;
  }

  // -------------------------------------------------------------------------
  // Peer exchange counter (phase 5, volet CTO §3) — the anti-loop guard
  // -------------------------------------------------------------------------

  /**
   * How many consecutive peer-triggered turns this thread has spent. `0` for
   * an unknown thread key.
   */
  peerExchangeCount(threadKey: string): number {
    const row = this.db
      .prepare('SELECT count FROM peer_exchanges WHERE thread_key = ?')
      .get(threadKey) as { count: number } | undefined;
    return row === undefined ? 0 : Number(row.count);
  }

  /**
   * Count one more peer-triggered turn on this thread and return the new
   * total. Upsert in a single statement so two hosts sharing the file cannot
   * both read `n` and both write `n + 1`.
   */
  bumpPeerExchange(threadKey: string): number {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO peer_exchanges (thread_key, count, updated_at)
         VALUES (?, 1, ?)
         ON CONFLICT (thread_key)
         DO UPDATE SET count = count + 1, updated_at = excluded.updated_at`,
      )
      .run(threadKey, now);
    return this.peerExchangeCount(threadKey);
  }

  /**
   * Forget this thread's peer-exchange history — what a HUMAN speaking in the
   * thread does. Deleting rather than writing `0` keeps the table the size of
   * the conversations currently looping, not of every thread ever seen.
   */
  resetPeerExchange(threadKey: string): void {
    this.db.prepare('DELETE FROM peer_exchanges WHERE thread_key = ?').run(threadKey);
  }

  /**
   * Take the single-run lock for a thread. Returns `false` if a turn is
   * already running for it (rev. 2, §9).
   */
  tryLockThread(threadId: string): boolean {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO locks (thread_id, acquired_at) VALUES (?, ?)')
      .run(threadId, new Date().toISOString());
    return Number(result.changes) === 1;
  }

  /** Release the thread lock (idempotent). */
  unlockThread(threadId: string): void {
    this.db.prepare('DELETE FROM locks WHERE thread_id = ?').run(threadId);
  }

  /**
   * Move a claimed message to `deferred` (plan rev. 2 §13: active-hours
   * hold), recording when it becomes eligible again. Used instead of
   * {@link complete}/{@link requeue} for outbound work that must wait for
   * `autonomy.presence.active_hours` to open.
   */
  deferUntil(id: string, releaseAt: Date): void {
    this.db
      .prepare(
        `UPDATE messages SET state = 'deferred', deferred_until = ?, updated_at = ? WHERE id = ?`,
      )
      .run(releaseAt.toISOString(), new Date().toISOString(), id);
  }

  /**
   * Move every currently `queued` message to `deferred` (phase 8, subscription
   * resilience): used when the agent is `suspended` on a subscription limit
   * and the drain must not open a single session — a message that was already
   * queued when the suspension began, or one that arrived while it holds
   * (`enqueue` always lands in `queued`), is parked exactly like an outbound
   * proactive message held by the presence gate, and released the same way
   * once the suspension lifts ({@link releaseDeferred}).
   *
   * @returns The number of messages deferred.
   */
  deferQueued(releaseAt: Date): number {
    const result = this.db
      .prepare(
        `UPDATE messages SET state = 'deferred', deferred_until = ?, updated_at = ?
           WHERE state = 'queued'`,
      )
      .run(releaseAt.toISOString(), new Date().toISOString());
    return Number(result.changes);
  }

  /**
   * Move every `deferred` message whose `deferred_until` has passed back to
   * `queued`, so the existing drain picks it up on its next pass.
   *
   * @returns The number of messages released.
   */
  releaseDeferred(now: Date = new Date()): number {
    const nowIso = now.toISOString();
    const result = this.db
      .prepare(
        `UPDATE messages
           SET state = 'queued', deferred_until = NULL, updated_at = ?
           WHERE state = 'deferred' AND deferred_until <= ?`,
      )
      .run(nowIso, nowIso);
    return Number(result.changes);
  }
}
