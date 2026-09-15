/**
 * Frozen interface contracts for AZIZ (phase 0).
 *
 * These are the seams between packages. Implementations live elsewhere
 * (agent-host, azizd, brokers). Changing a signature here requires an
 * ADR note. Project rules: no mocks anywhere — implementations are tested
 * against real crypto, real filesystems and real services.
 */

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

/** A single immutable audit event. `prevHash`/`hash` form a tamper-evident chain. */
export interface AuditEvent {
  /** Monotonic sequence number within the journal, starting at 1. */
  seq: number;
  /** ISO-8601 timestamp. */
  ts: string;
  /** Agent name, or "azizd" for daemon-level events. */
  agent: string;
  /** Event type, dot-namespaced, e.g. "tool.call", "approval.granted", "slack.message.out". */
  type: string;
  /** Arbitrary JSON payload. Must never contain secret material. */
  data: Record<string, unknown>;
  /** Hex SHA-256 of the previous event's `hash`, or 64 zeros for the first event. */
  prevHash: string;
  /** Hex SHA-256 over (seq, ts, agent, type, canonical JSON of data, prevHash). */
  hash: string;
}

export interface EventJournal {
  /** Append an event; seq/prevHash/hash are computed by the journal. */
  append(event: Omit<AuditEvent, 'seq' | 'prevHash' | 'hash'>): Promise<AuditEvent>;
  /** Read events, oldest first. */
  read(options?: {
    fromSeq?: number;
    limit?: number;
    agent?: string;
    type?: string;
  }): Promise<AuditEvent[]>;
  /**
   * The last `limit` events, oldest first, WITHOUT parsing the whole journal:
   * an efficient alternative to `read()` for callers that only need a bounded
   * recent window (e.g. a per-turn digest) out of a journal that may hold
   * tens of thousands of events. Implementations read the file from its end.
   */
  readTail(limit: number): Promise<AuditEvent[]>;
  /** Verify the whole hash chain; returns the first broken seq, or null if intact. */
  verify(): Promise<number | null>;
}

// ---------------------------------------------------------------------------
// Vault
// ---------------------------------------------------------------------------

