/**
 * Native collaboration between agents (phase 5, volet CTO §§2-4).
 *
 * Two decisions live here, and both are PURE FUNCTIONS on purpose: they run on
 * every inbound message, before anything is enqueued, and a decision that
 * needed a `claude` session would cost money to answer a question that is
 * fully determined by the text and the database. Nothing here judges; it
 * counts and compares ids.
 *
 * - {@link decideResponder} — "several agents are in this thread; is this one
 *   mine to answer?" (the *designated responder* rule).
 * - {@link peerThreadKey} + the counter the host keeps in
 *   `Inbox.bumpPeerExchange` — "have we been talking to each other long
 *   enough that a human must come back?" (the *anti-loop guard*).
 *
 * A peer is a colleague, never an authority: everything decided here happens
 * AFTER `shouldDeliverInboundMessage` has checked `allow_users`, and a peer's
 * text is still fenced as untrusted content before it reaches a model.
 */

import type { InboundMessage } from '@aziz/core';

/**
 * Slack `metadata.event_type` marker used on an approval-request notice
 * (phase 5, volet CTO §1). Set by `notifyApproval` on the outbound
 * `chat.postMessage` call and read back on the inbound event as
 * `InboundMessage.metadataEventType`.
 *
 * A STRUCTURED marker, not a text prefix: a human typing the literal words
 * "Approbation demandée : …" produces no Slack message metadata and so can
 * never collide with this check, unlike the text-prefix match it replaces.
 */
export const APPROVAL_NOTICE_EVENT_TYPE = 'aziz_approval';

/** Whether `message` is host-plumbing (an approval notice), not a real message. */
export function isApprovalNotice(message: InboundMessage): boolean {
  return message.metadataEventType === APPROVAL_NOTICE_EVENT_TYPE;
}

/** One entry of `slack.peer_agents`. */
export interface PeerAgent {
  readonly name: string;
  readonly user_id: string;
}

/** Everything {@link decideResponder} is allowed to look at. */
export interface ResponderInput {
  /** The inbound message's kind. Only `mention`/`thread_reply` are arbitrated. */
  readonly kind: InboundMessage['kind'];
  /** Ordered mentions of THIS message (raw-text order), or `undefined`. */
  readonly mentions: readonly string[] | undefined;
  /**
   * Ordered mentions of the thread's ROOT message, as recorded in the inbox,
   * or `null` when the root is unknown (never enqueued, or predates the
   * column).
   */
  readonly rootMentions: readonly string[] | null;
  /** Slack ids of the declared peers. */
  readonly peerUserIds: readonly string[];
  /**
   * This agent's own Slack id when the adapter can report it, `undefined`
   * otherwise (chat mode, or a channel adapter with no notion of self id).
   */
  readonly selfUserId: string | undefined;
  /** `Inbox.threadWasAddressed(threadId)` — does this agent own the thread? */
  readonly threadWasAddressed: boolean;
}

/**
 * Why the agent answers, or stays quiet. Journaled verbatim, so every
 * decision can be replayed from the audit trail alone.
 *
 * - `not_arbitrated` — the rule does not apply (wrong kind, or no peer
 *   declared): nothing changes from the pre-peer behaviour.
 * - `mentioned` / `not_mentioned` — a subset of agents was named in THIS
 *   message; only they answer.
 * - `primary` / `not_primary` — nobody was named here, so the thread's root
 *   message decides: its FIRST mentioned agent owns the thread.
 * - `fallback_owner` — the root is unreadable, but this agent was addressed in
 *   this thread at some point, so it answers.
 * - `fallback_degraded` — nothing is computable at all. Documented degraded
 *   mode: the agent ANSWERS. A silent agent looks broken to the humans, and
 *   two agents answering is a nuisance where none answering is a failure.
 */
export type ResponderReason =
  | 'not_arbitrated'
  | 'mentioned'
  | 'not_mentioned'
  | 'primary'
  | 'not_primary'
  | 'fallback_owner'
  | 'fallback_degraded';

export interface ResponderDecision {
  readonly respond: boolean;
  readonly reason: ResponderReason;
  /** The agent id the root message designated, when one was computable. */
  readonly primary?: string | undefined;
}

