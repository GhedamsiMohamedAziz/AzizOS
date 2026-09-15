/**
 * Slack channel adapter (phase 1, lot E).
 *
 * `SlackChannelPort` implements the frozen {@link ChannelPort} contract
 * (`packages/core/src/interfaces.ts`) on top of `@slack/bolt`'s Socket Mode
 * transport. The wire-level translation from a raw Slack payload to a
 * normalized {@link InboundMessage} is factored out into
 * {@link translateSlackEvent}, a pure function with no dependency on Bolt,
 * the network, or class state, so it can be exercised directly against real
 * payloads copied from Slack's official docs (see `slack-translate.test.ts`).
 *
 * No mocks: the only untested path here is the live Socket Mode connection
 * itself (`connect()`/`disconnect()`/`post()`/`react()`/`setStatus()`), which
 * requires real `xoxb-`/`xapp-` tokens and is exercised by a gated
 * integration suite once those tokens exist (phase-1 spec, "Demandes à
 * l'humain" #1).
 */

import { App } from '@slack/bolt';

import {
  createOplog,
  type ChannelPort,
  type InboundMessage,
  type OutboundMessage,
} from '@aziz/core';

/**
 * Kinds of inbound triggers this port can be configured to listen for.
 *
 * REVISION (2026-09-05, ADR-0005) — `'ambient'` added: a plain, unaddressed
 * channel message (no mention of anyone, not a thread reply, not the bot
 * itself). Opt-in, additive to the frozen `InboundMessage.kind` contract.
 */
export type SlackListenKind = 'mention' | 'dm' | 'thread_reply' | 'ambient';

/** Slack's `<@U0123ABC>` user-mention token, anywhere in a message's text. */
const USER_MENTION_RE = /<@[A-Z0-9]+>/i;

/**
 * The same token, capturing the id and global so every occurrence is found.
 *
 * Slack renders a mention as `<@U0123ABC>`, and a mention with a display-name
 * hint as `<@U0123ABC|aziz>`; both forms carry the id first, so the capture
 * stops at `|` or `>`.
 */
const USER_MENTION_CAPTURE_RE = /<@([A-Z0-9]+)(?:\|[^>]*)?>/gi;

/**
 * Every user id mentioned in `text`, in the order they appear, duplicates
 * included (phase 5, volet CTO §2).
 *
 * MUST be called on the RAW event text, before {@link stripLeadingMention}:
 * stripping is what destroys the addressee information this list exists to
 * preserve. Ids are upper-cased because Slack's own ids are, and the regex is
 * case-insensitive only out of tolerance for hand-written fixtures.
 */
export function extractMentions(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(USER_MENTION_CAPTURE_RE)) {
    const id = match[1];
    if (id !== undefined) found.push(id.toUpperCase());
  }
  return found;
}

export interface SlackChannelPortOptions {
  /** Bot token (`xoxb-...`). */
  botToken: string;
  /** App-level token (`xapp-...`), used for the Socket Mode WebSocket handshake. */
  appToken: string;
  /** Slack user ids allowed to issue orders (mentions/DMs/thread replies). */
  allowUsers: string[];
  /**
   * Declared peer (colleague agent) Slack user ids (`slack.peer_agents`,
   * findings review §7): a functional, independent source of audibility, not
   * a duplicate of `allowUsers`. Before this, a peer was only heard when its
   * id ALSO happened to be listed in `allowUsers` — a legacy workaround the
   * host merely tolerated and warned about ({@link legacyPeerAllowUsers}).
   * Defaults to `[]` so every existing caller keeps its prior behaviour.
   */
  peerUsers?: string[] | undefined;
  /** Channel ids this port is scoped to. Empty means "no channel restriction". */
  channels: string[];
  /** Which inbound trigger kinds to translate; anything else is dropped. */
  listen: SlackListenKind[];
  /** Called (with the dedupe key) whenever a redelivered event is dropped. */
  onDuplicate?: ((key: string) => void) | undefined;
}

