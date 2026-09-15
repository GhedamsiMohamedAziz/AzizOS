/**
 * Zod schema for AZIZ's `agent.yaml` v2 configuration format.
 *
 * Fail-closed by design: every object schema is `.strict()`, so an unknown
 * key at any level is a validation error rather than a silently ignored
 * field. This project runs exclusively on Claude Code with a subscription
 * (see `accounts.claude.config_dir`) — there is deliberately no
 * `anthropic`/API-key account kind here.
 */

import { parseDocument, parse as parseYaml } from 'yaml';
import { z } from 'zod';

import { AGENT_NAME_PATTERN } from './agent-name.js';
import { inertAskOnlyFor } from './policy.js';

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** Reference to a vault secret, e.g. `$SLACK_BOT_TOKEN`. Never a literal secret. */
const secretRefSchema = z
  .string()
  .regex(/^\$[A-Z][A-Z0-9_]*$/, 'must be a vault reference like $VAR_NAME, not a literal secret');

/** Duration string like `30m`, `2h`, `45s`. */
const durationSchema = z.string().regex(/^\d+(s|m|h)$/, 'must match /^\\d+(s|m|h)$/, e.g. "30m"');

/** `HH:MM-HH:MM` active-hours window. */
const activeHoursSchema = z
  .string()
  .regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/, 'must match /^\\d{2}:\\d{2}-\\d{2}:\\d{2}$/');

/**
 * `name:` — the agent's identity AND its directory name under
 * `$AZIZ_HOME/agents/`. Constrained to {@link AGENT_NAME_PATTERN} at parse
 * time, so an `agent.yaml` can never declare a name that traverses out of the
 * home when the host joins it onto a path.
 */
const agentNameSchema = z
  .string()
  .regex(AGENT_NAME_PATTERN, `must match ${String(AGENT_NAME_PATTERN)}`);

const tierSchema = z.enum(['high', 'standard', 'fast']);

/**
 * `profile:` — additive (phase 5, CTO volet exigence 5). `execution` agents
 * (engineer, problem-solver) act; `conversation` agents (pm, support) mostly
 * talk. Purely descriptive at the schema level: it does not itself drive
 * defaults (the CLI templates bake profile-appropriate `limits`/`policy` in
 * at generation time), but `aziz doctor` reads it to judge whether an
 * execution agent has what it needs to actually run tasks.
 */
const profileSchema = z.enum(['execution', 'conversation']).default('conversation');

// ---------------------------------------------------------------------------
// identity
// ---------------------------------------------------------------------------

const gitIdentitySchema = z
  .object({
    name: z.string().min(1),
    signing_key: z.string().min(1).optional(),
  })
  .strict();

const identitySchema = z
  .object({
    first_name: z.string().min(1),
    handle: z.string().min(1),
    display_name: z.string().min(1),
    title: z.string().min(1),
    bio: z.string(),
    email: z.string().email(),
    avatar: z.string().min(1).optional(),
    timezone: z.string().min(1),
    language: z.string().min(1),
    git: gitIdentitySchema,
    voice: z.string().min(1).optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// packs
// ---------------------------------------------------------------------------

const packsSchema = z
  .object({
    method: z.array(z.string()).default([]),
    roles: z.array(z.string()).default([]),
    quality: z.array(z.string()).default([]),
    humanize: z.array(z.string()).default([]),
    local: z.array(z.string()).default([]),
  })
  .strict()
  .default({ method: [], roles: [], quality: [], humanize: [], local: [] });

// ---------------------------------------------------------------------------
// accounts
// ---------------------------------------------------------------------------

const slackAccountSchema = z
  .object({
    app: z.string().min(1),
    bot_token: secretRefSchema,
    app_token: secretRefSchema,
  })
  .strict();

const githubAccountSchema = z
  .object({
    kind: z.enum(['app', 'pat']),
    app_id: z.string().min(1).optional(),
    installation_id: z.string().min(1).optional(),
    login: z.string().min(1).optional(),
    private_key: secretRefSchema.optional(),
    token: secretRefSchema.optional(),
  })
  .strict();

const claudeAccountSchema = z
  .object({
    config_dir: z.string().min(1),
  })
  .strict();

const brokerAccountSchema = z
  .object({
    kind: z.enum(['composio', 'nango', 'direct']),
    entity: z.string().min(1),
    apps: z.array(z.string()).default([]),
  })
  .strict();

const accountsSchema = z
  .object({
    slack: slackAccountSchema.optional(),
    github: githubAccountSchema.optional(),
    claude: claudeAccountSchema.optional(),
    broker: brokerAccountSchema.optional(),
  })
  .strict()
  .default({});

// ---------------------------------------------------------------------------
// mcp
// ---------------------------------------------------------------------------

const mcpServerSchema = z
  .object({
    type: z.literal('stdio'),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), secretRefSchema).optional(),
  })
  .strict();