/**
 * Decide whether THIS agent should answer a human message in a thread where
 * colleagues are also listening.
 *
 * The rule, in order:
 *
 * 1. Only `mention` and `thread_reply` are arbitrated, and only when at least
 *    one peer is declared. A DM has one recipient by construction; an
 *    `ambient` message is judged by `ambientTurn`'s own gates; an `action` is
 *    an answer to a running turn.
 * 2. **A named subset wins.** If the message names any agent — this one or a
 *    peer — then only the named ones answer. This is the case that matters in
 *    practice: `@leo peux-tu regarder avec @abedaziz` must not produce two
 *    independent answers to the same request.
 * 3. **Otherwise the root decides.** A bare reply in a shared thread belongs
 *    to the agent the thread was opened for: the FIRST agent id mentioned in
 *    the root message. `mentions` is stored in raw-text order precisely so
 *    "first" is a fact and not an interpretation.
 * 4. **Otherwise, fall back** (see {@link ResponderReason}).
 *
 * ## Self identity, and what happens without it
 *
 * `selfUserId` is known when the channel adapter reports it (Slack does, via
 * `auth.test`). Without it the rule still runs, on two substitutions that are
 * both conservative and deterministic:
 *
 * - "am I mentioned?" becomes `kind === 'mention'` — Slack only ever delivers
 *   an `app_mention` to the bot that was actually mentioned, so this is exact
 *   for Slack, not an approximation;
 * - "am I the root's primary?" cannot be decided against an id we do not know,
 *   so thread ownership (`threadWasAddressed`) answers it instead, and only a
 *   root that names a PEER first — with this agent never addressed in the
 *   thread — defers.
 */
export function decideResponder(input: ResponderInput): ResponderDecision {
  const { kind, peerUserIds, selfUserId, threadWasAddressed } = input;
  if (peerUserIds.length === 0 || (kind !== 'mention' && kind !== 'thread_reply')) {
    return { respond: true, reason: 'not_arbitrated' };
  }

  const mentions = input.mentions ?? [];
  const peers = new Set(peerUserIds);
  const iAmMentioned =
    selfUserId === undefined ? kind === 'mention' : mentions.includes(selfUserId);
  const aPeerIsMentioned = mentions.some((id) => peers.has(id));

  // 2 — a subset of agents was named.
  if (iAmMentioned || aPeerIsMentioned) {
    return iAmMentioned
      ? { respond: true, reason: 'mentioned' }
      : { respond: false, reason: 'not_mentioned' };
  }

  // 3 — nobody was named here: the root message designates the primary.
  const rootMentions = input.rootMentions;
  if (rootMentions !== null) {
    const primary = rootMentions.find(
      (id) => peers.has(id) || (selfUserId !== undefined && id === selfUserId),
    );
    if (primary !== undefined) {
      if (selfUserId !== undefined) {
        return primary === selfUserId
          ? { respond: true, reason: 'primary', primary }
          : { respond: false, reason: 'not_primary', primary };
      }
      // Self id unknown: `primary` is necessarily a peer id (it is the only
      // kind of agent id we can recognize). Owning the thread outranks it —
      // being addressed at the root is the stronger claim, and it is the only
      // one this agent can prove about itself.
      return threadWasAddressed
        ? { respond: true, reason: 'fallback_owner', primary }
        : { respond: false, reason: 'not_primary', primary };
    }
  }

  // 4 — nothing computable.
  return threadWasAddressed
    ? { respond: true, reason: 'fallback_owner' }
    : { respond: true, reason: 'fallback_degraded' };
}

/**
 * The key the anti-loop counter is kept under: the thread when there is one,
 * the message itself otherwise (a root message IS its own thread).
 */
export function peerThreadKey(threadId: string | null | undefined, messageId: string): string {
  return threadId ?? messageId;
}

/** Whether `userId` is one of the declared peers. */
export function isPeerUser(userId: string, peers: readonly PeerAgent[]): boolean {
  return peers.some((peer) => peer.user_id === userId);
}

/** The declared peer with this Slack id, or `undefined`. */
export function peerByUserId(userId: string, peers: readonly PeerAgent[]): PeerAgent | undefined {
  return peers.find((peer) => peer.user_id === userId);
}

/**
 * The first `allow_users` id that is NOT a declared peer, i.e. the human an
 * approval must be sent to (phase 5, volet CTO §4).
 *
 * `undefined` when the allow-list is empty or holds nothing but bots — the
 * caller then falls back to posting in the channel, which is where approvals
 * went before this existed.
 */
export function firstHumanApprover(
  allowUsers: readonly string[],
  peers: readonly PeerAgent[],
): string | undefined {
  return allowUsers.find((id) => !isPeerUser(id, peers));
}

/**
 * Ids that are declared as peers AND still listed in `allow_users`
 * (phase 5, volet CTO §1).
 *
 * `allow_users` is conceptually humans-only again, but a bot id there is what
 * makes a colleague audible at all today, so this is a WARNING and never a
 * removal: the host journals `peers.legacy_allow_users` at startup and keeps
 * delivering. Deciding an operator's allow-list for him, silently, at boot,
 * is not a migration — it is a change of behaviour nobody asked for.
 */
export function legacyPeerAllowUsers(
  allowUsers: readonly string[],
  peers: readonly PeerAgent[],
): string[] {
  return allowUsers.filter((id) => isPeerUser(id, peers));
}
