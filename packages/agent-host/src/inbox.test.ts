import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Inbox } from './inbox.js';

let dir: string;
let dbPath: string;
const open: Inbox[] = [];

function openInbox(): Inbox {
  const inbox = new Inbox(dbPath);
  open.push(inbox);
  return inbox;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-inbox-'));
  dbPath = join(dir, 'inbox.sqlite');
});

afterEach(async () => {
  while (open.length > 0) {
    try {
      open.pop()?.close();
    } catch {
      // already closed by the test
    }
  }
  await rm(dir, { recursive: true, force: true });
});

function message(overrides: Partial<Parameters<Inbox['enqueue']>[0]> = {}) {
  return {
    dedupeKey: overrides.dedupeKey ?? 'Ev0001',
    channelId: overrides.channelId ?? 'C123',
    threadId: 'threadId' in overrides ? overrides.threadId : '1700000000.000100',
    userId: overrides.userId ?? 'U999',
    text: overrides.text ?? 'hello @leo',
    kind: overrides.kind ?? ('mention' as const),
    // Deliberately spread rather than defaulted: `undefined` ("the adapter
    // reports nothing") and `[]` ("nobody was mentioned") are stored
    // differently, so the helper must be able to produce both.
    ...('mentions' in overrides ? { mentions: overrides.mentions } : {}),
  };
}