const mcpSchema = z.record(z.string(), mcpServerSchema).default({});

// ---------------------------------------------------------------------------
// workspace
// ---------------------------------------------------------------------------

const workspaceSchema = z
  .object({
    repos: z.array(z.string()).default([]),
    volume: z.string().min(1),
  })
  .strict();

// ---------------------------------------------------------------------------
// slack
// ---------------------------------------------------------------------------

// Additive (2026-09-05, ADR-0005): 'ambient' lets an agent be delivered a
// plain, unaddressed channel message so it may spontaneously interject when
// it detects a real need in its domain — opt-in, never in the default set.
const slackListenSchema = z.enum(['mention', 'dm', 'thread_reply', 'ambient']);

/**
 * A colleague agent this agent knows by Slack id (phase 5, volet CTO §1).
 *
 * Additive and optional: an existing `agent.yaml` parses unchanged, with an
 * empty list. Declaring a peer is what turns "another bot said something" into
 * "a colleague said something", which the host uses for exactly three things:
 * the designated-responder rule, the anti-loop counter, and the `peer_message`
 * fence. It is NEVER a permission — `allow_users` remains the only authority
 * on who may be heard at all.
 *
 * `allow_users` goes back to meaning HUMANS: a declared peer is audible on
 * its own (`SlackChannelPortOptions.peerUsers`, findings review §7), never
 * because its id also happens to sit in `allow_users`. Nothing is removed
 * automatically from `allow_users` either way — silently dropping an id from
 * an allow-list is exactly the kind of change an operator must make himself.
 */
const slackPeerAgentSchema = z
  .object({
    name: agentNameSchema,
    user_id: z.string().regex(/^U[A-Z0-9]+$/, 'expected a Slack user id like U0123ABC'),
  })
  .strict();

const slackSchema = z
  .object({
    channels: z.array(z.string()).default([]),
    allow_users: z.array(z.string()).default([]),
    listen: z.array(slackListenSchema).default([]),
    peer_agents: z.array(slackPeerAgentSchema).default([]),
    /**
     * How many peer-triggered turns, TOTAL ACROSS BOTH SIDES of a
     * conversation, one thread may spend before an agent stops and asks for
     * a human (phase 5, volet CTO §3; corrected in the findings review §2).
     *
     * Each agent keeps its own counter in its own inbox (no shared storage —
     * one writer per file), incrementing it both when it receives a
     * peer-triggered message AND when it posts its own reply in answer to
     * one. Counting only the inbound half, as an earlier revision did, let a
     * two-agent ping-pong run to ~2x this limit before either side noticed;
     * counting both halves keeps the pair's actual exchange length close to
     * this number. Any message from a human in the thread resets the
     * counter to zero.
     */
    peer_exchange_limit: z.number().int().min(1).default(6),
  })
  .strict()
  .default({
    channels: [],
    allow_users: [],
    listen: [],
    peer_agents: [],
    peer_exchange_limit: 6,
  });