/** Narrows `unknown` to a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One message read back from Slack's `conversations.replies` (phase-6, plan
 * point 1: thread history at session start).
 */
export interface ThreadHistoryMessage {
  ts: string;
  /** `undefined` for a message with no human/bot `user` field. */
  userId: string | undefined;
  text: string;
}

/**
 * Pure parse of a `conversations.replies` response — the documented shape
 * `{ ok, messages: [...], has_more, response_metadata }`
 * (https://docs.slack.dev/reference/methods/conversations.replies) — so the
 * construction logic is exercised against a real recorded response without a
 * live connection. Anything that is not that shape yields `[]` rather than
 * throwing: a malformed response is "no history", not a crash.
 */
export function parseThreadHistoryReplies(raw: unknown): ThreadHistoryMessage[] {
  if (!isRecord(raw)) return [];
  const messages = raw['messages'];
  if (!Array.isArray(messages)) return [];
  return messages
    .filter(isRecord)
    .map((message) => ({
      ts: typeof message['ts'] === 'string' ? message['ts'] : '',
      userId: typeof message['user'] === 'string' ? message['user'] : undefined,
      text: typeof message['text'] === 'string' ? message['text'] : '',
    }))
    .filter((message) => message.ts.length > 0);
}

/**
 * Slack sends the same logical payload in two documented shapes:
 *
 * - The "Events API request body" shape (used directly by Bolt's
 *   `body` argument for event listeners): `{ type: 'event_callback',
 *   event_id, event, ... }` or, for interactive components, the
 *   `block_actions` payload itself (no extra wrapper).
 * - The raw "Socket Mode envelope" shape (shown in Slack's Socket Mode
 *   docs): `{ type: 'events_api' | 'interactive', payload: {...}, envelope_id,
 *   retry_attempt, retry_reason, ... }`, where `payload` is exactly one of
 *   the shapes above.
 *
 * `translateSlackEvent` accepts either, unwrapping the Socket Mode envelope
 * first so both real doc formats ("Slack Events API/Socket Mode") work as
 * fixtures.
 */
function unwrapSocketModeEnvelope(envelope: unknown): unknown {
  if (
    isRecord(envelope) &&
    (envelope.type === 'events_api' || envelope.type === 'interactive') &&
    isRecord(envelope.payload)
  ) {
    return envelope.payload;
  }
  return envelope;
}

function extractChannelId(source: Record<string, unknown>): string | undefined {
  const channel = source.channel;
  if (typeof channel === 'string') return channel;
  if (isRecord(channel) && typeof channel.id === 'string') return channel.id;
  return undefined;
}

/** Strips a leading `<@BOTID>` mention token (as sent for `app_mention`). */
function stripLeadingMention(text: string): string {
  return text.replace(/^(?:\s*<@[A-Z0-9]+>\s*)+/i, '').trim();
}

function extractActionValue(action: Record<string, unknown>): string {
  if (typeof action.value === 'string') return action.value;
  const selectedOption = action.selected_option;
  if (isRecord(selectedOption) && typeof selectedOption.value === 'string')
    return selectedOption.value;
  if (typeof action.selected_user === 'string') return action.selected_user;
  const selectedUsers = action.selected_users;
  if (Array.isArray(selectedUsers)) {
    return selectedUsers.filter((entry): entry is string => typeof entry === 'string').join(',');
  }
  if (typeof action.selected_date === 'string') return action.selected_date;
  if (typeof action.selected_time === 'string') return action.selected_time;
  return JSON.stringify(action);
}