export interface Vault {
  /** Store a secret value under a key. */
  set(key: string, value: string): Promise<void>;
  /** Retrieve a secret; throws VaultKeyNotFoundError if absent. */
  get(key: string): Promise<string>;
  /** True if the key exists. */
  has(key: string): Promise<boolean>;
  /** Remove a secret. */
  delete(key: string): Promise<void>;
  /** List keys (never values). */
  list(): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Channel (Slack first; Telegram/Discord later behind the same port)
// ---------------------------------------------------------------------------

/** An inbound message, normalized across channels. Untrusted input by definition. */
export interface InboundMessage {
  channelId: string;
  threadId?: string | undefined;
  messageId: string;
  userId: string;
  text: string;
  /**
   * Kind of trigger that produced this message.
   *
   * REVISION (2026-09-05, ADR-0005) — `'ambient'` added: a plain, unaddressed
   * channel message the agent was never mentioned in, delivered only when
   * `'ambient'` is in `slack.listen`. It carries no `threadId` (it IS the root
   * of its own thread) and exists so an agent may spontaneously interject
   * when it detects a real need in its domain, under strict anti-spam
   * guard-rails (see `AgentRuntime.ambientTurn`). This is a frozen-contract
   * extension, additive only: every existing `kind` keeps its prior meaning.
   *
   * REVISION (2026-09-08, phase 9) — `'mail'` added: a message that arrived by
   * e-mail on the agent's own mailbox, from a sender listed in
   * `mail.allow_senders`. It is the mail channel's equivalent of a `dm`: it is
   * always addressed to the agent (it landed in ITS mailbox), it always
   * carries a `threadId` (the mail conversation, resolved from `In-Reply-To`),
   * and its `userId` is the sender's address rather than a channel-side id.
   * Same additive contract as `'ambient'`: no existing kind changes meaning.
   */
  kind: 'mention' | 'dm' | 'thread_reply' | 'action' | 'ambient' | 'mail';
  /**
   * REVISION (2026-09-06, phase 5 volet CTO §2) — every user id mentioned in
   * the message, IN THE ORDER THEY APPEAR IN THE RAW TEXT, duplicates
   * included.
   *
   * `text` is delivered with its leading `<@BOT>` token stripped, which
   * destroys the only evidence of who a message was addressed to — and with
   * several agents in one channel, "who is being asked" is precisely the
   * question the host must answer without a session. The list is extracted
   * from the RAW text before any stripping, so `<@U1> peux-tu voir avec <@U2>`
   * yields `['U1', 'U2']` and the first entry is the addressee.
   *
   * Additive and optional: `undefined` means "the adapter does not report
   * mentions", never "there were none" (an empty array says that).
   */
  mentions?: string[] | undefined;
  /** For kind=action: the action id and value from an interactive component. */
  action?: { actionId: string; value: string } | undefined;
  /**
   * REVISION (2026-09-06, phase 5 volet CTO §1) — `event.metadata.event_type`
   * from the raw Slack payload, when the message that produced this event was
   * itself posted with `chat.postMessage`'s `metadata` parameter (see
   * {@link OutboundMessage.metadata}).
   *
   * This is the STRUCTURED marker host-machinery notices (e.g. an approval
   * request posted to a peer) use to identify themselves, replacing a
   * brittle text-prefix match that a human could accidentally collide with
   * by typing the same words. `undefined` for every ordinary message — a
   * human never sets Slack message metadata by typing text.
   */
  metadataEventType?: string | undefined;
  raw?: unknown;
}

export interface OutboundMessage {
  channelId: string;
  threadId?: string | undefined;
  text: string;
  /** Optional Block Kit-style payload (channel adapters may down-convert). */
  blocks?: unknown[] | undefined;
  /**
   * REVISION (2026-09-06, phase 5 volet CTO §1) — Slack `chat.postMessage`
   * `metadata` parameter (`{event_type, event_payload}`), letting the sender
   * mark a message as host machinery (e.g. an approval notice) so the
   * receiving side can recognize it structurally instead of by text content.
   * Channel adapters with no notion of message metadata may ignore this.
   */
  metadata?: { event_type: string; event_payload?: Record<string, unknown> } | undefined;
}

export interface ChannelPort {
  /** Start receiving; handler is called for every inbound message. */
  connect(handler: (message: InboundMessage) => Promise<void>): Promise<void>;
  disconnect(): Promise<void>;
  /** Post a message; returns the created message id. */
  post(message: OutboundMessage): Promise<string>;
  /** Add an emoji reaction to a message. */
  react(channelId: string, messageId: string, emoji: string): Promise<void>;
  /** Set the agent's presence/status if the channel supports it. */
  setStatus(text: string, emoji?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Approvals
// ---------------------------------------------------------------------------

export interface ApprovalRequest {
  id: string;
  agent: string;
  tool: string;
  input: Record<string, unknown>;
  /** Why the policy asked (matched rule or default). */
  reason: string;
  /**
   * An EPHEMERAL, bounded, secret-masked rendering of WHAT is being approved —
   * the body of an outgoing mail, the content of a shared-memory note — shown
   * to the human deciding (Slack, mail, dashboard) and deliberately absent
   * from the audit trail (threat model H5).
   *
   * The split is the point. Until now the human saw only the envelope
   * ("mail to X, subject Y"), so the one barrier meant to stop exfiltration
   * was blind to what was being exfiltrated. Putting the body in the JOURNAL
   * instead would fix the blindness by turning an append-only audit file into
   * a copy of the agent's correspondence. So: the body goes to the screen, and
   * the audit line keeps to/subject/length plus a sha256 of the body — enough
   * to prove afterwards WHICH text was approved, never enough to read it.
   *
   * `HostApprovalGate`'s journal projection lists the fields it writes
   * explicitly, so this one cannot reach the journal by being forgotten.
   */
  preview?: string | undefined;
  requestedAt: string;
  /** Milliseconds before the request auto-resolves to deny. */
  timeoutMs: number;
}

export type ApprovalOutcome =
  | { status: 'approved'; by: string; at: string }
  | { status: 'denied'; by: string; at: string; note?: string | undefined }
  | { status: 'expired'; at: string };

/**
 * Resolves `ask` policy decisions. A response from a user not in the
 * agent's allow list MUST be ignored and journaled. Expiry MUST deny.
 */
export interface ApprovalGate {
  request(request: Omit<ApprovalRequest, 'id' | 'requestedAt'>): Promise<ApprovalOutcome>;
  /** Pending requests, for status displays. */
  pending(): Promise<ApprovalRequest[]>;
}

// ---------------------------------------------------------------------------
// Account broker (OAuth on behalf of the agent; tokens never enter the runtime)
// ---------------------------------------------------------------------------

export interface ConnectedAccount {
  app: string;
  entity: string;
  status: 'pending' | 'connected' | 'revoked';
  connectedAt?: string | undefined;
}

export interface AccountBroker {
  /** Begin an OAuth flow for `app` on behalf of entity (e.g. "agent:leo"). Returns the URL a human opens. */
  beginConnect(entity: string, app: string): Promise<{ authUrl: string; requestId: string }>;
  /** Poll a pending connection. */
  checkConnect(requestId: string): Promise<ConnectedAccount>;
  listAccounts(entity: string): Promise<ConnectedAccount[]>;
  revoke(entity: string, app: string): Promise<void>;
  /** Execute a broker-side tool call; the token stays broker-side. */
  execute(
    entity: string,
    app: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

// ---------------------------------------------------------------------------
// Execution backend (Claude Code CLI, subscription auth — never API keys)
// ---------------------------------------------------------------------------

export interface ExecutionTask {
  sessionId?: string | undefined;
  prompt: string;
  systemPrompt?: string | undefined;
  cwd: string;
  /** Model tier requested for this run. */
  tier: 'high' | 'standard' | 'fast';
  maxTurns?: number | undefined;
  budgetUsd?: number | undefined;
}

export type ExecutionEvent =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; tool: string; input: Record<string, unknown> }
  | { kind: 'tool_result'; tool: string; ok: boolean }
  | { kind: 'done'; sessionId: string; costUsd: number; turns: number }
  | { kind: 'error'; message: string }
  /**
   * The run's wall-clock timeout watchdog was suspended because a human
   * approval is pending for this session (see {@link ExecutionBackend.run}'s
   * `isPaused` option on {@link ClaudeCliBackend}). Waiting on a human must
   * never burn the run's execution budget.
   */
  | { kind: 'timeout_paused' }
  /** The watchdog resumed after the approval was resolved. */
  | { kind: 'timeout_resumed'; waitedMs: number };

/**
 * Runs agent turns. Approvals are OUT-OF-BAND by design (ADR-0003 rev. 2):
 * `ask` decisions travel CLI -> MCP approve tool -> host socket ->
 * {@link ApprovalGate}; they never appear in this event stream. The stream
 * is observability only — policy enforcement must not depend on it.
 */
export interface ExecutionBackend {
  /** Run a task, streaming events. Resolves when the run ends. */
  run(task: ExecutionTask, onEvent: (event: ExecutionEvent) => void): Promise<void>;
  /** Interrupt a running session (graceful child termination). */
  interrupt(sessionId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

/**
 * REVISION (2026-09-08, mémoire v2 / ADR-0008) — `'team'` added: a scope whose
 * rows live in the SHARED `$AZIZ_HOME/memory/team.sqlite` rather than in the
 * agent's own `state/memory.sqlite`. Additive: every existing scope keeps its
 * meaning and its storage. Writing under it goes through the approval gate
 * (an agent may not speak for the whole company unattended) and forgetting
 * under it is human-only.
 */
/** Every memory scope, in one place: the SQLite CHECK, the MCP tools and the host protocol derive from it. */
export const MEMORY_SCOPES = ['people', 'projects', 'tasks', 'lessons', 'team'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export interface MemoryEntry {
  scope: MemoryScope;
  key: string;
  content: string;
  updatedAt: string;
  /**
   * REVISION (2026-09-08, mémoire v2) — usage signals, all OPTIONAL so a
   * `MemoryBackend` implementation that predates them still satisfies this
   * contract. They are what makes recall ranking cheap: no embeddings, only
   * what actually happened (ADR-0008).
   */
  /** When the row was first written. Absent on rows migrated from the v1 schema. */
  createdAt?: string | undefined;
  /** Last EXPLICIT `memory_recall` that returned this row; never an automatic one. */
  lastRecalledAt?: string | null | undefined;
  /** How many explicit recalls returned this row. */
  recallCount?: number | undefined;
  /** Who wrote it: the agent itself, the nightly retro, or the host/CLI. */
  source?: 'agent' | 'retro' | 'system' | undefined;
  /** Pinned rows are ranked first, never evicted, and only a human may unpin them. */
  pinned?: boolean | undefined;
}

export interface MemoryBackend {
  note(scope: MemoryScope, key: string, content: string): Promise<void>;
  recall(scope: MemoryScope, query: string, limit?: number): Promise<MemoryEntry[]>;
  /** Compact digest injected at session start; must report its own token cost. */
  digest(maxTokens: number): Promise<{ text: string; approxTokens: number }>;
}
