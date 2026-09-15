/**
 * The queue's pure decisions (ADR-0019 §3, moved out of `runtime.ts`
 * unchanged): which lane a row runs in, which tier a turn gets, and the walk
 * that claims rows up to `max_concurrent_sessions` while a thread is locked
 * and a lane busy (incidents 2026-09-07 #2 and 2026-09-14).
 */

import { type AgentConfig } from '@aziz/core';

import { AUTONOMY_CHANNEL } from '../autonomy.js';
import type { Inbox } from '../inbox.js';
import type { InboxRow } from '../protocol.js';

/**
 * Whether `row` is a real CONVERSATION trigger (a human's or a peer's
 * mention/dm/thread_reply) rather than the host's own self-assigned work
 * (autonomy/playbook), which {@link AgentRuntime.enqueueSystem} always
 * enqueues as `userId: 'system'` on {@link AUTONOMY_CHANNEL} (plan point 3,
 * docs/plans/agents-behavior.md volet 2). An `'ambient'` row never reaches
 * {@link AgentRuntime.runTurn} at all — see {@link AgentRuntime.ambientTurn} —
 * so this check is what {@link AgentRuntime.runTurn} needs to separate its two
 * tier-routing paths.
 */
export function isConversationRow(row: Pick<InboxRow, 'channel_id' | 'user_id'>): boolean {
  return !(row.user_id === 'system' && row.channel_id === AUTONOMY_CHANNEL);
}

/**
 * Which model tier a turn runs at, per its nature (plan point 3): a
 * conversation trigger uses `tier_conversation` (default `'standard'` when
 * unset), while an autonomy/playbook turn keeps the profile's own `tier` — a
 * small-talk exchange must not spend the same tier as a real task by default.
 * The nightly retro is unaffected: it never calls this (`retroNow` hardcodes
 * `tier: 'fast'`).
 */
export function turnTier(config: AgentConfig, isConversationTurn: boolean): AgentConfig['tier'] {
  return isConversationTurn ? (config.tier_conversation ?? 'standard') : config.tier;
}

/** Which lane a queued row spends (incident 2026-09-07, #2). */
export type SessionLane = 'task' | 'conversation';

/**
 * `task` for the host's own self-assigned work (autonomy/playbook, always on
 * {@link AUTONOMY_CHANNEL}); `conversation` for everything a human or a peer
 * triggered (mention/dm/thread_reply) AND for an `'ambient'` row (it is
 * nobody's task, and judging/answering it is conversational work). Thin
 * wrapper over {@link isConversationRow} so `drainQueue` has a name for the
 * business rule it enforces: AT MOST ONE turn per lane runs at a time,
 * regardless of how high `max_concurrent_sessions` is configured -- that
 * number only bounds the TOTAL; this is what stops it from ever meaning "two
 * tasks" or "two human conversations" running over each other.
 */
export function sessionLaneOf(row: Pick<InboxRow, 'channel_id' | 'user_id'>): SessionLane {
  return isConversationRow(row) ? 'conversation' : 'task';
}

/**
 * A snapshot of "can this message be taken right now?", taken at the instant
 * the message arrived. See `AgentRuntime.sampleSaturation`.
 */
export interface SaturationSample {
  lane: SessionLane;
  /** Every lane this message could run in was already busy on arrival. */
  saturated: boolean;
  /** What was busy, for the notice the human reads. */
  busy: string;
}

/**
 * Walk the inbox until it is empty, running up to `maxConcurrent` turns at a
 * time (default 1 -- the original, fully sequential behaviour every existing
 * caller still gets for free).
 *
 * A message whose thread is already locked by another turn, OR whose LANE
 * ({@link sessionLaneOf}) already has a turn running, is set aside and
 * requeued at the end rather than ending the drain: one busy thread (or one
 * busy lane) must not freeze the other threads' messages behind it. Deferred
 * messages stay claimed (`processing`) for the duration of the walk — that is
 * what keeps the loop from handing the same row back for ever — and are
 * returned to `queued` on the way out, including when a turn throws. A crash
 * in between is covered by {@link Inbox.recoverOrphans}, which requeues
 * everything left in `processing`.
 *
 * Extracted from {@link AgentRuntime} so the queue semantics can be tested
 * against a real {@link Inbox} without spending a `claude` session.
 */