// ---------------------------------------------------------------------------
// mail (phase 9) — a second channel, built exactly like `slack:`
// ---------------------------------------------------------------------------

/**
 * The consumer mailbox providers AZIZ knows the endpoints of, plus `custom`
 * for anything else (which then MUST spell out `imap:` and `smtp:`).
 */
const mailProviderSchema = z.enum(['gmail', 'yahoo', 'outlook', 'custom']);

/** Parsed `mail.provider`. */
export type MailProvider = z.infer<typeof mailProviderSchema>;

const mailImapSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    /** Implicit TLS (port 993). `false` is a PLAINTEXT connection — test servers only. */
    tls: z.boolean(),
  })
  .strict();

const mailSmtpSchema = z
  .object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    /** Upgrade the plaintext connection with STARTTLS (port 587). */
    starttls: z.boolean(),
  })
  .strict();

/**
 * One `allow_senders` entry: a full address (`leo@example.com`) or a whole
 * domain (`@example.com`). Validated here rather than at read time because
 * this list is the ONLY thing standing between the agent and every spammer on
 * the internet: a typo that silently matches nothing must be a configuration
 * error, not a mailbox that quietly ignores its owner.
 */
const mailSenderSchema = z
  .string()
  .regex(
    /^(?:@[^\s@]+\.[^\s@]+|[^\s@]+@[^\s@]+\.[^\s@]+)$/,
    'must be an address (a@b.c) or a domain (@b.c)',
  );

/**
 * `mail:` — the mail channel, optional and additive: an `agent.yaml` without
 * it parses exactly as before and its host runs Slack-only.
 *
 * `imap`/`smtp` are optional because `provider: gmail|yahoo|outlook` resolves
 * to a documented preset (`MAIL_PROVIDER_PRESETS` in `mail.ts`); `aziz connect
 * mail` writes the resolved values in anyway, so what an operator reads in
 * `agent.yaml` is always what the host will dial. Credentials are NEVER here:
 * they live in the vault under `MAIL_USER` / `MAIL_APP_PASSWORD`.
 */
const mailSchema = z
  .object({
    provider: mailProviderSchema,
    /** The mailbox's own address, used as the `From:` of everything it sends. */
    address: z.string().email(),
    imap: mailImapSchema.optional(),
    smtp: mailSmtpSchema.optional(),
    /** Who may give this agent orders by mail. Empty means nobody (fail-closed). */
    allow_senders: z.array(mailSenderSchema).default([]),
    poll_interval: durationSchema.default('2m'),
    /** Where a processed mail is filed, which is also what makes restart dedupe cheap. */
    folder_processed: z.string().min(1).default('AZIZ/traité'),
    /** Where a mail from an unauthorized sender is filed, unread and unprocessed. */
    folder_ignored: z.string().min(1).default('AZIZ/ignoré'),
    /** `ask` (default) requires a human approval for every outbound mail. */
    send_policy: z.enum(['ask', 'auto']).default('ask'),
    /** Under `auto`, the recipient domains that need no approval. */
    auto_send_domains: z.array(z.string().min(1)).default([]),
    /**
     * Require the PROVIDER's own authentication verdict before delivering an
     * inbound mail (threat model H4).
     *
     * `From:` is a declarative header any SMTP sender can forge, and it was
     * the only thing `allow_senders` compared against — so forging it made an
     * unknown a trusted principal: a session opened, a paid turn spent, a
     * workflow triggered. `Authentication-Results` is posted by the provider
     * that received the mail and is read over an AUTHENTICATED IMAP
     * connection, so it is not forgeable by the sender.
     *
     * Left UNDEFINED here rather than defaulted, because the safe default
     * depends on the provider and this schema does not decide policy:
     * `resolveRequireAuthResults` (`mail.ts`) answers `true` for
     * gmail/yahoo/outlook — all three stamp the header on every message — and
     * `false` for `custom`, where a self-hosted server may not stamp it at
     * all and a `true` default would silently ignore every incoming mail.
     * `aziz connect check` warns about that case.
     */
    require_auth_results: z.boolean().optional(),
  })
  .strict();