function translateBlockAction(
  body: Record<string, unknown>,
): { dedupeKey: string; message: InboundMessage } | null {
  const actions = body.actions;
  if (!Array.isArray(actions) || actions.length === 0) return null;
  const action: unknown = (actions as unknown[])[0];
  if (
    !isRecord(action) ||
    typeof action.action_id !== 'string' ||
    typeof action.action_ts !== 'string'
  ) {
    return null;
  }
  if (typeof body.trigger_id !== 'string' || body.trigger_id === '') return null;
  if (!isRecord(body.user) || typeof body.user.id !== 'string') return null;

  const channelId = extractChannelId(body) ?? '';
  const message = isRecord(body.message) ? body.message : undefined;
  const container = isRecord(body.container) ? body.container : undefined;
  const messageId =
    (typeof message?.ts === 'string' ? message.ts : undefined) ??
    (typeof container?.message_ts === 'string' ? container.message_ts : undefined) ??
    action.action_ts;
  const threadId = typeof message?.thread_ts === 'string' ? message.thread_ts : undefined;

  return {
    dedupeKey: `${action.action_ts}:${body.trigger_id}`,
    message: {
      channelId,
      threadId,
      messageId,
      userId: body.user.id,
      text: '',
      kind: 'action',
      action: { actionId: action.action_id, value: extractActionValue(action) },
      raw: body,
    },
  };
}

function translateEventCallback(
  body: Record<string, unknown>,
  selfUserId: string,
  listen: readonly SlackListenKind[],
): { dedupeKey: string; message: InboundMessage } | null {
  const eventId = body.event_id;
  const event = body.event;
  if (typeof eventId !== 'string' || eventId === '' || !isRecord(event)) return null;

  // The agent must never react to its OWN messages. Messages from OTHER
  // bot users are no longer dropped here (revision 2026-09-06): whether a
  // peer agent may be heard is an authorization question, and the single
  // authority for that is `allow_users` in shouldDeliverInboundMessage —
  // an unknown bot is still filtered there, while a bot id the operator
  // added to `allow_users` becomes an audible colleague. Legacy webhook
  // bots carry no `user` and remain dropped by the undefined check.
  const eventUser = typeof event.user === 'string' ? event.user : undefined;
  if (eventUser === undefined || eventUser === selfUserId) return null;

  const channelId = extractChannelId(event);
  const ts = typeof event.ts === 'string' ? event.ts : undefined;
  if (channelId === undefined || ts === undefined) return null;
  const threadId = typeof event.thread_ts === 'string' ? event.thread_ts : undefined;
  const rawText = typeof event.text === 'string' ? event.text : '';
  const text = stripLeadingMention(rawText);
  // Extracted from the RAW text, BEFORE stripping: `stripLeadingMention`
  // removes the very token that says who was addressed first (volet CTO §2).
  const mentions = extractMentions(rawText);
  // Slack's documented `metadata` shape on an event: `event.metadata.event_type`
  // (see https://api.slack.com/metadata) — set by the sender's own
  // `chat.postMessage` call, echoed back verbatim on the inbound event.
  const eventMetadata = isRecord(event.metadata) ? event.metadata : undefined;
  const metadataEventType =
    typeof eventMetadata?.event_type === 'string' ? eventMetadata.event_type : undefined;

  if (event.type === 'app_mention') {
    if (!listen.includes('mention')) return null;
    return {
      dedupeKey: eventId,
      message: {
        channelId,
        threadId,
        messageId: ts,
        userId: eventUser,
        text,
        kind: 'mention',
        mentions,
        metadataEventType,
        raw: body,
      },
    };
  }

  if (event.type === 'message') {
    // Only plain, human-authored messages; edits/joins/etc. carry a subtype.
    if (event.subtype !== undefined) return null;

    if (event.channel_type === 'im') {
      if (!listen.includes('dm')) return null;
      return {
        dedupeKey: eventId,
        message: {
          channelId,
          threadId,
          messageId: ts,
          userId: eventUser,
          text,
          kind: 'dm',
          mentions,
          metadataEventType,
          raw: body,
        },
      };
    }

    if (threadId !== undefined) {
      if (!listen.includes('thread_reply')) return null;
      return {
        dedupeKey: eventId,
        message: {
          channelId,
          threadId,
          messageId: ts,
          userId: eventUser,
          text,
          kind: 'thread_reply',
          mentions,
          metadataEventType,
          raw: body,
        },
      };
    }

    // A plain, unaddressed channel message: an 'ambient' opportunity, but
    // only when the agent opted in AND the message mentions no one at all
    // (mentioning the bot arrives as 'app_mention' above; mentioning anyone
    // else is a directed conversation, not an ambient one — checked against
    // the RAW text, since `stripLeadingMention` only removes a LEADING
    // mention token and would miss one in the middle of the sentence).
    if (!listen.includes('ambient')) return null;
    if (USER_MENTION_RE.test(rawText)) return null;
    return {
      dedupeKey: eventId,
      message: {
        channelId,
        threadId: undefined,
        messageId: ts,
        userId: eventUser,
        text,
        kind: 'ambient',
        // Always empty by construction: the test just above rejects any
        // ambient candidate whose raw text mentions anyone at all.
        mentions,
        metadataEventType,
        raw: body,
      },
    };
  }

  return null;
}