describe('Inbox (real node:sqlite file)', () => {
  it('creates the schema and persists messages across instances', () => {
    const first = openInbox();
    expect(first.enqueue(message({ dedupeKey: 'Ev1' }))).toBe(true);
    first.close();

    const second = openInbox();
    const row = second.nextQueued();
    expect(row).not.toBeNull();
    expect(row?.id).toBe('Ev1');
    expect(row?.channel_id).toBe('C123');
    expect(row?.thread_id).toBe('1700000000.000100');
    expect(row?.state).toBe('processing');
  });

  it('opens the database in WAL mode', async () => {
    const inbox = openInbox();
    inbox.enqueue(message({ dedupeKey: 'Ev-wal' }));
    // The -wal sidecar file is only created by SQLite in WAL journal mode.
    await expect(stat(`${dbPath}-wal`)).resolves.toBeDefined();
  });

  it('is idempotent on the dedupe key: a duplicate delivery writes nothing', () => {
    const inbox = openInbox();
    expect(inbox.enqueue(message({ dedupeKey: 'Ev-dup', text: 'first' }))).toBe(true);
    expect(inbox.enqueue(message({ dedupeKey: 'Ev-dup', text: 'second' }))).toBe(false);

    const claimed = inbox.nextQueued();
    expect(claimed?.text).toBe('first');
    expect(inbox.nextQueued()).toBeNull();
  });

  it('claims queued messages oldest-first and only once', () => {
    const inbox = openInbox();
    inbox.enqueue(message({ dedupeKey: 'Ev-a' }));
    inbox.enqueue(message({ dedupeKey: 'Ev-b' }));

    const a = inbox.nextQueued();
    const b = inbox.nextQueued();
    expect([a?.id, b?.id]).toEqual(['Ev-a', 'Ev-b']);
    expect(inbox.nextQueued()).toBeNull();
  });

  it('marks messages done or failed', () => {
    const inbox = openInbox();
    inbox.enqueue(message({ dedupeKey: 'Ev-done' }));
    inbox.enqueue(message({ dedupeKey: 'Ev-fail' }));
    inbox.nextQueued();
    inbox.nextQueued();

    inbox.complete('Ev-done', 'done');
    inbox.complete('Ev-fail', 'failed');

    // Terminal rows are never handed out again, and recovery ignores them.
    expect(inbox.recoverOrphans()).toBe(0);
    expect(inbox.nextQueued()).toBeNull();
  });

  it('recoverOrphans requeues messages left processing by a crash', () => {
    const crashed = openInbox();
    crashed.enqueue(message({ dedupeKey: 'Ev-orphan' }));
    crashed.enqueue(message({ dedupeKey: 'Ev-fresh' }));
    expect(crashed.nextQueued()?.id).toBe('Ev-orphan');
    crashed.tryLockThread('1700000000.000100');
    crashed.close(); // simulate SIGKILL mid-turn

    const restarted = openInbox();
    expect(restarted.recoverOrphans()).toBe(1);
    expect(restarted.nextQueued()?.id).toBe('Ev-orphan');
    // The stale thread lock is gone too, so the thread can run again.
    expect(restarted.tryLockThread('1700000000.000100')).toBe(true);
  });

  it('routes a thread to a stable session id and reports isNew', () => {
    const inbox = openInbox();
    let counter = 0;
    const make = (): string => `session-${++counter}`;

    const first = inbox.getOrCreateSession('T1', 'C123', make);
    expect(first).toEqual({ sessionId: 'session-1', isNew: true });

    const second = inbox.getOrCreateSession('T1', 'C123', make);
    expect(second).toEqual({ sessionId: 'session-1', isNew: false });

    const other = inbox.getOrCreateSession('T2', 'C123', make);
    expect(other).toEqual({ sessionId: 'session-2', isNew: true });
  });

  it('keeps the thread -> session route across a restart', () => {
    const first = openInbox();
    const created = first.getOrCreateSession('T-persist', 'C123', () => 'uuid-abc');
    expect(created.isNew).toBe(true);
    first.close();

    const second = openInbox();
    expect(second.getOrCreateSession('T-persist', 'C123', () => 'uuid-other')).toEqual({
      sessionId: 'uuid-abc',
      isNew: false,
    });
  });

  it('touchSession advances last_active_at', async () => {
    const inbox = openInbox();
    inbox.getOrCreateSession('T-touch', 'C123', () => 'uuid-1');
    const before = inbox.getSession('T-touch');
    await new Promise((resolve) => setTimeout(resolve, 5));
    inbox.touchSession('T-touch');
    const after = inbox.getSession('T-touch');

    expect(before).not.toBeNull();
    expect(after).not.toBeNull();
    expect(new Date(after?.last_active_at ?? 0).getTime()).toBeGreaterThanOrEqual(
      new Date(before?.last_active_at ?? 0).getTime(),
    );
    expect(after?.created_at).toBe(before?.created_at);
    expect(inbox.getSession('nope')).toBeNull();
  });

  it('allows a single run per thread and releases the lock', () => {
    const inbox = openInbox();
    expect(inbox.tryLockThread('T-lock')).toBe(true);
    expect(inbox.tryLockThread('T-lock')).toBe(false);
    // A different thread is unaffected.
    expect(inbox.tryLockThread('T-other')).toBe(true);

    inbox.unlockThread('T-lock');
    expect(inbox.tryLockThread('T-lock')).toBe(true);
    // Unlocking twice is harmless.
    inbox.unlockThread('T-lock');
    inbox.unlockThread('T-lock');
    expect(inbox.tryLockThread('T-lock')).toBe(true);
  });

  it('holds the thread lock across process instances (lock lives in the db)', () => {
    const first = openInbox();
    expect(first.tryLockThread('T-shared')).toBe(true);
    first.close();

    const second = openInbox();
    expect(second.tryLockThread('T-shared')).toBe(false);
  });

  it('stores dm and action messages with a null thread', () => {
    const inbox = openInbox();
    expect(inbox.enqueue(message({ dedupeKey: 'Ev-dm', kind: 'dm', threadId: null }))).toBe(true);
    const row = inbox.nextQueued();
    expect(row?.kind).toBe('dm');
    expect(row?.thread_id).toBeNull();
  });

  describe('thread ownership (multi-agent channels)', () => {
    it('owns a thread whose root was a mention addressed to this agent', () => {
      const inbox = openInbox();
      inbox.enqueue({
        dedupeKey: '1000.1',
        channelId: 'C1',
        threadId: null,
        userId: 'U1',
        text: 'hey @leo',
        kind: 'mention',
      });
      expect(inbox.threadWasAddressed('1000.1')).toBe(true);
    });

    it('does not own a thread it only ever saw bare replies in', () => {
      const inbox = openInbox();
      inbox.enqueue({
        dedupeKey: '2000.9',
        channelId: 'C1',
        threadId: '2000.1',
        userId: 'U1',
        text: 'reply in a foreign thread',
        kind: 'thread_reply',
      });
      expect(inbox.threadWasAddressed('2000.1')).toBe(false);
    });

    it('owns a thread after being mentioned inside it', () => {
      const inbox = openInbox();
      inbox.enqueue({
        dedupeKey: '3000.5',
        channelId: 'C1',
        threadId: '3000.1',
        userId: 'U1',
        text: 'come here @leo',
        kind: 'mention',
      });
      expect(inbox.threadWasAddressed('3000.1')).toBe(true);
    });
  });

  describe('deferred state (rev. 2 §13)', () => {
    it('defers a claimed message and releases it once deferred_until has passed', () => {
      const inbox = openInbox();
      inbox.enqueue(message({ dedupeKey: 'Ev-defer' }));
      inbox.nextQueued();

      const releaseAt = new Date(Date.now() + 1000);
      inbox.deferUntil('Ev-defer', releaseAt);

      // Not eligible yet: releaseDeferred with "now" before releaseAt is a no-op.
      expect(inbox.releaseDeferred(new Date(releaseAt.getTime() - 500))).toBe(0);
      expect(inbox.nextQueued()).toBeNull();

      // Eligible once "now" reaches releaseAt.
      expect(inbox.releaseDeferred(releaseAt)).toBe(1);
      const row = inbox.nextQueued();
      expect(row?.id).toBe('Ev-defer');
      expect(row?.state).toBe('processing');
    });

    it('deferQueued parks every currently queued message, preserving order on release (phase 8)', () => {
      const inbox = openInbox();
      inbox.enqueue(message({ dedupeKey: 'Ev-processing' }));
      inbox.enqueue(message({ dedupeKey: 'Ev-2' }));
      // A message already `processing` (claimed by another turn) must be
      // untouched: `deferQueued` only ever targets `queued` rows.
      const claimed = inbox.nextQueued();
      expect(claimed?.id).toBe('Ev-processing');

      const resumeAt = new Date(Date.now() + 60_000);
      expect(inbox.deferQueued(resumeAt)).toBe(1);
      expect(inbox.getState('Ev-2')).toBe('deferred');
      expect(inbox.getState('Ev-processing')).toBe('processing');
      expect(inbox.nextQueued()).toBeNull();

      expect(inbox.releaseDeferred(resumeAt)).toBe(1);
      const released = inbox.nextQueued();
      expect(released?.id).toBe('Ev-2');
    });

    it('migrates a pre-existing database (old CHECK, no deferred_until) in place', async () => {
      // Simulate a database created before this migration: build the schema
      // exactly as it looked pre-migration, insert a row, then reopen it
      // through Inbox and confirm the deferred state now works.
      const { DatabaseSync } = await import('node:sqlite');
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE messages (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE sessions (
          thread_id      TEXT PRIMARY KEY,
          channel_id     TEXT NOT NULL,
          session_id     TEXT NOT NULL,
          created_at     TEXT NOT NULL,
          last_active_at TEXT NOT NULL
        );
        CREATE TABLE locks (
          thread_id   TEXT PRIMARY KEY,
          acquired_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare(
          `INSERT INTO messages (id, channel_id, thread_id, user_id, text, kind, state, created_at, updated_at)
           VALUES ('Ev-legacy', 'C1', NULL, 'U1', 'hi', 'dm', 'queued', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z')`,
        )
        .run();
      legacy.close();

      const migrated = openInbox();
      // The pre-existing row survived the rebuild.
      expect(migrated.nextQueued()?.id).toBe('Ev-legacy');
      // And the new state is now usable on this same file.
      expect(migrated.enqueue(message({ dedupeKey: 'Ev-post-migration' }))).toBe(true);
      const claimed = migrated.nextQueued();
      expect(claimed?.id).toBe('Ev-post-migration');
      migrated.deferUntil(claimed?.id ?? '', new Date(Date.now() - 1));
      expect(migrated.releaseDeferred()).toBe(1);
      // The 'kind' CHECK was widened too (phase 5, ADR-0005): a fresh insert
      // this same double-migration produced can take kind='ambient'.
      expect(migrated.enqueue(message({ dedupeKey: 'Ev-ambient', kind: 'ambient' }))).toBe(true);
    });

    it('running the migration twice (two Inbox opens) is a no-op', () => {
      const first = openInbox();
      first.enqueue(message({ dedupeKey: 'Ev-idempotent' }));
      first.close();

      const second = openInbox();
      expect(second.nextQueued()?.id).toBe('Ev-idempotent');
    });
  });

  describe("'ambient' kind CHECK migration (phase 5, ADR-0005)", () => {
    it("accepts kind='ambient' on a fresh database", () => {
      const inbox = openInbox();
      expect(inbox.enqueue(message({ dedupeKey: 'Ev-ambient-fresh', kind: 'ambient' }))).toBe(true);
      expect(inbox.nextQueued()?.kind).toBe('ambient');
    });

    it('migrates a phase-3-shaped database (deferred_until present, kind CHECK still without ambient) in place', async () => {
      // Simulate the database as it looked right before this feature: the
      // rev. 2 §13 deferred-state migration has already run (deferred_until
      // exists), but 'ambient' is not yet in the 'kind' CHECK. This is the
      // realistic starting point for every currently-deployed agent.
      const { DatabaseSync } = await import('node:sqlite');
      const phase3 = new DatabaseSync(dbPath);
      phase3.exec(`
        CREATE TABLE messages (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed', 'deferred')),
          deferred_until TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE sessions (
          thread_id      TEXT PRIMARY KEY,
          channel_id     TEXT NOT NULL,
          session_id     TEXT NOT NULL,
          created_at     TEXT NOT NULL,
          last_active_at TEXT NOT NULL
        );
        CREATE TABLE locks (
          thread_id   TEXT PRIMARY KEY,
          acquired_at TEXT NOT NULL
        );
      `);
      phase3
        .prepare(
          `INSERT INTO messages (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, created_at, updated_at)
           VALUES ('Ev-phase3', 'C1', NULL, 'U1', 'hi', 'dm', 'queued', NULL, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
        )
        .run();
      phase3.close();

      const migrated = openInbox();
      // The pre-existing row survived the rebuild.
      expect(migrated.nextQueued()?.id).toBe('Ev-phase3');
      // 'ambient' is now accepted on this same file.
      expect(migrated.enqueue(message({ dedupeKey: 'Ev-phase3-ambient', kind: 'ambient' }))).toBe(
        true,
      );
      expect(migrated.nextQueued()?.kind).toBe('ambient');
    });
  });

  describe('mentions column (phase 5, volet CTO §2)', () => {
    it('stores the ordered mention list and reads it back', () => {
      const inbox = openInbox();
      inbox.enqueue(message({ dedupeKey: 'Ev-mentions', mentions: ['U0LEO', 'U0ABED', 'U0LEO'] }));
      // Order and duplicates are preserved: "who was addressed FIRST" is the
      // question this column exists to answer.
      expect(inbox.getMentions('Ev-mentions')).toEqual(['U0LEO', 'U0ABED', 'U0LEO']);
    });

    it('tells "mentioned nobody" ([]) apart from "unknown" (null)', () => {
      const inbox = openInbox();
      inbox.enqueue(message({ dedupeKey: 'Ev-empty', mentions: [] }));
      inbox.enqueue(message({ dedupeKey: 'Ev-absent' }));
      expect(inbox.getMentions('Ev-empty')).toEqual([]);
      expect(inbox.getMentions('Ev-absent')).toBeNull();
      expect(inbox.getMentions('Ev-never-seen')).toBeNull();
    });

    it('survives a close/reopen, which is the point of a column', () => {
      const first = openInbox();
      first.enqueue(message({ dedupeKey: 'Ev-durable', mentions: ['U0ABED'] }));
      first.close();
      expect(openInbox().getMentions('Ev-durable')).toEqual(['U0ABED']);
    });

    it('migrates a phase-5-shaped database (ambient CHECK present, no mentions column) in place', async () => {
      // The realistic starting point after ADR-0005 shipped: every migration
      // so far has run, `mentions` does not exist yet.
      const { DatabaseSync } = await import('node:sqlite');
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE messages (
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
        CREATE TABLE sessions (
          thread_id      TEXT PRIMARY KEY,
          channel_id     TEXT NOT NULL,
          session_id     TEXT NOT NULL,
          created_at     TEXT NOT NULL,
          last_active_at TEXT NOT NULL
        );
        CREATE TABLE locks (
          thread_id   TEXT PRIMARY KEY,
          acquired_at TEXT NOT NULL
        );
      `);
      legacy
        .prepare(
          `INSERT INTO messages (id, channel_id, thread_id, user_id, text, kind, state, deferred_until, created_at, updated_at)
           VALUES ('Ev-legacy', 'C1', NULL, 'U1', 'hi', 'mention', 'queued', NULL, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
        )
        .run();
      legacy.close();

      const migrated = openInbox();
      // The row survived, and reads as "unknown" rather than "nobody" — it
      // genuinely carries no evidence either way.
      expect(migrated.getMentions('Ev-legacy')).toBeNull();
      expect(migrated.enqueue(message({ dedupeKey: 'Ev-after', mentions: ['U0LEO'] }))).toBe(true);
      expect(migrated.getMentions('Ev-after')).toEqual(['U0LEO']);
      expect(migrated.nextQueued()?.id).toBe('Ev-legacy');
    });

    it('migrates a PHASE-1-shaped database (no deferred_until, no ambient, no mentions) through all three', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const phase1 = new DatabaseSync(dbPath);
      phase1.exec(`
        CREATE TABLE messages (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      phase1
        .prepare(
          `INSERT INTO messages (id, channel_id, thread_id, user_id, text, kind, state, created_at, updated_at)
           VALUES ('Ev-p1', 'C1', NULL, 'U1', 'hi', 'dm', 'queued', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
        )
        .run();
      phase1.close();

      const migrated = openInbox();
      expect(migrated.getMentions('Ev-p1')).toBeNull();
      expect(
        migrated.enqueue(
          message({ dedupeKey: 'Ev-p1-ambient', kind: 'ambient', mentions: ['U0LEO'] }),
        ),
      ).toBe(true);
      expect(migrated.getMentions('Ev-p1-ambient')).toEqual(['U0LEO']);
      expect(migrated.nextQueued()?.id).toBe('Ev-p1');
    });

    it('running the mentions migration twice (two opens) is a no-op', () => {
      const first = openInbox();
      first.enqueue(message({ dedupeKey: 'Ev-twice', mentions: ['U0LEO'] }));
      first.close();
      const second = openInbox();
      second.close();
      expect(openInbox().getMentions('Ev-twice')).toEqual(['U0LEO']);
    });
  });

  describe('peer exchange counter (phase 5, volet CTO §3)', () => {
    it('counts from zero, increments, and forgets on reset', () => {
      const inbox = openInbox();
      expect(inbox.peerExchangeCount('T1')).toBe(0);
      expect(inbox.bumpPeerExchange('T1')).toBe(1);
      expect(inbox.bumpPeerExchange('T1')).toBe(2);
      expect(inbox.peerExchangeCount('T1')).toBe(2);
      inbox.resetPeerExchange('T1');
      expect(inbox.peerExchangeCount('T1')).toBe(0);
    });

    it('keeps one counter per thread key', () => {
      const inbox = openInbox();
      inbox.bumpPeerExchange('T1');
      inbox.bumpPeerExchange('T1');
      inbox.bumpPeerExchange('T2');
      expect(inbox.peerExchangeCount('T1')).toBe(2);
      expect(inbox.peerExchangeCount('T2')).toBe(1);
    });

    it('is durable across restarts — a loop must not be forgotten by rebooting', () => {
      const first = openInbox();
      first.bumpPeerExchange('T-durable');
      first.bumpPeerExchange('T-durable');
      first.close();
      expect(openInbox().peerExchangeCount('T-durable')).toBe(2);
    });

    it('appears on a legacy database with no migration of its own', async () => {
      const { DatabaseSync } = await import('node:sqlite');
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE messages (
          id         TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          thread_id  TEXT,
          user_id    TEXT NOT NULL,
          text       TEXT NOT NULL,
          kind       TEXT NOT NULL CHECK (kind IN ('mention', 'dm', 'thread_reply', 'action')),
          state      TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'done', 'failed')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      legacy.close();
      const migrated = openInbox();
      expect(migrated.bumpPeerExchange('T-legacy')).toBe(1);
    });

    /**
     * Findings review §2: with only the INBOUND half counted (the old
     * behaviour), a two-agent ping-pong ran to ~2x `peer_exchange_limit`
     * before either side's own counter hit the limit, because each agent
     * only advanced its counter on every OTHER message in the thread. The
     * fix counts both halves: the inbound peer-triggered message
     * (`passesPeerGates` step 4) AND this agent's own reply posted in
     * response to it (`runTurn`, right after `inbox.complete`).
     *
     * This directly exercises TWO REAL `Inbox` databases (one per agent, no
     * shared storage — one writer per file, as the finding requires) and
     * replays the exact bump sequence the runtime produces for a real
     * ping-pong, with zero `claude` session spent: the counting model is
     * pure arithmetic on top of `bumpPeerExchange`, so there is nothing here
     * that needs a session to prove.
     */
    it('counting both the inbound peer turn and the reply keeps a ping-pong near the limit, not 2x', () => {
      const aDir = openInbox();
      const bInbox = new Inbox(join(dir, 'inbox-b.sqlite'));
      open.push(bInbox);
      const threadKey = 'T-pingpong';
      const limit = 4;

      // Round-trip: A receives a peer (B) message and replies; B receives a
      // peer (A) message and replies. Each side bumps its OWN inbox TWICE per
      // round (findings review §2 model): once for the inbound peer turn,
      // once for its own peer-triggered reply.
      let round = 0;
      let aCount = 0;
      let bCount = 0;
      while (aCount < limit && bCount < limit) {
        round += 1;
        // A is triggered by B's previous message (or the human's first one).
        aDir.bumpPeerExchange(threadKey); // inbound
        aCount = aDir.bumpPeerExchange(threadKey); // A's own reply, peer-triggered
        if (aCount >= limit) break;
        bInbox.bumpPeerExchange(threadKey); // inbound (A's reply reached B)
        bCount = bInbox.bumpPeerExchange(threadKey); // B's own reply, peer-triggered
      }

      // The pair stopped within one round of `limit` TOTAL exchanged
      // messages, not `2 * limit`: each side's counter, which is what
      // `passesPeerGates` compares against `limit`, reaches it within a
      // single round-trip of the other's.
      expect(Math.max(aCount, bCount)).toBeGreaterThanOrEqual(limit);
      expect(Math.min(aCount, bCount)).toBeGreaterThanOrEqual(limit - 2);
      expect(round).toBeLessThan(limit); // NOT ~2x: old behaviour needed ~`limit` rounds per side.
    });
  });

  describe('getMessageUserId (findings review §4)', () => {
    it("returns a message's author, or null for an unknown id", () => {
      const inbox = openInbox();
      inbox.enqueue(message({ dedupeKey: 'Ev-author', userId: 'U-root-author' }));
      expect(inbox.getMessageUserId('Ev-author')).toBe('U-root-author');
      expect(inbox.getMessageUserId('Ev-unknown')).toBeNull();
    });
  });
});