/** Parsed `mail:` section. */
export type AgentMailConfig = z.infer<typeof mailSchema>;

// ---------------------------------------------------------------------------
// autonomy
// ---------------------------------------------------------------------------

const presenceSchema = z
  .object({
    active_hours: activeHoursSchema,
    max_proactive_per_hour: z.number().int().min(0),
    status_emoji: z.string().min(1),
  })
  .strict();

const autonomySchema = z
  .object({
    level: z.enum(['full', 'guarded', 'supervised']),
    ask_only_for: z.array(z.string()).default([]),
    self_assign: z.array(z.string()).default([]),
    presence: presenceSchema,
    /**
     * Circuit breaker (incident 2026-09-07, agent nora): consecutive session
     * failures the autonomy loop tolerates on the SAME company task before it
     * stops retrying and moves the task to `blocked` for a human to look at.
     * A success resets the count to zero.
     */
    max_consecutive_failures: z.number().int().min(1).default(3),
  })
  .strict();

// ---------------------------------------------------------------------------
// policy
// ---------------------------------------------------------------------------

/**
 * One override of `policy.ask_timeout` for a single rule. `match` MUST equal,
 * character for character, one of the rule strings in `policy.ask` (e.g.
 * `"Bash(gh pr merge:*)"`) — matching is exact, never a glob, so an override
 * can never silently widen to rules its author never reviewed.
 */
const askTimeoutOverrideSchema = z
  .object({
    match: z.string().min(1),
    timeout: durationSchema,
  })
  .strict();

const policySchema = z
  .object({
    auto: z.array(z.string()).default([]),
    ask: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
    ask_timeout: durationSchema,
    /** Per-rule overrides of `ask_timeout`, matched by exact rule string. */
    ask_timeouts: z.array(askTimeoutOverrideSchema).default([]),
  })
  .strict();

// ---------------------------------------------------------------------------
// capabilities
// ---------------------------------------------------------------------------

const perceptionSchema = z.enum(['images', 'pdf', 'office', 'video']);

const capabilitiesSchema = z
  .object({
    thinking: z.enum(['adaptive', 'off']),
    browser: z.boolean(),
    code_exec: z.boolean(),
    perception: z.array(perceptionSchema).default([]),
    subagents: z.enum(['dynamic', 'static', 'off']),
    workflows: z.enum(['dynamic', 'off']),
    skill_acquisition: z.enum(['auto', 'ask', 'off']),
    account_request: z.enum(['auto', 'ask', 'off']),
    self_improvement: z.enum(['nightly', 'off']),
  })
  .strict();

// ---------------------------------------------------------------------------
// memory
// ---------------------------------------------------------------------------

const memoryScopeSchema = z.enum(['people', 'projects', 'tasks', 'lessons', 'team']);

/**
 * Automatic, per-turn contextual recall (mémoire v2 §4). Terms are extracted
 * from the incoming text and the task/project title, and the matching notes
 * are injected as a fenced `<memory_recall>` block right after the digest.
 *
 * The three knobs are all budgets, not behaviours: the feature is either on
 * or off, and when on it must stay small — an agent that pays 2000 tokens of
 * recall on every "ok merci" costs more than the memory is worth.
 */
const memoryContextRecallSchema = z
  .object({
    /** Off means the turn prompt carries the digest alone, exactly as before. */
    enabled: z.boolean().default(true),
    /** Most notes injected per turn. */
    max_entries: z.number().int().min(1).max(10).default(6),
    /** Token cap (approx. `length / 4`) of the injected block, closing fence included. */
    max_tokens: z.number().int().min(100).max(2000).default(600),
  })
  .strict()
  .default({ enabled: true, max_entries: 6, max_tokens: 600 });