/**
 * Pure translation from a raw Slack payload (Events API envelope, or a
 * Block Kit interactive payload) to a normalized {@link InboundMessage}.
 *
 * Returns `null` when the payload:
 * - cannot be parsed into a recognized shape;
 * - was authored by the agent's own bot user (`bot_id` set, or
 *   `event.user === selfUserId`);
 * - is a `message`/`app_mention` of a kind not present in `listen`.
 *
 * IMPORTANT — allow-list convention: this function has no knowledge of
 * `allowUsers` (it is not one of its parameters) and never filters by user
 * identity. Order-issuing kinds (`mention`, `dm`, `thread_reply`) MUST be
 * gated by the caller against the agent's `allowUsers` before being acted
 * on. `kind: 'action'` (a Block Kit click) is ALWAYS translated and
 * returned regardless of who clicked — an approval button clicked by an
 * unauthorized user must still reach the host so it can log the attempt;
 * see {@link shouldDeliverInboundMessage} for the shared gating helper that
 * implements this convention.
 */
export function translateSlackEvent(
  envelope: unknown,
  selfUserId: string,
  listen: readonly SlackListenKind[],
): { dedupeKey: string; message: InboundMessage } | null {
  const body = unwrapSocketModeEnvelope(envelope);
  if (!isRecord(body)) return null;

  if (body.type === 'block_actions') return translateBlockAction(body);
  if (body.type === 'event_callback') return translateEventCallback(body, selfUserId, listen);
  return null;
}

/**
 * Applies the `allowUsers`/`channels` gates that {@link translateSlackEvent}
 * deliberately does not apply. Factored out so the gating decision — in
 * particular the "always deliver `action`s" convention documented on
 * {@link translateSlackEvent} — is unit-testable without a live connection.
 */
export function shouldDeliverInboundMessage(
  message: InboundMessage,
  allowUsers: readonly string[],
  channels: readonly string[],
  peerUsers: readonly string[] = [],
): boolean {
  // The `channels` list scopes where the agent may SPEAK UNPROMPTED — so it
  // gates only `ambient` listening. Someone addressing the agent directly
  // (mention, DM, reply in a thread it owns, approval click) reaches it in
  // any channel the bot was invited to: being invited IS the human's intent,
  // and silently ignoring a direct mention reads as a broken bot. (Changed
  // 2026-09-06 after exactly that live confusion in a freshly created
  // channel; outbound posting stays allowlisted host-side regardless.)
  if (message.kind === 'ambient' && channels.length > 0 && !channels.includes(message.channelId)) {
    return false;
  }
  if (message.kind === 'action') return true;
  // A declared peer is audible on its OWN declaration (findings review §7),
  // never only because its id also happens to sit in `allowUsers`: that was
  // a legacy coincidence the host used to merely tolerate and warn about.
  return allowUsers.includes(message.userId) || peerUsers.includes(message.userId);
}

/**
 * Upper bound on the in-process dedupe window. A long-lived host would
 * otherwise grow this set by one entry per Slack event, for ever.
 */
const MAX_SEEN_DEDUPE_KEYS = 10_000;