export async function drainQueue(
  inbox: Inbox,
  runTurn: (row: InboxRow, threadId: string) => Promise<void>,
  maxConcurrent = 1,
  stopClaiming: () => boolean = () => false,
): Promise<void> {
  const cap = Math.max(1, maxConcurrent);
  let deferred: string[] = [];
  const active = new Map<string, Promise<void>>();
  const laneCounts: Record<SessionLane, number> = { task: 0, conversation: 0 };
  // Incident 2026-09-14: a row set aside because its thread was locked or its
  // lane busy used to stay `processing` until the END of the walk. With
  // `max_concurrent_sessions: 2` the spare slot swept the whole queue into
  // `deferred` while the first turn ran, `nextQueued()` then found nothing,
  // and the walk ended after ONE turn with everything else requeued -- to be
  // picked up only by the next inbound message, one row per arrival. Both
  // hosts sat on a dozen queued messages, and the human's mentions with them,
  // while their lanes were idle. A turn ending is exactly when a set-aside
  // row may have become claimable, so that is when the pile is handed back.
  let turnsSettled = 0;
  const retryDeferred = (): void => {
    if (turnsSettled === 0 || deferred.length === 0) {
      return;
    }
    turnsSettled = 0;
    const retry = deferred;
    deferred = [];
    for (const id of retry) {
      inbox.requeue(id);
    }
  };

  /** Claim and start at most one more row. `false` = nothing more to try right now. */
  const startNext = (): boolean => {
    if (active.size >= cap) {
      return false;
    }
    // Shutting down: the turn in flight is being interrupted, and claiming
    // the next row would start a session the host is about to kill too --
    // the walk would then only end when the queue did. The queue is durable,
    // so what is left is executed by the next host.
    if (stopClaiming()) {
      return false;
    }
    const row = inbox.nextQueued();
    if (row === null) {
      return false;
    }
    const threadId = row.thread_id ?? row.id;
    const lane = sessionLaneOf(row);
    if (laneCounts[lane] >= 1 || !inbox.tryLockThread(threadId)) {
      deferred.push(row.id);
      return true; // there may be more claimable rows behind this one
    }
    laneCounts[lane] += 1;
    const settled = runTurn(row, threadId)
      .catch(() => undefined)
      .finally(() => {
        inbox.unlockThread(threadId);
        laneCounts[lane] -= 1;
        active.delete(threadId);
        turnsSettled += 1;
      });
    active.set(threadId, settled);
    return true;
  };

  try {
    for (;;) {
      retryDeferred();
      while (startNext()) {
        // keep claiming until capacity, a lane conflict, or the queue is empty
      }
      if (active.size === 0) {
        return;
      }
      if (active.size < cap) {
        // Spare capacity: a NEW row (a human mention arriving mid-task, most
        // pointedly — incident 2026-09-07, #2) could be enqueued by another
        // caller at any moment while this loop is otherwise idle. Blocking
        // on `Promise.race(active.values())` alone would not notice it until
        // whatever is currently running happens to finish, which defeats the
        // entire point of concurrency when that turn is a long one. Racing a
        // short poll tick alongside it keeps the loop responsive without any
        // extra cross-module wakeup plumbing.
        await Promise.race([...active.values(), pollTick()]);
      } else {
        await Promise.race(active.values());
      }
    }
  } finally {
    for (const id of deferred) {
      inbox.requeue(id);
    }
  }
}

/** How often {@link drainQueue} re-checks the queue while it has spare capacity. */
const DRAIN_POLL_MS = 100;

function pollTick(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, DRAIN_POLL_MS);
    timer.unref();
  });
}