const memorySchema = z
  .object({
    backend: z.enum(['builtin-sqlite', 'claude-mem']).default('builtin-sqlite'),
    scopes: z.array(memoryScopeSchema).default([]),
    nightly_retro: z.string().min(1),
    /** Additive (mémoire v2 §4). Absent means the defaults above, never "off". */
    context_recall: memoryContextRecallSchema,
    /**
     * Cap enforced by the nightly consolidation (mémoire v2 §6), per scope.
     * Beyond it the least useful rows (never pinned, lowest `recall_count`,
     * then oldest) are evicted so the database does not grow forever.
     */
    max_entries_per_scope: z.number().int().min(10).max(10_000).default(200),
  })
  .strict();

// ---------------------------------------------------------------------------
// rhythm
// ---------------------------------------------------------------------------

const rhythmScheduleEntrySchema = z
  .object({
    cron: z.string().min(1),
    do: z.string().min(1),
  })
  .strict();

const rhythmSchema = z
  .object({
    heartbeat: durationSchema,
    schedule: z.array(rhythmScheduleEntrySchema).default([]),
    watch: z.array(z.string()).default([]),
  })
  .strict()
  .default({ heartbeat: '5m', schedule: [], watch: [] });

// ---------------------------------------------------------------------------
// limits
// ---------------------------------------------------------------------------

const budgetSchema = z
  .object({
    per_task: z.number().positive(),
    per_day: z.number().positive(),
    per_month: z.number().positive(),
  })
  .strict();

const limitsSchema = z
  .object({
    max_concurrent_sessions: z.number().int().positive(),
    max_turns_per_task: z.number().int().positive(),
    budget_usd: budgetSchema,
  })
  .strict();

// ---------------------------------------------------------------------------
// Root schema
// ---------------------------------------------------------------------------

/** Root `agent.yaml` v2 schema. Every nested object is `.strict()` (fail-closed). */
export const agentConfigSchema = z
  .object({
    version: z.literal(2),
    name: agentNameSchema,
    role: z.string().min(1),
    tier: tierSchema,
    /**
     * Model tier for a CONVERSATION-triggered turn (mention/dm/thread_reply/
     * ambient), as opposed to `tier`, which stays the tier of an
     * autonomy/playbook/retro turn (docs/plans/agents-behavior.md, volet 2
     * point 6). Optional: an `agent.yaml` without it keeps the pre-existing
     * behaviour at the runtime call site, which treats an absent value as
     * `'standard'` — small talk must not run on an agent's expensive profile
     * tier by default.
     */
    tier_conversation: tierSchema.optional(),
    profile: profileSchema,
    identity: identitySchema,
    persona: z.string(),
    packs: packsSchema,
    accounts: accountsSchema,
    mcp: mcpSchema,
    workspace: workspaceSchema,
    slack: slackSchema,
    /**
     * Optional second channel (phase 9). Absent means the agent has no
     * mailbox at all — never "a mailbox with default settings": a channel
     * that reaches the whole internet is opt-in, per agent.
     */
    mail: mailSchema.optional(),
    autonomy: autonomySchema,
    policy: policySchema,
    capabilities: capabilitiesSchema,
    memory: memorySchema,
    playbooks: z.array(z.string()).default([]),
    rhythm: rhythmSchema,
    limits: limitsSchema,
  })
  .strict();

/** Parsed and validated `agent.yaml` v2 configuration. */
export type AgentConfig = z.infer<typeof agentConfigSchema>;

/**
 * Parse and validate an `agent.yaml` v2 document.
 *
 * @param yamlText Raw YAML source.
 * @returns The validated, defaults-applied {@link AgentConfig}.
 * @throws {Error} With an aggregated, human-readable message if parsing or
 *   validation fails.
 */