/** {@link ChannelPort} implementation backed by `@slack/bolt` Socket Mode. */
export class SlackChannelPort implements ChannelPort {
  private readonly botToken: string;
  private readonly appToken: string;
  private readonly allowUsers: readonly string[];
  private readonly peerUsers: readonly string[];
  private readonly channels: readonly string[];
  private readonly listen: readonly SlackListenKind[];
  private readonly onDuplicate: ((key: string) => void) | undefined;
  /**
   * In-process dedupe window, bounded to {@link MAX_SEEN_DEDUPE_KEYS} by
   * evicting the oldest key (a `Set` iterates in insertion order, which makes
   * this an LRU-by-insertion with no extra bookkeeping).
   *
   * Bounded and not exhaustive on purpose: the real idempotence guarantee is
   * the inbox's `INSERT OR IGNORE` on the dedupe key, which is durable and
   * survives a restart. This set only spares the host a round-trip on the
   * redeliveries Slack sends within seconds, so forgetting an old key costs
   * nothing but a database write that the primary key rejects anyway.
   */
  private readonly seenDedupeKeys = new Set<string>();

  private app: App | undefined;
  private selfUserIdValue: string | undefined;

  constructor(options: SlackChannelPortOptions) {
    this.botToken = options.botToken;
    this.appToken = options.appToken;
    this.allowUsers = options.allowUsers;
    this.peerUsers = options.peerUsers ?? [];
    this.channels = options.channels;
    this.listen = options.listen;
    this.onDuplicate = options.onDuplicate;
  }

  async connect(handler: (message: InboundMessage) => Promise<void>): Promise<void> {
    const app = new App({ token: this.botToken, appToken: this.appToken, socketMode: true });

    // `auth.test` is the only way to learn our own bot user id, needed by
    // translateSlackEvent to recognize (and drop) our own messages.
    const identity = await app.client.auth.test();
    if (typeof identity.user_id !== 'string' || identity.user_id === '') {
      throw new Error('Slack auth.test did not return a bot user id');
    }
    this.selfUserIdValue = identity.user_id;

    const dispatch = (body: unknown): void => {
      const selfUserId = this.selfUserIdValue;
      if (selfUserId === undefined) return;
      const translated = translateSlackEvent(body, selfUserId, this.listen);
      if (!translated) return;

      if (this.seenDedupeKeys.has(translated.dedupeKey)) {
        this.onDuplicate?.(translated.dedupeKey);
        return;
      }
      // INSERT OR IGNORE semantics: record the key before any processing so
      // a redelivery racing with the first delivery is still caught.
      if (this.seenDedupeKeys.size >= MAX_SEEN_DEDUPE_KEYS) {
        const oldest = this.seenDedupeKeys.values().next();
        if (!oldest.done) this.seenDedupeKeys.delete(oldest.value);
      }
      this.seenDedupeKeys.add(translated.dedupeKey);

      if (
        !shouldDeliverInboundMessage(
          translated.message,
          this.allowUsers,
          this.channels,
          this.peerUsers,
        )
      )
        return;

      handler(translated.message).catch((error: unknown) => {
        // The port has no journal access; the host is responsible for
        // durable audit logging of handler failures.
        createOplog('aziz-agent-host').error('SlackChannelPort: inbound handler failed', { error });
      });
    };

    // Events API requests (app_mention, message.*) are acknowledged by Bolt
    // immediately, before any listener runs — satisfying the < 3 s ack
    // requirement structurally. Translation/dispatch then happens
    // asynchronously in `dispatch` above.
    app.event('app_mention', ({ body }) => {
      dispatch(body);
      return Promise.resolve();
    });
    app.message(({ body }) => {
      dispatch(body);
      return Promise.resolve();
    });
    // Block Kit interactive components require an explicit ack(); Bolt
    // requires it within 3 s, so it happens first and dispatch is fired
    // without being awaited.
    app.action(/.*/, async ({ body, ack }) => {
      await ack();
      dispatch(body);
    });

    await app.start();
    this.app = app;
  }

  async disconnect(): Promise<void> {
    await this.app?.stop();
    this.app = undefined;
    this.selfUserIdValue = undefined;
  }

  async post(message: OutboundMessage): Promise<string> {
    const app = this.requireApp();
    const args: Record<string, unknown> = { channel: message.channelId, text: message.text };
    if (message.threadId !== undefined) args.thread_ts = message.threadId;
    if (message.blocks !== undefined) args.blocks = message.blocks;
    if (message.metadata !== undefined) args.metadata = message.metadata;

    const result = await app.client.chat.postMessage(
      args as unknown as Parameters<typeof app.client.chat.postMessage>[0],
    );
    if (typeof result.ts !== 'string') {
      throw new Error('Slack chat.postMessage did not return a message ts');
    }
    return result.ts;
  }

  /**
   * The bot's own Slack user id, learned from `auth.test` at {@link connect}
   * and `undefined` before that (or after {@link disconnect}).
   *
   * Deliberately NOT on the frozen {@link ChannelPort} contract: knowing one's
   * own id is a Slack-specific fact, and the host reads it through a
   * documented narrowing (`supportsSlackIdentity` in `runtime.ts`) so an agent
   * running on any other channel adapter simply falls back to a degraded — but
   * still deterministic — designated-responder rule.
   */
  selfUserId(): string | undefined {
    return this.selfUserIdValue;
  }

  /**
   * Open (or reuse) the DM conversation with `userId` and return its channel
   * id, so an approval request can be sent to a human privately instead of
   * into the working thread (phase 5, volet CTO §4).
   *
   * `conversations.open` is idempotent on Slack's side: called twice for the
   * same user it returns the same `im` channel, so the host never has to
   * remember one. Requires the `im:write` scope, already in the canonical
   * manifest.
   *
   * Like {@link selfUserId}, this is an ADDITION TO THE CONCRETE PORT, not to
   * the frozen `ChannelPort` interface: "open a private conversation" has no
   * meaning for a channel adapter that has no DMs, and the host narrows to it
   * (`supportsDm`) rather than forcing every adapter to implement it.
   */
  async openDm(userId: string): Promise<string> {
    const app = this.requireApp();
    const result = await app.client.conversations.open({ users: userId });
    const channel = result.channel;
    const id =
      typeof channel === 'object' && channel !== null && 'id' in channel
        ? (channel as { id?: unknown }).id
        : undefined;
    if (typeof id !== 'string' || id === '') {
      throw new Error('Slack conversations.open did not return a channel id');
    }
    return id;
  }

  /**
   * The real history of an EXISTING thread (phase-6, plan point 1): up to
   * `limit` messages, exactly as `conversations.replies` returns them (oldest
   * first, root message included).
   *
   * Like {@link openDm} and {@link selfUserId}, an ADDITION TO THE CONCRETE
   * PORT, not to the frozen `ChannelPort` contract: "read a thread's history"
   * has no meaning for an adapter with no threads, so the host narrows to it
   * (documented on `AgentRuntime`'s private `fetchThreadHistoryPrefix`) rather
   * than forcing every adapter to implement it. Requires the `channels:history`
   * scope, already in the canonical manifest.
   *
   * @throws Whatever the Slack Web API throws (network, scope, rate limit).
   *   The caller treats a rejection as "no history available" and runs the
   *   turn normally rather than blocking on it.
   */
  async fetchThreadHistory(
    channelId: string,
    threadId: string,
    limit: number,
  ): Promise<ThreadHistoryMessage[]> {
    const app = this.requireApp();
    const result = await app.client.conversations.replies({
      channel: channelId,
      ts: threadId,
      limit,
    });
    return parseThreadHistoryReplies(result);
  }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    const app = this.requireApp();
    await app.client.reactions.add({ channel: channelId, timestamp: messageId, name: emoji });
  }

  async setStatus(text: string, emoji?: string): Promise<void> {
    const app = this.requireApp();
    await app.client.users.profile.set({
      profile: { status_text: text, status_emoji: emoji ?? '' },
    });
  }

  private requireApp(): App {
    const app = this.app;
    if (!app) throw new Error('SlackChannelPort: not connected (call connect() first)');
    return app;
  }
}