export function parseAgentConfig(yamlText: string): AgentConfig {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse agent.yaml as YAML: ${message}`, { cause: error });
  }

  const result = agentConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid agent.yaml:\n${z.prettifyError(result.error)}`);
  }

  assertAutonomyIsEnforceable(result.data);
  return result.data;
}

/**
 * Refuse a configuration whose `autonomy.level: guarded` is decorative
 * (threat model H8).
 *
 * A `guarded` agent declares a short list of acts it will never do without a
 * human (`ask_only_for`). A strictly broader `auto` rule — `Bash(*)` against
 * `Bash(gh pr merge:*)` — survives the `guarded` pruning and is the rule
 * Claude Code's generated settings act on, where `allow` outranks `ask`. The
 * agent then merges pull requests without ever prompting, in a file that says
 * it asks first.
 *
 * That gap is a configuration error, not a runtime surprise, so it is refused
 * at load: the operator must either narrow `auto` or drop the level to
 * `full` and own the choice.
 *
 * @throws {Error} in French, naming every offending pair.
 */
function assertAutonomyIsEnforceable(config: AgentConfig): void {
  if (config.autonomy.level !== 'guarded') {
    return;
  }
  const inert = inertAskOnlyFor(config.policy.auto, config.autonomy.ask_only_for);
  if (inert.length === 0) {
    return;
  }
  const details = inert
    .map(({ entry, rule }) => `  - "${entry}" est absorbe par la regle auto "${rule}"`)
    .join('\n');
  throw new Error(
    [
      "agent.yaml invalide : autonomy.level 'guarded' est inoperant.",
      "Les motifs suivants d'autonomy.ask_only_for ne seront jamais demandes a un humain,",
      'parce qu\'une regle "auto" plus large les couvre (dans les reglages Claude Code',
      'generes, "allow" l\'emporte sur "ask") :',
      details,
      'Corrigez en restreignant policy.auto (liste de prefixes reellement utiles)',
      'ou en assumant explicitement autonomy.level: full.',
    ].join('\n'),
  );
}

/**
 * Set `accounts.claude.config_dir` in an existing `agent.yaml` document.
 *
 * Editing the document (rather than re-rendering it from a template) keeps
 * every comment and hand-made change the operator may have added since
 * `aziz agent create`. The result is re-validated with
 * {@link parseAgentConfig} before it is returned, so a caller can never write
 * back a document this package would refuse to load.
 *
 * @param yamlText Raw `agent.yaml` source.
 * @param configDir Absolute path of the agent's private `CLAUDE_CONFIG_DIR`.
 * @returns The updated YAML source.
 * @throws {Error} When the input, or the result, is not a valid `agent.yaml`.
 */
export function withClaudeConfigDir(yamlText: string, configDir: string): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(['accounts', 'claude', 'config_dir'], configDir);
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/**
 * Set `slack.peer_agents` in an existing `agent.yaml` document (`aziz team
 * link`, phase 5). Replaces the whole list rather than merging: `team link`
 * recomputes peers from scratch on every run from the current team roster,
 * so a stale entry for a member who left the team must not survive a
 * re-link.
 *
 * Same contract as {@link withClaudeConfigDir}: comments survive, the result
 * is re-validated before being returned.
 *
 * @param yamlText Raw `agent.yaml` source.
 * @param peers The full new peer list (name + Slack user id).
 * @returns The updated YAML source.
 * @throws {Error} When the input, or the result, is not a valid `agent.yaml`.
 */
export function withPeerAgents(
  yamlText: string,
  peers: readonly { name: string; user_id: string }[],
): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(
    ['slack', 'peer_agents'],
    peers.map((peer) => ({ name: peer.name, user_id: peer.user_id })),
  );
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/**
 * Set `slack.channels` in an existing `agent.yaml` document (`aziz team
 * create`, findings review §6). Replaces the whole list, same contract as
 * {@link withPeerAgents}: a team's `channels:` is the authoritative roster
 * for every member created from that `team.yaml`, not something to merge
 * with whatever a member happened to have before.
 *
 * @param yamlText Raw `agent.yaml` source.
 * @param channels The full new channel id list.
 * @returns The updated YAML source.
 * @throws {Error} When the input, or the result, is not a valid `agent.yaml`.
 */
export function withChannels(yamlText: string, channels: readonly string[]): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(['slack', 'channels'], [...channels]);
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/** What `aziz connect mail` records in `agent.yaml`'s `mail:` section. */
export interface MailAccountUpdate {
  provider: MailProvider;
  address: string;
  imap: { host: string; port: number; tls: boolean };
  smtp: { host: string; port: number; starttls: boolean };
  /** Only written when given: re-connecting a mailbox must not wipe an existing list. */
  allowSenders?: readonly string[] | undefined;
}

/**
 * Write (or rewrite) the `mail:` section of an existing `agent.yaml`.
 *
 * Same contract as {@link withGitHubAccount}: the document is edited in place
 * so comments survive, and the result is re-validated with
 * {@link parseAgentConfig} before it is returned. The endpoints are written
 * OUT IN FULL even when they come from a provider preset — an operator
 * reading `agent.yaml` must see the host his agent will actually dial, not a
 * name that resolves somewhere else at run time.
 *
 * No secret is ever written here: `MAIL_USER` and `MAIL_APP_PASSWORD` live in
 * the vault, and this section only records where to connect and as whom.
 *
 * `allow_senders`, `poll_interval`, `folder_*`, `send_policy` and
 * `auto_send_domains` are left untouched when already present (a re-connect
 * after a password rotation must not silently reopen the mailbox to a list
 * the operator had narrowed); the schema's defaults fill them in otherwise.
 */
export function withMailAccount(yamlText: string, mail: MailAccountUpdate): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(['mail', 'provider'], mail.provider);
  doc.setIn(['mail', 'address'], mail.address);
  doc.setIn(['mail', 'imap', 'host'], mail.imap.host);
  doc.setIn(['mail', 'imap', 'port'], mail.imap.port);
  doc.setIn(['mail', 'imap', 'tls'], mail.imap.tls);
  doc.setIn(['mail', 'smtp', 'host'], mail.smtp.host);
  doc.setIn(['mail', 'smtp', 'port'], mail.smtp.port);
  doc.setIn(['mail', 'smtp', 'starttls'], mail.smtp.starttls);
  if (mail.allowSenders !== undefined) {
    doc.setIn(['mail', 'allow_senders'], [...mail.allowSenders]);
  }
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/**
 * Remove the whole `mail:` section (`aziz connect remove <agent> mail`).
 * Removing the configuration alongside the vault keys is what makes a
 * disconnect real: a leftover `mail:` block with no credentials is a host
 * that tries, and fails, to log in every poll interval.
 */
export function withoutMail(yamlText: string): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.deleteIn(['mail']);
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/**
 * `slack.peer_exchange_limit` in an existing `agent.yaml` document (lot
 * « P2/P3 », annuaire des pairs). Split from {@link withPeerAgents} rather
 * than folded into it because the two are edited independently: an operator
 * changes the ceiling without touching the roster far more often than the
 * other way round, and one function that always writes both would silently
 * reset whichever half the caller did not mean to change.
 *
 * @throws {Error} When the input, or the result, is not a valid `agent.yaml` --
 *   which is also what rejects a limit below 1 or a non-integer.
 */
export function withPeerExchangeLimit(yamlText: string, limit: number): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(['slack', 'peer_exchange_limit'], limit);
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/**
 * The OPERATIONAL half of `mail:` -- everything an operator tunes after the
 * mailbox is connected. Deliberately disjoint from {@link MailAccountUpdate}
 * (provider, address, endpoints), which is `aziz connect mail`'s business:
 * the two are edited by different people at different times, and no secret
 * appears in either.
 */
export interface MailSettingsUpdate {
  /** Replaces `mail.allow_senders`. An EMPTY list means the agent hears nobody. */
  allowSenders?: readonly string[] | undefined;
  sendPolicy?: 'ask' | 'auto' | undefined;
  /** Replaces `mail.auto_send_domains`. Only consulted under `send_policy: auto`. */
  autoSendDomains?: readonly string[] | undefined;
  /** `mail.poll_interval`, a duration string (`30s`, `2m`, `1h`). */
  pollInterval?: string | undefined;
}

/**
 * Patch the operational settings of an existing `mail:` section.
 *
 * Same contract as {@link withMailAccount}: the document is edited in place so
 * comments survive, and the result is re-validated with {@link parseAgentConfig}
 * before it is returned — which is what rejects a malformed sender, an unknown
 * `send_policy` or a `poll_interval` that is not a duration.
 *
 * An omitted field is left untouched; a provided LIST replaces its counterpart
 * wholesale (never a merge), because "remove this sender" has to be expressible.
 *
 * @throws {Error} When the document has no `mail:` section at all. There is
 *   nothing to configure on an agent with no mailbox, and creating a half a
 *   `mail:` block here would produce a document `parseAgentConfig` refuses
 *   (`provider` and `address` are required) — a confusing error far from its
 *   cause. Connect the mailbox first.
 */
export function withMailSettings(yamlText: string, settings: MailSettingsUpdate): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  if (!doc.hasIn(['mail'])) {
    throw new Error(
      "agent.yaml n'a pas de section mail: — connectez d'abord une boîte mail (aziz connect mail).",
    );
  }
  if (settings.allowSenders !== undefined) {
    doc.setIn(['mail', 'allow_senders'], [...settings.allowSenders]);
  }
  if (settings.sendPolicy !== undefined) {
    doc.setIn(['mail', 'send_policy'], settings.sendPolicy);
  }
  if (settings.autoSendDomains !== undefined) {
    doc.setIn(['mail', 'auto_send_domains'], [...settings.autoSendDomains]);
  }
  if (settings.pollInterval !== undefined) {
    doc.setIn(['mail', 'poll_interval'], settings.pollInterval);
  }
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}

/** The GitHub identity to record in `accounts.github`. */
export type GitHubAccountUpdate =
  { kind: 'app'; appId: string; installationId: string } | { kind: 'pat' };

/**
 * Set `accounts.github` in an existing `agent.yaml` document.
 *
 * Same contract as {@link withClaudeConfigDir}: the document is edited in
 * place (comments survive) and re-validated before it is returned, so a
 * caller can never write back a document this package would refuse to load.
 * Switching to `pat` drops `app_id`/`installation_id` rather than leaving
 * stale App coordinates next to a PAT.
 *
 * No secret is ever written here: the private key and the PAT live in the
 * vault, and `agent.yaml` only records which kind of identity to build.
 *
 * @param yamlText Raw `agent.yaml` source.
 * @param account The identity kind and, for an App, its coordinates.
 * @returns The updated YAML source.
 * @throws {Error} When the input, or the result, is not a valid `agent.yaml`.
 */
export function withGitHubAccount(yamlText: string, account: GitHubAccountUpdate): string {
  const doc = parseDocument(yamlText);
  if (doc.errors.length > 0) {
    throw new Error(`Failed to parse agent.yaml as YAML: ${doc.errors[0]?.message ?? 'unknown'}`);
  }
  doc.setIn(['accounts', 'github', 'kind'], account.kind);
  if (account.kind === 'app') {
    doc.setIn(['accounts', 'github', 'app_id'], account.appId);
    doc.setIn(['accounts', 'github', 'installation_id'], account.installationId);
  } else {
    doc.deleteIn(['accounts', 'github', 'app_id']);
    doc.deleteIn(['accounts', 'github', 'installation_id']);
  }
  const updated = String(doc);
  parseAgentConfig(updated);
  return updated;
}
