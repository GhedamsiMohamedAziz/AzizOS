/**
 * {@link AgentRuntime} — the whole of one AZIZ agent, assembled (phase 1, lot G).
 *
 * This is the piece that turns the lots B..F components into a running
 * employee: an inbound message (Slack or `aziz chat`) becomes a real
 * `claude` session on the user's subscription, whose only way out is the
 * agent's own MCP tools, which come back through the host socket where the
 * policy is re-evaluated, approvals are gated, and everything is journaled.
 *
 * ```
 *  ChannelPort ──▶ handleInbound ──▶ Inbox (SQLite, dedupe + thread lock)
 *                                        │
 *                                        ▼
 *                              ClaudeCliBackend (subscription)
 *                                        │  spawns
 *                                        ▼
 *                          MCP stdio server (mcp/server-main.js)
 *                                        │  Unix socket + session token
 *                                        ▼
 *                    HostSocketServer ──▶ evaluatePolicy / HostApprovalGate
 *                                        │
 *                                        ▼
 *                            voice lint ──▶ ChannelPort.post / stdout
 * ```
 *
 * Security properties enforced here (phase-1 plan rev. 2):
 *
 * - **Defence in depth on policy**: the generated CLI settings already carry
 *   the agent's `deny`/`ask` rules, and {@link AgentRuntime} re-evaluates
 *   every permission request host-side. A `deny` never reaches the human:
 *   it is refused and journaled without asking (rev. 2, §1/§3).
 * - **Fail-closed approvals**: an `ask` that nobody answers expires, and an
 *   expired approval denies (see {@link HostApprovalGate}).
 * - **Third layer, detective**: every `tool_use` the CLI reports is
 *   re-evaluated ({@link detectPolicyViolation}). A `deny` there means the
 *   CLI's own permission layer let something through: it is journaled as
 *   `policy.violation.detected` and the session is interrupted.
 * - **Outbound allowlist**: `slack_reply` and `slack_react` may only target a
 *   channel listed in `agent.yaml` or the channel of the thread currently
 *   being processed; anything else is refused and journaled as
 *   `slack.reply.blocked` / `slack.react.blocked` (§9).
 * - **Self-protection**: the agent's `identity/`, `secrets.age` and `state/`
 *   are denied absolutely, both in the generated CLI settings and host-side
 *   (see `withProtectedPaths`), so an approved `Read` or `Bash` cannot reach
 *   the key that opens its own vault.
 * - **No token on argv**: the MCP configuration carrying the session token is
 *   written to a 0600 file and passed to `--mcp-config` by path, never
 *   inline — `ps` is readable by the agent itself.
 * - **Anti-injection**: user text is fenced inside `<slack_message>` markers
 *   and framed as untrusted data in the system prompt (§9).
 * - **No API keys**: the child environment is built by {@link buildChildEnv},
 *   which refuses to carry an `ANTHROPIC_API_KEY`.
 * - **Secrets by spawn, and NEVER in the child's environment** (phase-2 plan
 *   rev. 2 §3, amended by `docs/plans/token-broker.md`):
 *   {@link buildSessionCredentials} mints a fresh GitHub token and reads the
 *   Claude OAuth token from the vault at each turn, and each leaves by a
 *   channel the model cannot read — the Claude token on the child's file
 *   descriptor 3, the GitHub token in the agent's own `state/gh/hosts.yml` at
 *   0600. Neither enters the environment block, the container's `Config.Env`,
 *   the argument vector, or the journal. That is what closes the environment
 *   vector of threat-model C1 rather than merely narrowing it.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Company } from '@aziz/company';
import {
  effectivePolicy,
  isSqliteBusyError,
  loadGitHubAuthFromVault,
  type AgentConfig,
  type ApprovalRequest,
  type ChannelPort,
  type EventJournal,
  type ExecutionEvent,
  type InboundMessage,
  type PolicyRules,
  type Vault,
} from '@aziz/core';
import { type MemoryConsolidationReport } from '@aziz/memory';

import { HostApprovalGate } from './approval-gate.js';
import { AUTONOMY_CHANNEL, AutonomyLoop, isRateLimitError } from './autonomy.js';
import { GhCliTokenProvider, PrMergeWatcher } from './pr-merge-watcher.js';
import { ClaudeCliBackend } from './claude-cli-backend.js';
import {
  azizHomeDenyRules,
  buildClaudeSettings,
  foreignAgentDenyRules,
  withProtectedPaths,
} from './claude-settings.js';
import { defaultClaudeHudCacheDir } from './claude-status-cache.js';
import { ALLOW_MACHINE_GH_ENV, machineGhAllowed } from './github-identity.js';
import { CLAUDE_OAUTH_TOKEN } from './host-config.js';
import { smokeTestTokenFileDescriptor } from './token-broker.js';
import { HostSocketServer } from './host-server.js';
import { Inbox } from './inbox.js';
import { type MailChannelPort } from './mail/mail-port.js';
import { subscriptionLimitNotice } from './runtime/rate-limit-suspension.js';
import { MailSendQuota } from './mail/send-quota.js';
import type { OtelConfig } from './otel.js';
import { loadPlaybookRegistry, type PlaybookRegistry } from './playbooks.js';
import {
  decideResponder,
  isApprovalNotice,
  isPeerUser,
  peerByUserId,
  peerThreadKey,
} from './peers.js';
import { ProactiveThrottle } from './presence.js';
import type { InboxRow } from './protocol.js';
import { RETRO_MAX_TURNS } from './retro.js';
import { SkillAcquirer } from './skills/acquirer.js';
import type { StandupSummary } from './standup.js';
import type { Suspension } from './suspension.js';
import { buildTeamBrief } from './team-brief.js';
import { formatViolations, lintVoice, type VoiceViolation } from './voice-lint.js';
import { AccountRequestWindow } from './runtime/account-requests.js';
import {
  annotateVoiceViolations,
  buildAgentSystemPrompt,
  buildAmbientJudgePrompt,
  buildThreadHistoryPrefix,
  buildUserPrompt,
  detectPolicyViolation,
  parseAmbientVerdict,
  stripSelfNamePrefix,
} from './runtime/prompts.js';
import {
  type SessionLane,
  drainQueue,
  isConversationRow,
  sessionLaneOf,
  turnTier,
  type SaturationSample,
} from './runtime/queue.js';
import { ApprovalNotifier } from './runtime/approval-notifier.js';
import { BudgetGate } from './runtime/budget-gate.js';
import { HostRequestHandlers } from './runtime/host-handlers.js';
import { safeToolInput, truncateForJournal } from './runtime/journal-safe.js';
import { MemoryCoordinator } from './runtime/memory-coordinator.js';
import { PendingAskStore } from './runtime/pending-asks.js';
import { RateLimitSuspension } from './runtime/rate-limit-suspension.js';
import { SessionEnvironment } from './runtime/session-environment.js';
import { StandupRetro } from './runtime/standup-retro.js';

// Moved to `runtime/` (ADR-0019 §3); still exported from here so
export * from './runtime/prompts.js';
export * from './runtime/queue.js';
// (collaborators' public names follow) --
// `@aziz/agent-host`'s public surface and every test keep their import path.
export {
  ACCOUNT_APP_PATTERN,
  ACCOUNT_REQUEST_MAX_PER_WINDOW,
  ACCOUNT_REQUEST_WINDOW_MS,
} from './runtime/account-requests.js';
export { buildSessionCredentials, type SessionCredentials } from './runtime/session-environment.js';
export { formatResumeHourUtc, subscriptionLimitNotice } from './runtime/rate-limit-suspension.js';
export { MAX_JOURNALED_TEXT, safeToolInput, truncateForJournal } from './runtime/journal-safe.js';
export { isReplyChannelAllowed } from './runtime/host-handlers.js';

/** Full name of the MCP tool answering `--permission-prompt-tool`. */
export const PERMISSION_PROMPT_TOOL = 'mcp__aziz__approve';

/** Model per tier. Tier comes from `agent.yaml` (`tier:`), or {@link turnTier}. */
export const MODEL_BY_TIER = { high: 'opus', standard: 'sonnet', fast: 'haiku' } as const;

/**
 * What the agent says, ONCE, when a thread reaches
 * `slack.peer_exchange_limit` peer-triggered turns (phase 5, volet CTO §3).
 * Every later peer message in that thread is dropped silently (journaled as
 * `peer.loop_guard_hold`) until a human speaks: repeating the notice would be
 * the very loop it exists to stop.
 */
const PEER_LOOP_GUARD_NOTICE = "Je m'arrête là — un humain doit trancher.";

/** Phase-1 plan point 12: at most two reformulation passes, then send anyway. */
const MAX_VOICE_PASSES = 2;

export interface AgentRuntimeOptions {
  /** Validated `agent.yaml`. */
  config: AgentConfig;
  /** The agent's private 0700 state directory (socket, sqlite, pidfile). */
  stateDir: string;
  /**
   * The agent's directory (the parent of {@link stateDir}, holding
   * `identity/`, `secrets.age` and `workspace/`). Its secrets are added to
   * the policy's `deny` tier and to the generated CLI settings, so the agent
   * cannot read them from the workspace that sits right next to them.
   * Defaults to `dirname(stateDir)`.
   */
  agentDir?: string | undefined;
  /** The agent's vault. Held for lifetime symmetry and future secret reads. */
  vault: Vault;
  /** Audit journal; every decision taken here lands in it. */
  journal: EventJournal;
  /** Slack (or another channel), or `null` for local `aziz chat` mode. */
  channel: ChannelPort | null;
  /**
   * The mail adapter, when this agent has a mailbox (phase 9). It is ALSO
   * part of `channel` (through the composite built by `buildChannel`), which
   * is how an inbound mail reaches `handleInbound` and how a host notice is
   * delivered; this second, typed reference exists because `mail_send` is a
   * mail-specific act the composite cannot express — exactly like the Slack
   * port's `openDm`/`fetchThreadHistory`, which the host narrows to rather
   * than pushing onto the frozen `ChannelPort` contract.
   */
  mailPort?: MailChannelPort | null | undefined;
  /** Binary to spawn; defaults to `claude` on PATH. */
  claudeBinary?: string | undefined;
  /**
   * `CLAUDE_CONFIG_DIR` for the agent. `''` (the default) inherits the host
   * user's own subscription login — see {@link buildChildEnv}'s TSDoc for why
   * that is not the same as pointing at `~/.claude`.
   */
  configDir?: string | undefined;
  /** Working directory of every session (the agent's workspace). */
  workspaceCwd: string;
  /** Path to `voice.md`; read once at {@link AgentRuntime.start}. */
  voicePath?: string | undefined;
  /** Built MCP server entry point. Defaults to this package's `mcp/server-main.js`. */
  mcpServerEntry?: string | undefined;
  /** Built `azizco` MCP server entry point. Defaults to `mcp/company-server-main.js`. */
  companyMcpServerEntry?: string | undefined;
  /** Built `azizsk` MCP server entry point. Defaults to `mcp/skills-server-main.js`. */
  skillsMcpServerEntry?: string | undefined;
  /**
   * Curated skill catalogue (`skills-catalog.json`), the trust root of
   * `skill_acquire` (phase 4). Omit to disable acquisition entirely, whatever
   * `capabilities.skill_acquisition` says — an agent with no catalogue has
   * nothing it is allowed to install.
   */
  skillsCatalogPath?: string | undefined;
  /**
   * Root a `local-fixture` catalogue entry's `skill_path` resolves against.
   * Defaults to the catalogue's own directory (the repository root).
   */
  skillsFixtureRoot?: string | undefined;
  /** Where chat-mode replies go. Defaults to stdout. */
  print?: ((text: string) => void) | undefined;
  /**
   * Global wall-clock cap for one claude run. Defaults to the backend's own
   * 10 minutes; raise it for long autonomous tasks — a throttled shared
   * subscription can make a legitimate 12-turn task crawl past 10 minutes.
   */
  claudeRunTimeoutMs?: number | undefined;
  /**
   * The company OS (phase 3). When present the agent gets an autonomy loop
   * ({@link AgentRuntime.autonomyTick}) and the `azizco` MCP tools; without
   * it the host behaves exactly as in phase 1/2.
   */
  company?: Company | null | undefined;
  /**
   * `$AZIZ_HOME`, when the agent lives inside one. Used only to derive the
   * non-negotiable `deny` rules protecting `company.sqlite` and `azizd-*`
   * (revision 2 §3).
   */
  azizHome?: string | undefined;
  /**
   * The OTHER agents' directories, resolved from `$AZIZ_HOME` by
   * `resolveForeignAgentDirs`. Each becomes a total `deny` (revision 2 §3):
   * a colleague's vault is never this agent's business.
   *
   * This is the value at construction time. Because a colleague may be created
   * while this host is running, it is recomputed before every spawn through
   * {@link refreshForeignAgentDirs}; pass {@link resolveExtraProtectedPaths}
   * to make that refresh actually re-read the disk.
   */
  extraProtectedPaths?: readonly string[] | undefined;
  /**
   * The `otel` section of `$AZIZ_HOME/config.json` (phase 4, revision 2 §6),
   * resolved by the caller — `main.ts` through {@link readOtelConfig}, the
   * same way it resolves every other file-backed input. Injected rather than
   * read here so the runtime keeps no opinion about where `$AZIZ_HOME` is,
   * and so a test can hand it a config without laying out a home.
   *
   * Omit (or leave `endpoint` blank) and no telemetry variable whatsoever
   * reaches the child.
   */
  otel?: OtelConfig | undefined;
  /**
   * Directory of the product's playbooks (`playbooks/*.md`, phase 4 decision
   * 1). Loaded once at {@link AgentRuntime.start} and handed frozen to the
   * autonomy loop, which is what makes a task's `playbook: ship-feature`
   * reference resolvable. Omit and playbook references are simply inert.
   */
  playbooksDir?: string | undefined;
  /**
   * Re-resolve {@link extraProtectedPaths} on demand, called before each
   * spawn. Omit to keep the constructor's snapshot for the process's lifetime
   * — correct only when no agent can appear next to this one (a test, a
   * container mounting a single directory).
   *
   * A rejection is fail-closed: the spawn is refused rather than run with a
   * possibly incomplete deny list.
   */
  resolveExtraProtectedPaths?: (() => Promise<readonly string[]>) | undefined;
  /**
   * Directory Claude Code's own statusline cache lives in (phase 8,
   * subscription resilience): `resumeFromSuspension`'s local-only probe reads
   * `rate_limits.five_hour`/`seven_day` from the freshest `stdin.*.json` there
   * instead of spending a real session to find out the account is still
   * throttled. Defaults to `~/.claude/hud/cache`, the same default
   * `@aziz/web`'s dashboard uses for the same cache.
   */
  claudeHudCacheDir?: string | undefined;
}

/** Parse an `agent.yaml` duration (`30m`, `45s`, `2h`) into milliseconds. */
export function parseDurationMs(value: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(value);
  if (match === null) {
    throw new Error(`invalid duration ${JSON.stringify(value)}, expected e.g. "30m"`);
  }
  const amount = Number(match[1]);
  switch (match[2]) {
    case 's':
      return amount * 1000;
    case 'm':
      return amount * 60_000;
    default:
      return amount * 3_600_000;
  }
}

/**
 * Start-up smoke test for the two flags the CLI accepts but hides from
 * `--help` (`--permission-prompt-tool`, `--max-turns`). `claude --help`
 * proves nothing about them, so the flags are passed for real alongside
 * `--version`, which exits immediately without consuming any quota.
 *
 * @throws {Error} when the binary is missing or rejects the flags.
 */
export async function smokeTestHiddenFlags(binary: string): Promise<void> {
  const args = [
    '--permission-prompt-tool',
    PERMISSION_PROMPT_TOOL,
    '--max-turns',
    '1',
    '--version',
  ];
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', (error: Error) => {
      reject(new Error(`cannot spawn ${binary}: ${error.message}`));
    });
    child.on('close', (exitCode: number | null) => {
      if (exitCode !== 0) {
        reject(
          new Error(
            `${binary} rejected the hidden flags (exit ${String(exitCode)})${
              stderr.trim().length > 0 ? `: ${stderr.trim()}` : ''
            }`,
          ),
        );
        return;
      }
      resolve(exitCode);
    });
  });
  void code;
}

/** Default location of a built MCP server, relative to this module. */
function defaultMcpServerEntry(file = 'server-main.js'): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'mcp', file);
}

export class AgentRuntime {
  private readonly options: AgentRuntimeOptions;
  private readonly agent: string;
  private readonly journal: EventJournal;
  private readonly channel: ChannelPort | null;
  /** The mail adapter (phase 9), or `null` when this agent has no mailbox. */
  private readonly mailPort: MailChannelPort | null;
  /** Persisted daily outbound mail cap; `null` without a mailbox. */
  private readonly mailQuota: MailSendQuota | null;
  private readonly binary: string;
  private readonly configDir: string;
  private readonly mcpServerEntry: string;
  private readonly print: (text: string) => void;
  private readonly askTimeoutMs: number;
  /**
   * Per-rule overrides of {@link askTimeoutMs} (feature blitz, iteration 3):
   * `agent.yaml`'s `policy.ask_timeouts`, parsed to milliseconds. Looked up by
   * EXACT match against the rule string {@link evaluatePolicy} reports for a
   * given `ask` decision — the first entry whose `match` equals that rule
   * string wins; no match falls back to {@link askTimeoutMs}.
   */
  private readonly askTimeoutOverrides: Array<{ match: string; timeoutMs: number }>;
  private readonly socketPath: string;
  private readonly tokenPath: string;
  /**
   * `state/operator.token` — the OTHER half of the socket capability (threat
   * model C2). Written 0600 next to `host.token`, read by `aziz approvals`,
   * by the dashboard and by the supervisor, and never handed to the `claude`
   * child: no env var carries it, and `writeMcpConfig` never sees it.
   */
  private readonly operatorTokenPath: string;
  /**
   * Directory `writeMcpConfig` writes into. Incident 2026-09-07, #2: with two
   * turns now able to run concurrently (one `task` lane, one `conversation`
   * lane — see `sessionLaneOf`), a single SHARED `mcp-config.json` path would
   * race: turn B's `writeMcpConfig` could overwrite turn A's file between
   * A's write and the moment A's freshly spawned CLI actually reads it. Each
   * turn now gets its own file, named after its thread id, so two concurrent
   * spawns never touch the same path.
   */
  private readonly mcpConfigDir: string;
  private readonly companyMcpServerEntry: string;
  private readonly skillsMcpServerEntry: string;
  /** The agent's own directory; `plugins/` and `skills.lock.json` live here. */
  private readonly agentDir: string;
  /** Present only when acquisition is enabled AND a catalogue was configured. */
  private skills: SkillAcquirer | undefined;
  /** Directories whose secrets are denied to the agent, absolutely. */
  private readonly protectedPaths: string[];
  /**
   * Non-negotiable `deny` rules that are not derived from a protected
   * directory: `company.sqlite`, `azizd-*`, and the other agents' directories
   * (rev. 2, §3).
   */
  private extraDeny: string[];
  /**
   * `agent.yaml`'s policy after {@link effectivePolicy} has applied
   * `autonomy.level` (rev. 2, §5). This — never `config.policy` — is what the
   * generated CLI settings are built from, and what the host re-evaluates.
   */
  private readonly levelPolicy: PolicyRules;
  /**
   * The policy actually enforced host-side: {@link levelPolicy} plus the
   * non-negotiable `deny` rules protecting {@link protectedPaths} and
   * {@link extraDeny}. Every host-side decision reads this.
   */
  private policy: PolicyRules;

  private inbox: Inbox | undefined;
  private gate: HostApprovalGate | undefined;
  private server: HostSocketServer | undefined;
  /** The budget gate before a spawn, and the ledger after a turn (`runtime/budget-gate.ts`). */
  private readonly budget: BudgetGate;
  /** The host socket protocol, one method per frame kind (`runtime/host-handlers.ts`). */
  private readonly handlers: HostRequestHandlers;
  /** The daily standup and the nightly retro (`runtime/standup-retro.ts`). */
  private readonly standupRetro: StandupRetro;
  /** Approval requests to a human, and their clicks (`runtime/approval-notifier.ts`). */
  private readonly approvals: ApprovalNotifier;
  /** Own and team memory, digest, recall and consolidation (`runtime/memory-coordinator.ts`). */
  private readonly memory: MemoryCoordinator;
  private autonomy: AutonomyLoop | undefined;
  private prMergeWatcher: PrMergeWatcher | undefined;
  private sessionToken = '';
  /** The operator half of the socket capability; see {@link operatorTokenPath}. */
  private operatorToken = '';
  private voiceGuide = '';
  /** The self-assigned message currently running, for spend attribution. */
  private currentMessageId: string | null = null;
  /** Subscription-limit suspension: state, detection, resume (`runtime/rate-limit-suspension.ts`). */
  private readonly suspension: RateLimitSuspension;
  /** Channel/thread of the turn currently running; drives the reply allowlist. */
  private currentContext: { channelId: string; threadId: string } | null = null;
  /** True once the running turn produced at least one outbound reply. */
  private repliedThisTurn = false;
  /** The persisted `account_request` throttle window (`runtime/account-requests.ts`). */
  private readonly accountRequests: AccountRequestWindow;
  /** The `workflow_ask` questions in flight and their answer directories (`runtime/pending-asks.ts`). */
  private readonly pendingAsks: PendingAskStore;
  /** Per-spawn credentials, child environment and MCP configuration (`runtime/session-environment.ts`). */
  private readonly sessionEnv: SessionEnvironment;
  /** Serializes the drain loop so one turn runs at a time (rev. 2, §8). */
  private drainChain: Promise<void> = Promise.resolve();
  /**
   * True from the first line of {@link shutdown} on.
   *
   * {@link enqueueSystem} kicks its own drain (incident 2026-09-10) and a
   * drain writes to the journal, to the inbox and to the spend ledger. Once
   * the teardown has started, starting one more would be a write scheduled
   * *after* the caller was told everything had stopped — the queue is durable
   * (sqlite), so that message is not lost, it is simply executed by the next
   * host instead.
   */
  private shuttingDown = false;
  /**
   * Backends whose `run()` has not returned yet — the claude child processes
   * this host currently owns. {@link shutdown} interrupts them, which is what
   * keeps "wait until nothing is writing any more" bounded by a signal rather
   * than by however long the model decides to keep talking.
   */
  private readonly liveBackends = new Set<ClaudeCliBackend>();
  /** True while a drain is walking the queue; the autonomy tick then skips. */
  private draining = false;
  /**
   * How many turns are running RIGHT NOW, per {@link SessionLane} (incident
   * 2026-09-07, #2). Tracked here (in addition to `drainQueue`'s own,
   * function-local copy) because `maybeAcknowledgeSaturation` needs to read
   * it from `handleInbound`, which has no visibility into `drainQueue`'s
   * closure.
   */
  private activeLaneCounts: Record<SessionLane, number> = { task: 0, conversation: 0 };
  /** Short description of each currently running turn, keyed by thread id. */
  private readonly activeTurnDescriptions = new Map<string, string>();
  /** Message ids already given a saturation acknowledgment (dedup). */
  private readonly acknowledgedMessages = new Set<string>();
  /**
   * `max_proactive_per_hour`, shared with {@link HostRhythm} (phase 5,
   * ADR-0005): an `ambient` interjection and a watcher/cron proactive message
   * spend from the SAME sliding-hour budget, mirrored to the SAME
   * `state/proactive.json` — never two independent counters. `main.ts` hands
   * this exact instance to `HostRhythm` via {@link proactiveThrottleForSharing}.
   */
  private readonly proactiveThrottle: ProactiveThrottle;
  /** {@link AgentRuntimeOptions.claudeHudCacheDir}, defaulted. */
  private readonly claudeHudCacheDir: string;

  constructor(options: AgentRuntimeOptions) {
    this.options = options;
    this.agent = options.config.name;
    this.journal = options.journal;
    this.channel = options.channel;
    this.mailPort = options.mailPort ?? null;
    this.mailQuota =
      this.mailPort === null ? null : new MailSendQuota(join(options.stateDir, 'mail-quota.json'));
    this.binary = options.claudeBinary ?? 'claude';
    this.configDir = options.configDir ?? '';
    this.mcpServerEntry = options.mcpServerEntry ?? defaultMcpServerEntry();
    this.companyMcpServerEntry =
      options.companyMcpServerEntry ?? defaultMcpServerEntry('company-server-main.js');
    this.skillsMcpServerEntry =
      options.skillsMcpServerEntry ?? defaultMcpServerEntry('skills-server-main.js');
    this.agentDir = options.agentDir ?? dirname(options.stateDir);
    this.print = options.print ?? ((text: string) => process.stdout.write(`${text}\n`));
    this.askTimeoutMs = parseDurationMs(options.config.policy.ask_timeout);
    this.askTimeoutOverrides = options.config.policy.ask_timeouts.map((entry) => ({
      match: entry.match,
      timeoutMs: parseDurationMs(entry.timeout),
    }));
    this.socketPath = join(options.stateDir, 'host.sock');
    this.tokenPath = join(options.stateDir, 'host.token');
    this.operatorTokenPath = join(options.stateDir, 'operator.token');
    this.mcpConfigDir = options.stateDir;
    this.protectedPaths = [options.agentDir ?? dirname(options.stateDir)];
    this.extraDeny = this.buildExtraDeny(options.extraProtectedPaths ?? []);
    // The autonomy level is applied ONCE, here, so the generated CLI
    // settings, the host-side re-evaluation and the approval path can never
    // read three different policies (rev. 2, §5).
    this.levelPolicy = effectivePolicy(
      options.config.policy,
      options.config.autonomy.level,
      options.config.autonomy.ask_only_for,
    );
    this.policy = withProtectedPaths(this.levelPolicy, this.protectedPaths, this.extraDeny);
    this.proactiveThrottle = new ProactiveThrottle({
      maxPerHour: options.config.autonomy.presence.max_proactive_per_hour,
      statePath: join(options.stateDir, 'proactive.json'),
    });
    this.claudeHudCacheDir = options.claudeHudCacheDir ?? defaultClaudeHudCacheDir();
    this.suspension = new RateLimitSuspension({
      stateDir: options.stateDir,
      claudeHudCacheDir: this.claudeHudCacheDir,
      channel: this.channel,
      journal: (type, data) => this.append(type, data),
    });
    this.approvals = new ApprovalNotifier({
      config: options.config,
      channel: this.channel,
      mailPort: this.mailPort,
      print: this.print,
      currentContext: () => this.currentContext,
      currentMessageId: () => this.currentMessageId,
      gate: () => this.gate,
      journal: (type, data) => this.append(type, data),
    });
    this.memory = new MemoryCoordinator({
      config: options.config,
      stateDir: options.stateDir,
      azizHome: options.azizHome,
      journal: (type, data) => this.append(type, data),
    });
    this.budget = new BudgetGate({
      agent: this.agent,
      config: options.config,
      company: options.company,
      azizHome: options.azizHome,
      stateDir: options.stateDir,
      autonomy: () => this.autonomy,
      journal: (type, data) => this.append(type, data),
    });
    this.standupRetro = new StandupRetro({
      config: options.config,
      stateDir: options.stateDir,
      journal: options.journal,
      memory: this.memory,
      append: (type, data) => this.append(type, data),
      setDraining: (draining) => {
        this.draining = draining;
      },
      budgetAllowsRetro: async (threadId) =>
        (await this.budget.assertBudgetAllowsSpawn('retro', { threadId })).allowed,
      runRetroSession: (threadId, prompt, onCost) => this.runRetroSession(threadId, prompt, onCost),
    });
    this.accountRequests = new AccountRequestWindow(options.stateDir);
    this.pendingAsks = new PendingAskStore(options.stateDir);
    this.sessionEnv = new SessionEnvironment({
      vault: options.vault,
      config: options.config,
      stateDir: options.stateDir,
      azizHome: options.azizHome,
      otel: options.otel,
      socketPath: this.socketPath,
      mcpConfigDir: this.mcpConfigDir,
      mcpServerEntry: this.mcpServerEntry,
      companyMcpServerEntry: this.companyMcpServerEntry,
      skillsMcpServerEntry: this.skillsMcpServerEntry,
      askTimeoutMs: this.askTimeoutMs,
      hasCompany: () => this.options.company != null,
      sessionToken: () => this.sessionToken,
      skillsEnabled: () => this.skills !== undefined,
      journal: (type, data) => this.append(type, data),
    });
    this.handlers = new HostRequestHandlers({
      agent: this.agent,
      config: options.config,
      vault: options.vault,
      company: options.company,
      channel: this.channel,
      mailPort: this.mailPort,
      mailQuota: this.mailQuota,
      memory: this.memory,
      pendingAsks: this.pendingAsks,
      accountRequests: this.accountRequests,
      askTimeoutMs: this.askTimeoutMs,
      askTimeoutOverrides: this.askTimeoutOverrides,
      gate: () => this.gate,
      skills: () => this.skills,
      policy: () => this.policy,
      currentContext: () => this.currentContext,
      markReplied: () => {
        this.repliedThisTurn = true;
      },
      pendingApprovals: () => this.pendingApprovals(),
      enqueueSystem: (dedupeKey, text) => this.enqueueSystem(dedupeKey, text),
      emitReply: (channelId, threadId, text, fallback) =>
        this.emitReply(channelId, threadId, text, fallback),
      emitHostNotice: (channelId, threadId, text) => this.emitHostNotice(channelId, threadId, text),
      journal: (type, data) => this.append(type, data),
    });
  }

  /**
   * The shared proactive-message throttle instance (phase 5, ADR-0005): hand
   * this to `HostRhythm` (`main.ts`) so watchers/cron and `ambient`
   * interjections spend from one budget instead of each keeping their own
   * counter over the same file.
   */
  proactiveThrottleForSharing(): ProactiveThrottle {
    return this.proactiveThrottle;
  }

  /** The memory digest injected into every session's system prompt. See {@link MemoryCoordinator.digestText}. */
  memoryDigestText(): string {
    return this.memory.digestText();
  }

  /** Re-read the digest for the next spawn (at start and before EVERY turn). See {@link MemoryCoordinator.refreshDigest}. */
  refreshMemoryDigest(): Promise<void> {
    return this.memory.refreshDigest();
  }

  /** The `<memory_recall>` block of the current turn. See {@link MemoryCoordinator.recallText}. */
  contextRecallText(): string {
    return this.memory.recallText();
  }

  /** Recompute the recall block from the text about to be handed to the model. See {@link MemoryCoordinator.refreshRecall}. */
  async refreshContextRecall(text: string): Promise<void> {
    return this.memory.refreshRecall(text);
  }

  /** Nightly consolidation, also behind `aziz memory consolidate`. See {@link MemoryCoordinator.consolidate}. */
  async consolidateMemory(): Promise<MemoryConsolidationReport[]> {
    return this.memory.consolidate();
  }

  /** The policy this host enforces, level and protected paths included. */
  enforcedPolicy(): PolicyRules {
    return { auto: [...this.policy.auto], ask: [...this.policy.ask], deny: [...this.policy.deny] };
  }

  /** The non-negotiable deny rules, for a given set of colleague directories. */
  private buildExtraDeny(foreignAgentDirs: readonly string[]): string[] {
    return [
      ...(this.options.azizHome === undefined ? [] : azizHomeDenyRules(this.options.azizHome)),
      ...foreignAgentDirs.flatMap((path) => foreignAgentDenyRules(path)),
    ];
  }

  /**
   * Re-read which OTHER agents exist, and rebuild the deny rules from it.
   *
   * Called before every spawn rather than once at startup: `aziz agent create`
   * can add a colleague at any moment, and a host that enumerated its
   * neighbours at boot would happily let a session read an agent created five
   * minutes later. There is no glob that says "everything under `agents/`
   * except mine", so the list has to be enumerated — and therefore kept fresh.
   *
   * The residual window is one turn: an agent created *while* a session is
   * already running is not denied to that session.
   *
   * Fail-closed — a resolution error propagates and the spawn does not happen.
   */
  private async refreshForeignAgentDirs(): Promise<void> {
    const resolve = this.options.resolveExtraProtectedPaths;
    if (resolve === undefined) {
      return;
    }
    this.extraDeny = this.buildExtraDeny(await resolve());
    this.policy = withProtectedPaths(this.levelPolicy, this.protectedPaths, this.extraDeny);
  }

  /**
   * Bring the agent up: prove the CLI accepts the hidden flags, mint the
   * session token, open the inbox, start the host socket and (in channel
   * mode) connect the channel.
   */
  async start(): Promise<void> {
    await smokeTestHiddenFlags(this.binary);

    // Second start-up proof, for the one contract this product now depends on
    // that Anthropic does not document: the token file descriptor (plan §5,
    // test T1; decision D1). Only for an agent that actually authenticates
    // that way — one whose login lives in its own CLAUDE_CONFIG_DIR has no
    // vault token and nothing to prove.
    //
    // Fail-closed, and loudly: if the installed CLI stopped honouring the
    // descriptor, the host REFUSES TO START rather than degrade. Degrading
    // would mean an agent silently answering "Not logged in" until someone
    // "fixed" it by putting the secret back in the environment — which is
    // threat-model C1, restored by hand.
    if (await this.options.vault.has(CLAUDE_OAUTH_TOKEN)) {
      await smokeTestTokenFileDescriptor(
        this.binary,
        await this.options.vault.get(CLAUDE_OAUTH_TOKEN),
      );
    }

    // 32 bytes of CSPRNG output, hex-encoded: compared in constant time by
    // HostSocketServer and never journaled. TWO of them since lot
    // « Sécurité 2 » (threat model C2) — the model's and the operator's — so
    // that reading one does not hand over the other's half of the protocol.
    this.sessionToken = randomBytes(32).toString('hex');
    this.operatorToken = randomBytes(32).toString('hex');

    if (this.options.voicePath !== undefined) {
      try {
        this.voiceGuide = await readFile(this.options.voicePath, 'utf8');
      } catch {
        this.voiceGuide = '';
      }
    }

    // `host.token` is the MODEL's half: it is what `writeMcpConfig` puts in
    // the child's MCP servers' env, and it opens only the frames a model may
    // emit.
    await writeFile(this.tokenPath, `${this.sessionToken}\n`, { mode: 0o600 });
    await chmod(this.tokenPath, 0o600);

    // `operator.token` is the governance half (rev. 2 §6, hardened by threat
    // model C2): `aziz approvals list|approve|deny`, the dashboard and the
    // supervisor authenticate with it. It lives inside the agent's own 0700
    // state directory, at 0600, and the `state/**` deny rules keep the
    // agent's own tools away from it — so holding it means being the local
    // operator. Nothing writes it into the child's environment.
    await writeFile(this.operatorTokenPath, `${this.operatorToken}\n`, { mode: 0o600 });
    await chmod(this.operatorTokenPath, 0o600);

    const inbox = new Inbox(join(this.options.stateDir, 'aziz.sqlite'));
    this.inbox = inbox;
    const requeued = inbox.recoverOrphans();

    // Phase 8, subscription resilience: recover a suspension that survived a
    // restart. Read straight from disk (this is the ONE place that does —
    // every later check reads `RateLimitSuspension.current` instead) so a host killed
    // while suspended comes back still refusing to open a session, rather
    // than forgetting the wall was there and hammering it again.
    await this.suspension.load();

    // Memory (phase 3, decision 4). `claude-mem` stays `planned`: the
    // MemoryBackend contract is what makes it swappable later.
    if (this.options.config.memory.backend === 'builtin-sqlite') {
      await this.memory.open();
      // Incident 2026-09-07: this call used to be unguarded, so a transient
      // SQLITE_BUSY here (another agent/dashboard/CLI holding `memory.sqlite`
      // mid-write) propagated all the way out of `start()` into `main()`'s
      // top-level catch and killed the whole host with `fatal:` — for a
      // best-effort digest read, not an actual initialization failure. The
      // digest is refreshed again before every turn (see the call below in
      // `runTurn`), so starting with an empty one here is a stale-context
      // cost, never a correctness one; only a non-busy error is worth
      // recording as a genuine startup problem.
      try {
        await this.refreshMemoryDigest();
      } catch (error) {
        if (isSqliteBusyError(error)) {
          await this.append('db.busy', { op: 'startup.memory_digest' });
        } else {
          await this.append('memory.digest.startup_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    const company = this.options.company ?? null;
    if (company !== null) {
      // The product's playbooks (phase 4, decision 1). Loaded ONCE, here, and
      // handed to the loop frozen: a task's `playbook: ship-feature` is an
      // untrusted string that may only ever SELECT one of these files, never
      // introduce a method of its own. A directory that cannot be read is
      // journaled and the loop simply runs without playbooks — an unresolvable
      // reference is already inert by design, so this degrades to the
      // pre-phase-4 behaviour instead of refusing to start.
      const playbooksDir = this.options.playbooksDir;
      let playbookRegistry: PlaybookRegistry | undefined;
      if (playbooksDir !== undefined) {
        try {
          playbookRegistry = await loadPlaybookRegistry(playbooksDir);
          await this.append('playbooks.loaded', {
            dir: playbooksDir,
            names: playbookRegistry.names(),
          });
        } catch (error) {
          await this.append('playbooks.load.failed', {
            dir: playbooksDir,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      const companyGitToken = await loadGitHubAuthFromVault(
        this.options.vault,
        this.options.config.accounts.github,
      ).catch(() => null);
      this.autonomy = new AutonomyLoop({
        ...(playbookRegistry === undefined ? {} : { playbookRegistry }),
        company,
        inbox,
        agentName: this.agent,
        config: this.options.config,
        journal: this.journal,
        stateDir: this.options.stateDir,
        gitToken: companyGitToken,
        // One locking domain (rev. 2, §8): never enqueue on top of a running
        // drain.
        isDraining: () => this.draining,
        // Phase 8: a subscription limit suspends self-assignment too — see
        // `isSuspendedNow`.
        isSuspended: () => this.isSuspendedNow(),
      });

      // Incident 2026-09-07, #3: a `review` task whose PR a HUMAN merged (or
      // closed) outside the loop never closed the loop on its own.
      //
      // This watcher used to fall back on `gh auth token` -- the machine's
      // credential, i.e. the founder's account -- whenever the agent's own
      // vault carried nothing. That fallback is gone: an agent without a
      // GitHub identity of its own polls NOTHING rather than polling as a
      // human (`tokenProvider: null` makes `start()` a no-op). The escape
      // hatch is the same dev-only, loudly journaled one as everywhere else.
      const prMergeTokenProvider =
        companyGitToken ??
        (machineGhAllowed()
          ? new GhCliTokenProvider(() => {
              void this.append('github.identity.machine_fallback', {
                env: ALLOW_MACHINE_GH_ENV,
                for: 'pr_merge_watcher',
              });
            })
          : null);
      if (prMergeTokenProvider === null) {
        this.sessionEnv.noteMissingGithubIdentity('pr_merge_watcher');
      }
      this.prMergeWatcher = new PrMergeWatcher({
        company,
        agent: this.agent,
        journal: this.journal,
        tokenProvider: prMergeTokenProvider,
        onWarning: (message) => {
          void this.append('pr_merge_watcher.warning', { message });
        },
      });
      this.prMergeWatcher.start();
    }

    this.gate = new HostApprovalGate({
      journal: this.journal,
      agent: this.agent,
      notify: (request) => this.approvals.notify(request),
      defaultTimeoutMs: this.askTimeoutMs,
    });

    // Skill acquisition (phase 4). Enabled only when the agent's capability
    // says so AND a curated catalogue was configured: the catalogue is the
    // trust root, and an agent without one may install nothing at all.
    const catalogPath = this.options.skillsCatalogPath;
    if (this.options.config.capabilities.skill_acquisition !== 'off' && catalogPath !== undefined) {
      this.skills = new SkillAcquirer({
        catalogPath,
        agentDir: this.agentDir,
        journal: this.journal,
        agent: this.agent,
        approvalGate: this.gate,
        mode: this.options.config.capabilities.skill_acquisition,
        fixtureRoot: this.options.skillsFixtureRoot,
        askTimeoutMs: this.askTimeoutMs,
      });
      // Start-up sweep: re-hash what is installed against `skills.lock.json`
      // AND quarantine any plugin directory no lock entry claims. A plugin is
      // read by the CLI at spawn with no policy in between, so an install that
      // drifted from what was approved must never be loaded: it is renamed
      // `<name>.quarantine` and journaled as `skill.tampered`.
      //
      // This is the sweep, not the guarantee: the same re-hash runs again
      // before EVERY spawn, in `currentPluginDirs` below, so drift introduced
      // after boot is caught by the session it would otherwise reach.
      const quarantined = await this.skills.verifyInstalled();
      if (quarantined.length > 0) {
        await this.append('skill.verify.quarantined', { names: quarantined });
      }
    }

    this.server = new HostSocketServer({
      socketPath: this.socketPath,
      modelToken: this.sessionToken,
      operatorToken: this.operatorToken,
      handlers: this.handlers.build(),
      // A frame refused because it was presented on the other half's token is
      // exactly the evidence C2 said the journal never had: the model
      // reaching for the governance protocol, or a stale operator client
      // still speaking with the model token after an upgrade.
      onForbidden: ({ kind, principal }) => {
        void this.append('socket.forbidden', { kind, principal }).catch(() => undefined);
      },
    });
    await this.server.start();

    // The mail port learns things only the journal should keep (a mail from an
    // unauthorized sender, a failed poll). It is built before this runtime
    // exists and has no journal of its own, so the sink is wired here — the
    // same split as the Slack port's `onDuplicate`.
    this.mailPort?.setEventSink((event) => {
      const { type, ...data } = event;
      void this.append(type, data).catch(() => undefined);
    });

    if (this.channel !== null) {
      await this.channel.connect((message) => this.handleInbound(message));
    }

    // Soft migration (phase 5, volet CTO §1; superseded by findings review
    // §7): `allow_users` means HUMANS again, and a peer id is declared in
    // `slack.peer_agents`. This USED TO journal once per start whenever an id
    // sat in both lists, because back then `allow_users` was the ONLY thing
    // making a colleague audible — an id also in `peer_agents` was tolerated
    // as a duplicate declaration, never removed, but still worth a warning.
    //
    // `peer_agents` is now wired as its own, independent audibility source
    // (`SlackChannelPortOptions.peerUsers`, `shouldDeliverInboundMessage`):
    // every id `legacyPeerAllowUsers` could ever report is, by construction,
    // already declared in `peer_agents` — so it is already audible on its own
    // and the legacy warning would never describe a real gap any more. An
    // operator who also happens to keep such an id in `allow_users` is not
    // doing anything wrong today, so nothing is journaled for it.
    await this.append('host.started', {
      mode: this.channel === null ? 'chat' : 'channel',
      requeued,
      socket: this.socketPath,
    });
  }

  /**
   * Run one claude session, registered as live for as long as it lasts.
   *
   * Every `backend.run()` in this class goes through here: a session nothing
   * holds a handle to is a session {@link shutdown} cannot stop, and the host
   * would then have to choose between closing sqlite under a live writer and
   * waiting on the model indefinitely.
   */
  private async runBackend(
    backend: ClaudeCliBackend,
    ...args: Parameters<ClaudeCliBackend['run']>
  ): Promise<void> {
    this.liveBackends.add(backend);
    try {
      await backend.run(...args);
    } finally {
      this.liveBackends.delete(backend);
    }
  }

  /**
   * Stop accepting new work and interrupt the sessions running right now.
   *
   * The first half of a shutdown, exposed on its own because the host has a
   * second component to tear down — {@link HostRhythm} — whose own `stop()`
   * waits for the beat in flight, and a beat's last stage is a drain, i.e. a
   * whole turn. Interrupting first is what makes that wait short: SIGINT then
   * SIGKILL after the grace delay, so `run()` unwinds, the drain returns, the
   * rhythm stops, and only then does {@link shutdown} close anything.
   *
   * Nothing is lost by interrupting: the queue is durable (sqlite), so a
   * message whose turn was cut is executed by the next host.
   *
   * Idempotent, and a no-op when no session is running.
   */
  async interruptSessions(): Promise<void> {
    this.shuttingDown = true;
    await Promise.all([...this.liveBackends].map((backend) => backend.interruptAll()));
  }

  /**
   * Tear everything down. Safe to call more than once.
   *
   * Resolves only once nothing this runtime owns is still writing. The drain
   * chain is awaited FIRST: a turn is the longest write there is (journal,
   * inbox, memory, spend ledger, session log), it can have been started
   * without anyone holding its promise ({@link enqueueSystem}), and closing
   * sqlite underneath one would corrupt exactly what the audit chain exists
   * to protect. Everything after it — server, channel, handles, tokens — is
   * closed in the reverse order it was opened.
   */
  async shutdown(): Promise<void> {
    await this.interruptSessions();
    // Never rethrown: a turn that failed has already been journaled by the
    // drain itself, and a teardown must not be blocked by it.
    await this.drainChain.catch(() => undefined);
    this.gate?.dispose();
    this.gate = undefined;
    await this.server?.stop();
    this.server = undefined;
    if (this.channel !== null) {
      await this.channel.disconnect();
    }
    this.inbox?.close();
    this.inbox = undefined;
    this.memory.close();
    this.autonomy = undefined;
    this.prMergeWatcher?.stop();
    this.prMergeWatcher = undefined;
    // The token authenticates a socket that no longer exists; leaving it
    // behind would only make a stale secret readable for no reason.
    await rm(this.tokenPath, { force: true });
    await rm(this.operatorTokenPath, { force: true });
  }

  /**
   * One autonomy tick (phase 3, lot D). Called by the heartbeat — this class
   * owns no timer of its own (rev. 2, §9) — and a no-op for an agent started
   * without a {@link AgentRuntimeOptions.company}.
   */
  async autonomyTick(): Promise<void> {
    const autonomy = this.autonomy;
    if (autonomy === undefined) {
      return;
    }
    try {
      await autonomy.tick();
    } catch (error) {
      // A broken watcher must never take the agent down with it.
      await this.append('autonomy.tick.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Accept one inbound message: dedupe it into the inbox, then drain the
   * queue. Resolves once the queue is empty, so callers (tests, `aziz chat`)
   * can await a turn end-to-end.
   *
   * Block Kit approval clicks (`kind: 'action'`) are answered here and never
   * enter the queue — they are answers to a running turn, not new work.
   */
  async handleInbound(message: InboundMessage): Promise<void> {
    if (message.kind === 'action') {
      await this.approvals.handleClick(message);
      return;
    }

    const inbox = this.requireInbox();

    // NOTE (phase 5, volet CTO): the peer rules below run AFTER the ownership
    // guard on purpose — a thread that is not this agent's business at all is
    // not a conversation to arbitrate.

    // Thread ownership (multi-agent channels): a bare reply in a thread this
    // agent was never addressed in is someone else's conversation. Answering
    // it both confuses the humans and binds a session to a foreign thread.
    // An explicit mention inside that thread still arrives as kind 'mention'.
    // This guard does not apply to 'ambient' (phase 5, ADR-0005): it is a
    // ROOT channel message, never inside a thread the agent could be
    // encroaching on — `ambientTurn` (the drain's dedicated path for it)
    // decides on its own whether to speak, through the relevance judge.
    if (
      message.kind === 'thread_reply' &&
      message.threadId !== undefined &&
      message.threadId !== null &&
      !inbox.threadWasAddressed(message.threadId)
    ) {
      await this.append('message.ignored_foreign_thread', {
        messageId: message.messageId,
        channelId: message.channelId,
        threadId: message.threadId,
      });
      return;
    }

    if (!(await this.passesPeerGates(message))) {
      return;
    }

    const accepted = inbox.enqueue({
      dedupeKey: message.messageId,
      channelId: message.channelId,
      threadId: message.threadId ?? null,
      userId: message.userId,
      text: message.text,
      kind: message.kind,
      mentions: message.mentions,
    });
    if (!accepted) {
      await this.append('message.duplicate', { messageId: message.messageId });
      return;
    }
    // Saturation is a property of the instant this message ARRIVED, so it is
    // sampled here -- synchronously, before the first `await` that follows the
    // enqueue. Sampling it after the `message.in` append (a real file write)
    // leaves a window in which the drain's own 100 ms poll claims THIS VERY
    // ROW and starts its turn; `activeLaneCounts` then reads as busy because
    // of the message itself, and the agent tells the human "je suis en plein
    // travail ... je te reponds des que ce tour se termine" about the turn
    // that IS its answer to them. Sampled before the await, the verdict cannot
    // describe a state this message caused.
    const arrival = this.sampleSaturation(message);

    await this.append('message.in', {
      messageId: message.messageId,
      channelId: message.channelId,
      threadId: message.threadId ?? null,
      userId: message.userId,
      kind: message.kind,
      textLength: message.text.length,
    });

    // Incident 2026-09-07, #2: a human addressed the agent while every lane
    // it could run in is already spent -- post the acknowledgment BEFORE
    // joining/starting the drain, so it never itself waits behind a busy
    // turn.
    if (message.kind === 'mention' || message.kind === 'dm' || message.kind === 'thread_reply') {
      await this.maybeAcknowledgeSaturation(message, arrival);
    }

    if (this.draining) {
      // A pump is already walking the queue concurrently (see `drainQueue`'s
      // lane-aware capacity): it will pick this row up on its own next poll
      // instead of this call queuing a redundant second walk behind it.
      await this.drainChain;
      return;
    }
    const run = this.drain();
    // Keep the chain alive even when a turn throws, or every later message
    // would be dropped by the rejected promise.
    this.drainChain = run.catch(() => undefined);
    await run;
  }

  /**
   * Post a one-time, session-free notice (incident 2026-09-07, #2) when a
   * human message arrives and no session can take it right away: every lane
   * {@link sessionLaneOf} would route it into is already occupied, or
   * `limits.max_concurrent_sessions` is already fully spent. Dedup'd per
   * message id -- a burst of messages behind the same busy lane must not
   * each earn their own notice -- and journals `message.acknowledged` the one
   * time it actually posts.
   */
  private async maybeAcknowledgeSaturation(
    message: InboundMessage,
    arrival: SaturationSample,
  ): Promise<void> {
    if (!arrival.saturated || this.acknowledgedMessages.has(message.messageId)) {
      return;
    }
    // Incident 2026-09-14: this notice is for a HUMAN kept waiting. Posted in
    // answer to a PEER's thread reply it becomes a new thread reply for that
    // peer, which -- itself busy answering the human -- posts the same notice
    // back, and so on: two hosts exchanging "je suis en plein travail sur
    // je suis en plein travail sur ..." dozens of times in a few seconds.
    // Each notice carries a fresh message id, so `acknowledgedMessages` never
    // breaks the cycle, and it bypasses the peer exchange counter because it
    // is emitted before `passesPeerGates` counts anything. A colleague agent
    // does not need to be told to wait: its own session simply resumes when
    // the reply finally arrives.
    if (isPeerUser(message.userId, this.options.config.slack.peer_agents)) {
      return;
    }
    this.acknowledgedMessages.add(message.messageId);
    const threadId = message.threadId ?? message.messageId;
    await this.emitHostNotice(
      message.channelId,
      threadId,
      `Je suis en plein travail sur ${arrival.busy} — je te reponds des que ce tour se termine.`,
    );
    await this.append('message.acknowledged', {
      messageId: message.messageId,
      channelId: message.channelId,
      threadId,
      lane: arrival.lane,
    });
  }

  /**
   * Whether every lane this message could run in is busy RIGHT NOW, plus what
   * is keeping them busy. Purely synchronous by design: see the call site in
   * {@link handleInbound} — the answer is only meaningful if it is read before
   * the drain can claim the row this very call just enqueued.
   */
  private sampleSaturation(message: InboundMessage): SaturationSample {
    const lane = sessionLaneOf({ channel_id: message.channelId, user_id: message.userId });
    const totalActive = this.activeLaneCounts.task + this.activeLaneCounts.conversation;
    return {
      lane,
      saturated: this.activeLaneCounts[lane] >= 1 || totalActive >= this.maxConcurrentSessions(),
      busy: this.activeTurnDescriptions.values().next().value ?? 'une tache en cours',
    };
  }

  /** `agent.yaml`'s `limits.max_concurrent_sessions` (incident 2026-09-07, #2). */
  private maxConcurrentSessions(): number {
    return this.options.config.limits.max_concurrent_sessions;
  }

  /** Short, human-readable description of a queued row, for the acknowledgment notice. */
  private describeRow(row: InboxRow): string {
    const text = row.text.trim().replace(/\s+/g, ' ');
    if (text.length === 0) {
      return 'une tache en cours';
    }
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }

  /**
   * The two native-collaboration gates (phase 5, volet CTO §§3-4), applied to
   * an inbound message that already passed authorization and thread
   * ownership. Returns `false` when the message must NOT be enqueued.
   *
   * Order is the whole design, and it is not interchangeable:
   *
   * 1. **A human speaking resets the loop counter** — before anything else,
   *    including the notice filter and the responder filter. A reset placed
   *    after either would never run for the agent that stays quiet, and the
   *    thread would stay frozen for it for ever: the human said "carry on"
   *    and one agent never heard it. This is why the notice filter (step 1.5
   *    below) is NOT applied in `handleInbound` before this method runs —
   *    doing so would risk short-circuiting the reset for whatever future
   *    message shape also happens to carry the marker.
   * 1.5. **A peer's approval notice is plumbing, not conversation.** Another
   *    agent's approval request, posted to a human with a structured Slack
   *    `metadata.event_type` marker (see {@link isApprovalNotice}), now
   *    reaches colleagues too since bot messages are audible. Reacting to it
   *    wastes a session and confuses the humans, so it is dropped silently
   *    — WITHOUT touching the counter, since it is not a peer exchange turn.
   *    A human who literally types the same words carries no such metadata
   *    and is never matched here; it is just a normal message.
   * 2. **A held thread ignores peers.** Once the limit was hit and the "a
   *    human must decide" message was posted, further PEER messages are
   *    dropped (`peer.loop_guard_hold`) until a human resets it. Human
   *    messages are unaffected — they are the way out.
   * 3. **Designated responder** — only for human-authored `mention`/
   *    `thread_reply` in a thread where peers exist. A peer talking TO this
   *    agent is not arbitrated: it named him, that is the whole point.
   * 4. **Count the peer-triggered turn** — last, because it counts turns that
   *    actually happen, not messages that were filtered out. Reaching the
   *    limit posts the stop message exactly once (the counter is now AT the
   *    limit; every later peer message takes branch 2 instead).
   */
  private async passesPeerGates(message: InboundMessage): Promise<boolean> {
    const inbox = this.requireInbox();
    const peers = this.options.config.slack.peer_agents;
    if (peers.length === 0) {
      return true;
    }
    const threadKey = peerThreadKey(message.threadId, message.messageId);
    const fromPeer = isPeerUser(message.userId, peers);
    const limit = this.options.config.slack.peer_exchange_limit;

    // 1 — a human speaking unfreezes the thread. ALWAYS the first guard.
    if (!fromPeer) {
      if (inbox.peerExchangeCount(threadKey) > 0) {
        inbox.resetPeerExchange(threadKey);
        await this.append('peer.loop_guard_reset', {
          threadKey,
          channelId: message.channelId,
          userId: message.userId,
        });
      }
    }

    // 1.5 — a peer's approval notice is plumbing: drop it, counter untouched.
    if (isApprovalNotice(message)) {
      await this.append('peer.notice_ignored', {
        messageId: message.messageId,
        channelId: message.channelId,
      });
      return false;
    }

    if (fromPeer && inbox.peerExchangeCount(threadKey) >= limit) {
      // 2 — held: the stop message was already posted for this thread.
      await this.append('peer.loop_guard_hold', {
        threadKey,
        channelId: message.channelId,
        userId: message.userId,
        messageId: message.messageId,
        limit,
      });
      return false;
    }

    // 3 — designated responder, for human-authored addressed messages only.
    if (!fromPeer) {
      const threadId = message.threadId ?? null;
      // The root row's id IS the thread id (phase 1). `rootMentions` says WHO
      // THE ROOT ADDRESSED, which only designates a primary when the root
      // itself is a HUMAN message (findings review §4): a thread whose root
      // was written by a PEER carries no evidence of who a HUMAN wants to
      // talk to — that root's mentions are the peer's own choice of
      // addressee, not the human's — so it must not be read as one. `null`
      // both when the root was never enqueued here (a thread this agent
      // deferred) and when the root's author is a declared peer; either way
      // `decideResponder` falls back to `threadWasAddressed`.
      const rootAuthor = threadId === null ? null : inbox.getMessageUserId(threadId);
      const rootIsPeer = rootAuthor !== null && isPeerUser(rootAuthor, peers);
      const decision = decideResponder({
        kind: message.kind,
        mentions: message.mentions,
        rootMentions: threadId === null || rootIsPeer ? null : inbox.getMentions(threadId),
        peerUserIds: peers.map((peer) => peer.user_id),
        selfUserId: this.selfUserId(),
        threadWasAddressed: threadId !== null && inbox.threadWasAddressed(threadId),
      });
      if (!decision.respond) {
        await this.append('peer.deferred_to_primary', {
          messageId: message.messageId,
          channelId: message.channelId,
          threadId,
          userId: message.userId,
          kind: message.kind,
          reason: decision.reason,
          primary: decision.primary ?? null,
        });
        return false;
      }
    }

    // 4 — this turn is triggered by a peer: count it.
    if (fromPeer) {
      const count = inbox.bumpPeerExchange(threadKey);
      if (count >= limit) {
        await this.append('peer.loop_guard', {
          threadKey,
          channelId: message.channelId,
          userId: message.userId,
          messageId: message.messageId,
          count,
          limit,
        });
        await this.emitHostNotice(message.channelId, threadKey, PEER_LOOP_GUARD_NOTICE);
        return false;
      }
    }
    return true;
  }

  /**
   * This agent's own id on the channel, when the adapter can report one.
   *
   * Documented narrowing rather than a new method on the frozen `ChannelPort`
   * contract (see `SlackChannelPort.selfUserId`): "my own user id" is a
   * Slack-shaped fact, and `decideResponder` is written to stay deterministic
   * without it.
   */
  private selfUserId(): string | undefined {
    const channel = this.channel;
    if (channel === null) return undefined;
    const candidate = (channel as { selfUserId?: unknown }).selfUserId;
    if (typeof candidate !== 'function') return undefined;
    const value: unknown = (candidate as () => unknown).call(channel);
    return typeof value === 'string' && value !== '' ? value : undefined;
  }

  /**
   * Run whatever is already queued in the inbox, then resolve. Used by the
   * idle (container) mode, which has neither a channel pushing messages nor a
   * stdin loop: work lands in the inbox through the host socket or a restart's
   * `recoverOrphans`, and this is what picks it up. Chained on the same
   * promise as {@link handleInbound}, so two drains never overlap.
   */
  async drainInbox(): Promise<void> {
    const run = this.drainChain.then(() => this.drain());
    this.drainChain = run.catch(() => undefined);
    await run;
  }

  // -------------------------------------------------------------------------
  // Rhythm surface (phase 3, lot G) — what `HostRhythm` drives from main.ts
  // -------------------------------------------------------------------------

  /**
   * True while a turn is running. {@link HostRhythm} reads it before firing a
   * standup or a retro, exactly as {@link AutonomyLoop} reads it before
   * enqueueing: one locking domain, one guard (rev. 2 §8).
   */
  isBusy(): boolean {
    return this.draining;
  }

  /**
   * Enqueue one proactive, host-authored message (a watcher event, a cron
   * entry) as self-assigned work.
   *
   * It carries `user 'system'` on the {@link AUTONOMY_CHANNEL}, like anything
   * the {@link AutonomyLoop} enqueues, so {@link buildUserPrompt} passes the
   * text through instead of re-fencing the host's own instructions as
   * untrusted user input. Idempotence is the inbox's `INSERT OR IGNORE` on
   * `dedupeKey` — which is why the watchers can report the same issue on
   * every poll without producing a second turn.
   *
   * @param releaseAt When given, the message is parked in `deferred` until
   *   that instant instead of being queued (presence gating, plan §5).
   * @returns `false` when `dedupeKey` was already seen.
   */
  async enqueueSystem(dedupeKey: string, text: string, releaseAt?: Date): Promise<boolean> {
    const inbox = this.requireInbox();
    const accepted = inbox.enqueue({
      dedupeKey,
      channelId: AUTONOMY_CHANNEL,
      threadId: dedupeKey,
      userId: 'system',
      text,
      kind: 'dm',
    });
    if (!accepted) {
      return false;
    }
    if (releaseAt !== undefined) {
      inbox.deferUntil(dedupeKey, releaseAt);
    }
    await this.append('rhythm.enqueued', {
      messageId: dedupeKey,
      textLength: text.length,
      deferredUntil: releaseAt?.toISOString() ?? null,
    });
    // A message that is runnable NOW must not wait for the next heartbeat: in
    // channel mode nothing else drains the inbox between two ticks (5 min by
    // default), so a `workflow_ask` -- the dashboard's « Décrire un workflow »
    // waits at most 3 min for the answer -- timed out on an idle agent
    // (incident 2026-09-10). The drain is chained, so a turn already running
    // simply picks this message up when it finishes.
    if (releaseAt === undefined && !this.shuttingDown) {
      void this.drainInbox().catch(() => undefined);
    }
    return true;
  }

  /** Return every deferred message whose hold has elapsed to the queue. */
  releaseDeferred(now: Date = new Date()): number {
    return this.requireInbox().releaseDeferred(now);
  }

  // -------------------------------------------------------------------------
  // Subscription-limit resilience (phase 8)
  // -------------------------------------------------------------------------

  /** True while the agent is `suspended` on a subscription limit. */
  private isSuspendedNow(): boolean {
    return this.suspension.isSuspended();
  }

  /**
   * The current suspension, for `/api/agents` and `aziz status` — `null` when
   * the agent is not suspended.
   */
  suspendedInfo(): Suspension | null {
    return this.suspension.info();
  }

  /**
   * `runTurn`'s single call site for a `rate_limited` verdict (both its
   * normal-completion and its `catch` path): raise the suspension, then park
   * THIS message `deferred` until `resumeAt` — never `failed` (task point
   * 1a/1b) — and, for a real conversation trigger, post the notice once
   * (task point 1d). An autonomy/playbook turn (`isConversationRow` false)
   * has no human on the other end of `row.channel_id`, so nothing is posted
   * for it.
   */
  private async suspendTurnForRateLimit(row: InboxRow, threadId: string): Promise<void> {
    const suspension = await this.suspension.suspend();
    this.requireInbox().deferUntil(row.id, new Date(suspension.resumeAt));
    if (isConversationRow(row)) {
      await this.emitHostNotice(
        row.channel_id,
        threadId,
        subscriptionLimitNotice(suspension.resumeAt),
      );
    }
  }

  /**
   * Reprise (task point 2), driven by `HostRhythm`'s heartbeat: lifts the
   * suspension when `resumeAt` is reached and the local statusline cache
   * says it is safe. See {@link RateLimitSuspension.resume}.
   */
  async resumeFromSuspension(now: Date = new Date()): Promise<void> {
    return this.suspension.resume(now);
  }

  /**
   * Build today's standup from the journal and write it to
   * `state/standup.md` (plan §5: "standup quotidien généré, posté en Slack si
   * jetons, sinon journalisé + fichier state/standup.md").
   *
   * No `claude` session: {@link buildStandup} aggregates the immutable
   * journal, so this costs nothing and is deterministic. Chained on the drain
   * so it never runs while a turn does.
   */
  async runStandup(since?: Date): Promise<StandupSummary> {
    const run = this.drainChain.then(() => this.standupRetro.standup(since));
    this.drainChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Path of the generated standup file. */
  standupPath(): string {
    return this.standupRetro.path();
  }

  /**
   * Where each session's readable console lands (lot « Console temps réel »),
   * one `<sessionId>.ndjson` per run, read back by the dashboard.
   *
   * Only the two backends that run an agent's REAL work are given it: a
   * human's turn and the nightly retro. The internal one-shot `fast` passes
   * (the ambient judge, `reformulate`) are deliberately left without one --
   * they are a single hidden model call each, nobody watches them, and letting
   * them file a console per invocation would evict the 50 sessions an operator
   * actually wants within an afternoon.
   */
  private consoleDir(): string {
    return join(this.options.stateDir, 'console');
  }

  /**
   * The nightly retro (plan Décision §4): a `fast`-tier session that reads
   * today's standup and records one to three lessons in the agent's own
   * memory through `mcp__aziz__memory_note`.
   *
   * Chained on {@link drainChain} and flagged as a drain for its duration, so
   * a heartbeat tick can neither enqueue on top of it nor start a second one
   * (task constraint: never a retro while a drain runs).
   *
   * @returns How many lessons the session actually wrote.
   */
  async runNightlyRetro(now: Date = new Date()): Promise<{ lessons: number; costUsd: number }> {
    const run = this.drainChain.then(() => this.standupRetro.retro(now));
    this.drainChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The retro's session (`runtime/standup-retro.ts`): the agent's real
   * policy, MCP servers, plugins and console, in the autonomy context, with
   * the same one-shot registration every session gets. Resolves to its cost.
   */
  private async runRetroSession(
    threadId: string,
    prompt: string,
    onCost: (usd: number) => void,
  ): Promise<void> {
    this.currentContext = { channelId: AUTONOMY_CHANNEL, threadId };
    try {
      // A colleague may have been created since this host started.
      await this.refreshForeignAgentDirs();
      const backend = new ClaudeCliBackend({
        claudeBinary: this.binary,
        configDir: this.configDir,
        cwd: this.options.workspaceCwd,
        settings: buildClaudeSettings(this.levelPolicy, this.protectedPaths, this.extraDeny),
        mcpConfigPath: await this.writeMcpConfig(AUTONOMY_CHANNEL, threadId),
        permissionPromptTool: PERMISSION_PROMPT_TOOL,
        model: MODEL_BY_TIER,
        timeoutMs: this.options.claudeRunTimeoutMs,
        pluginDirs: await this.currentPluginDirs(),
        consoleDir: this.consoleDir(),
      });
      const retroSpawn = await this.sessionSpawnContext();
      await this.runBackend(
        backend,
        {
          prompt,
          systemPrompt: buildAgentSystemPrompt(this.options.config, this.voiceGuide),
          cwd: this.options.workspaceCwd,
          tier: 'fast',
          maxTurns: RETRO_MAX_TURNS,
          budgetUsd: this.budget.taskBudgetUsd(),
        },
        (event) => {
          if (event.kind === 'done') {
            onCost(event.costUsd);
          }
        },
        retroSpawn.env,
        this.sessionEnv.claudeTokenDelivery(retroSpawn.claudeToken),
      );
    } finally {
      this.currentContext = null;
    }
  }

  /** Pending approvals, for `aziz status`. */
  pendingApprovals(): Promise<ApprovalRequest[]> {
    const gate = this.gate;
    return gate === undefined ? Promise.resolve([]) : gate.pending();
  }

  // -------------------------------------------------------------------------
  // Queue
  // -------------------------------------------------------------------------

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      // Phase 8, subscription resilience (task point 1e): while suspended,
      // the inbox opens NO session at all — not a real turn, not the ambient
      // relevance judge. Every message currently `queued` (whatever was
      // already there, PLUS anything `handleInbound` just enqueued on top of
      // it — `enqueue` always lands in `queued`) is parked `deferred` until
      // the same `resumeAt` instead, so nothing is lost and nothing runs.
      // `HostRhythm`'s heartbeat releases it once `resumeFromSuspension`
      // lifts the suspension.
      const suspension = this.suspension.info();
      if (suspension !== null) {
        const deferredCount = this.requireInbox().deferQueued(new Date(suspension.resumeAt));
        if (deferredCount > 0) {
          await this.append('inbox.deferred_while_suspended', { count: deferredCount });
        }
        return;
      }
      await drainQueue(
        this.requireInbox(),
        (row, threadId) => {
          // Instance-level mirror of the lane/thread accounting `drainQueue`
          // already does internally (see the field docs on
          // `activeLaneCounts`): needed so `maybeAcknowledgeSaturation` can
          // read "what is busy right now" from `handleInbound`.
          const lane = sessionLaneOf(row);
          this.activeLaneCounts[lane] += 1;
          this.activeTurnDescriptions.set(threadId, this.describeRow(row));
          const turn = row.kind === 'ambient' ? this.ambientTurn(row) : this.runTurn(row, threadId);
          return turn.finally(() => {
            this.activeLaneCounts[lane] -= 1;
            this.activeTurnDescriptions.delete(threadId);
          });
        },
        this.maxConcurrentSessions(),
        () => this.shuttingDown,
      );
    } finally {
      this.draining = false;
    }
  }

  /**
   * Dedicated path for an `'ambient'` row (phase 5, ADR-0005): a root channel
   * message the agent was never addressed in. No thread-ownership guard
   * applies here — {@link handleInbound} already skipped it for this kind, and
   * rightly so, since an ambient message IS the root of its own thread.
   *
   * Three gates, strictly in this order, and the reasoning is cost first:
   *
   * 1. **Throttle budget, BEFORE any session** (task requirement): a `canSend`
   *    check only (never `record` here) — spending the judge session's money
   *    when there is no slot to interject into anyway would be paying to
   *    reach a conclusion that costs nothing to reach without a session.
   * 2. **Relevance judge**: one `fast`-tier, `max_turns: 1`, NO-tool session
   *    (no `--mcp-config`, no plugin dirs — mirrors {@link reformulate}'s
   *    proven "no tool bridge" shape) that answers PASS or
   *    `INTERJECT: <phrase>`. This is the only `claude` session this path may
   *    ever spend money on.
   * 3. **Send decision**: the throttle slot is consumed (`record`) only AFTER
   *    the judge said INTERJECT and the reply is about to be posted — the
   *    same "commit after the real send, never on the check" rule
   *    {@link DeferredQueue.commit} documents (phase 3 lesson).
   *
   * Every branch always terminates the row `'done'`: a judged-and-passed (or
   * malformed, or throttled) ambient message is not failed work to retry, it
   * is a decision not to speak.
   */
  private async ambientTurn(row: InboxRow): Promise<void> {
    const inbox = this.requireInbox();
    const now = new Date();

    if (!this.proactiveThrottle.canSend(now)) {
      await this.append('ambient.skipped_throttle', {
        messageId: row.id,
        channelId: row.channel_id,
      });
      inbox.complete(row.id, 'done');
      return;
    }

    // Review fix (phase 6): the relevance-judge session below is a real
    // `claude` spawn, so it must clear the same budget gate `runTurn` clears
    // BEFORE its own spawn -- otherwise a contentious day/month cap (or
    // 24/7 ambient traffic) keeps paying for judge sessions after the cap is
    // hit. An ambient message that cannot be judged is not failed work to
    // retry -- like every other branch of this method it is a decision not
    // to speak, so it completes 'done' (same terminal outcome as
    // `ambient.skipped_throttle` above), not 'deferred'.
    const gate = await this.budget.assertBudgetAllowsSpawn('ambient', {
      messageId: row.id,
      channelId: row.channel_id,
    });
    if (!gate.allowed) {
      await this.append('ambient.skipped_budget', {
        messageId: row.id,
        channelId: row.channel_id,
      });
      inbox.complete(row.id, 'done');
      return;
    }

    const backend = new ClaudeCliBackend({
      claudeBinary: this.binary,
      configDir: this.configDir,
      cwd: this.options.workspaceCwd,
      // Empty policy, exactly like `reformulate`'s fast-tier pass: no
      // `mcpConfigPath` and no `pluginDirs` below means no MCP server and no
      // skill plugin is ever spawned for this session, so there is no tool to
      // reach for in the first place, whatever the settings allow in theory.
      settings: buildClaudeSettings({ auto: [], ask: [], deny: [] }, this.protectedPaths),
      model: MODEL_BY_TIER,
      timeoutMs: this.options.claudeRunTimeoutMs,
    });

    const chunks: string[] = [];
    let failed = false;
    let costUsd = 0;
    try {
      await this.runBackend(
        backend,
        {
          prompt: buildAmbientJudgePrompt(this.options.config, row.text),
          cwd: this.options.workspaceCwd,
          tier: 'fast',
          maxTurns: 1,
        },
        (event) => {
          if (event.kind === 'text') chunks.push(event.text);
          if (event.kind === 'error') failed = true;
          if (event.kind === 'done') costUsd = event.costUsd;
        },
      );
    } catch (error) {
      failed = true;
      await this.append('ambient.judge.error', {
        messageId: row.id,
        channelId: row.channel_id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const verdict = failed ? null : parseAmbientVerdict(chunks.join(''));

    if (verdict === null) {
      await this.append('ambient.malformed', {
        messageId: row.id,
        channelId: row.channel_id,
        costUsd,
      });
      await this.budget.recordSpend(row.id, costUsd);
      inbox.complete(row.id, 'done');
      return;
    }

    if (verdict.kind === 'pass') {
      await this.append('ambient.pass', {
        messageId: row.id,
        channelId: row.channel_id,
        costUsd,
      });
      await this.budget.recordSpend(row.id, costUsd);
      inbox.complete(row.id, 'done');
      return;
    }

    // INTERJECT: reply IN THE THREAD of the triggering message (its own
    // messageId is the thread root, since an ambient message carries no
    // thread of its own), same voice lint every outbound reply gets.
    const { text: finalText, violations, passes } = await this.applyVoiceLint(verdict.text);
    if (violations.length > 0) {
      await this.append('voice.lint.failed', {
        passes,
        rules: violations.map((violation) => violation.rule),
      });
    }
    if (this.channel !== null) {
      await this.channel.post({ channelId: row.channel_id, threadId: row.id, text: finalText });
    } else {
      this.print(finalText);
    }
    // Consume the slot only now that the message is really going out.
    this.proactiveThrottle.record(now);
    await this.append('slack.message.out', {
      channelId: row.channel_id,
      threadId: row.id,
      text: truncateForJournal(finalText),
      length: finalText.length,
      fallback: false,
      voicePasses: passes,
      ambient: true,
    });
    await this.append('ambient.interjected', {
      messageId: row.id,
      channelId: row.channel_id,
      costUsd,
    });
    await this.budget.recordSpend(row.id, costUsd);
    inbox.complete(row.id, 'done');
  }

  private async runTurn(row: InboxRow, threadId: string): Promise<void> {
    const inbox = this.requireInbox();
    // The session id is the CLI's to mint: it is passed back in the `done`
    // event of the first run and only then bound to the thread. Pre-inventing
    // one here would record an id the CLI never used, and the next turn's
    // `--resume` would fail with "no conversation found".
    const resumeId = inbox.getSession(threadId)?.session_id;

    // Fail closed BEFORE the spawn, for every caller — a human in Slack as
    // much as the autonomy loop. The message is completed (not requeued): a
    // turn nobody can pay for is not pending work, and leaving it queued would
    // replay it on every heartbeat until the budget resets.
    const gate = await this.budget.assertBudgetAllowsSpawn('turn', {
      messageId: row.id,
      threadId,
      channelId: row.channel_id,
      userId: row.user_id,
    });
    if (!gate.allowed) {
      const remaining = this.options.company?.remaining(this.agent) ?? null;
      await this.append('budget.exhausted', {
        messageId: row.id,
        threadId,
        channelId: row.channel_id,
        userId: row.user_id,
        day: remaining?.day ?? null,
        month: remaining?.month ?? null,
        task: remaining?.task ?? null,
      });
      // The day/month window itself, as a distinct structured event, is
      // journaled by `assertBudgetAllowsSpawn` (below `remaining` numbers
      // above already say "which cap"; `budget.exceeded` adds {window,
      // capUsd, spentUsd, kind} for a dashboard/journal reader).
      inbox.complete(row.id, 'failed');
      await this.emitHostNotice(row.channel_id, threadId, gate.refusal);
      return;
    }

    await this.append('session.start', {
      messageId: row.id,
      threadId,
      sessionId: resumeId ?? null,
      resumed: resumeId !== undefined,
    });

    this.currentContext = { channelId: row.channel_id, threadId };
    this.currentMessageId = row.id;
    this.repliedThisTurn = false;

    // The deny rules keeping this agent out of its colleagues' directories are
    // an enumeration, so they are rebuilt here — right before the spawn — and
    // not once at startup: `aziz agent create` can add a colleague at any time.
    try {
      await this.refreshForeignAgentDirs();
      // Pick up anything `memory_note` (or last night's retro) wrote since the
      // previous turn; the digest must not be a startup snapshot.
      await this.refreshMemoryDigest();
      // Mémoire v2 §4: and then look up what THIS message is about. `row.text`
      // is the whole trigger — a Slack/mail message, or the task ancestry the
      // autonomy loop composed (title and description included), which is
      // exactly the "titre de tâche/projet" the plan asks for.
      await this.refreshContextRecall(row.text);
    } catch (error) {
      // Fail closed: a session whose isolation rules could not be rebuilt does
      // not run at all.
      inbox.complete(row.id, 'failed');
      await this.append('session.failed', {
        messageId: row.id,
        threadId,
        sessionId: null,
        error: `cannot prepare the session (deny rules / memory digest): ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      this.currentContext = null;
      this.currentMessageId = null;
      return;
    }

    // Plan point 3 (docs/plans/agents-behavior.md, volet 2): a real
    // conversation trigger routes on `tier_conversation`, an autonomy/playbook
    // turn keeps the profile's own `tier`.
    const isConversationTurn = isConversationRow(row);

    // Plan point 1: the FIRST turn of a NEW session (no resume) on an
    // EXISTING thread (`thread_id` set and different from this message's own
    // id — the id would be the thread root otherwise) gets the thread's real
    // history prefixed to the user prompt. Never for a resumed session: the
    // `--resume` already carries the rest of the conversation.
    const isNewSessionOnExistingThread =
      resumeId === undefined && row.thread_id !== null && row.thread_id !== row.id;
    const historyPrefix = isNewSessionOnExistingThread
      ? await this.fetchThreadHistoryPrefix(row, threadId)
      : '';

    // Plan point 2: the team digest is recomputed every conversation turn,
    // exactly like the memory digest, and only when a company is present.
    // Never for autonomy/playbook turns — those already carry their own task
    // ancestry, and journaled work is not the audience this digest is for.
    const teamBrief =
      isConversationTurn && this.options.company != null
        ? await buildTeamBrief(
            this.options.company,
            this.agent,
            this.options.config.slack.peer_agents.map((peer) => peer.name),
            this.journal,
          ).catch(async (error: unknown) => {
            await this.append('team_brief.unavailable', {
              error: error instanceof Error ? error.message : String(error),
            });
            return '';
          })
        : '';

    const backend = new ClaudeCliBackend({
      claudeBinary: this.binary,
      configDir: this.configDir,
      cwd: this.options.workspaceCwd,
      settings: buildClaudeSettings(this.levelPolicy, this.protectedPaths, this.extraDeny),
      mcpConfigPath: await this.writeMcpConfig(row.channel_id, threadId),
      permissionPromptTool: PERMISSION_PROMPT_TOOL,
      model: MODEL_BY_TIER,
      timeoutMs: this.options.claudeRunTimeoutMs,
      // DÉFAUT 1: this is the only backend built with a permission-prompt
      // tool, hence the only one that can leave the CLI blocked on a human
      // approval — the run-timeout watchdog must not count that wait.
      isPaused: () => this.gate?.hasPending() ?? false,
      consoleDir: this.consoleDir(),
      // Acquired skills, RE-HASHED against the lock right now (not at boot),
      // and loaded for this run only.
      pluginDirs: await this.currentPluginDirs(),
    });

    const texts: string[] = [];
    let failed = false;
    // Distinguishes "the provider's quota is exhausted" from "this run is
    // actually broken" in the journaled verdict (rev. 2, §7 follow-up): a
    // demo whose success criterion is "task carried to completion" cannot
    // otherwise tell a rate-limited role from a genuinely failing one. A
    // policy violation always wins this over a rate limit — it is never
    // "just" a quota hit.
    let failureReason: 'rate_limited' | 'error' | null = null;
    // The last `error` event's message, kept for the DÉFAUT 2 circuit
    // breaker's task note (`AutonomyLoop.recordTurnOutcome`): the run-level
    // `error` events are journaled individually as they stream, but the note
    // needs the one that actually ended the turn.
    let lastErrorMessage: string | undefined;
    let ranSessionId = resumeId ?? '';
    let costUsd = 0;
    const pending: Promise<void>[] = [];
    const onEvent = (event: ExecutionEvent): void => {
      if (event.kind === 'text') {
        texts.push(event.text);
      }
      if (event.kind === 'error') {
        failed = true;
        lastErrorMessage = event.message;
        if (failureReason !== 'error') {
          failureReason = isRateLimitError(event.message) ? 'rate_limited' : 'error';
        }
        // A provider rate limit suspends the autonomy loop rather than
        // letting it re-enqueue into a wall (rev. 2, §7).
        const autonomy = this.autonomy;
        if (autonomy !== undefined) {
          pending.push(autonomy.observeExecutionEvent(event));
        }
      }
      if (event.kind === 'done') {
        costUsd = event.costUsd;
        if (event.sessionId.length > 0) {
          ranSessionId = event.sessionId;
        }
      }
      pending.push(this.journalExecutionEvent(row.id, event));

      // Defence in depth: a denied tool appearing on the stream means the run
      // reached for something the host would never approve. Nothing can be
      // undone at this point — alarm, then stop the session.
      if (event.kind === 'tool_use') {
        const violation = detectPolicyViolation(this.policy, event);
        if (violation !== null) {
          failed = true;
          failureReason = 'error';
          pending.push(
            this.append('policy.violation.detected', {
              messageId: row.id,
              threadId,
              ...violation,
              ...safeToolInput(event.input),
            }).then(() => backend.interruptAll()),
          );
        }
      }
    };

    try {
      const spawnContext = await this.sessionSpawnContext();
      await this.runBackend(
        backend,
        {
          ...(resumeId === undefined ? {} : { sessionId: resumeId }),
          prompt: `${historyPrefix}${buildUserPrompt(
            row,
            peerByUserId(row.user_id, this.options.config.slack.peer_agents)?.name,
          )}`,
          systemPrompt: buildAgentSystemPrompt(
            this.options.config,
            this.voiceGuide,
            this.memory.digestText(),
            teamBrief,
            this.memory.recallText(),
          ),
          cwd: this.options.workspaceCwd,
          tier: turnTier(this.options.config, isConversationTurn),
          maxTurns: this.options.config.limits.max_turns_per_task,
          budgetUsd: this.budget.taskBudgetUsd(),
        },
        onEvent,
        spawnContext.env,
        this.sessionEnv.claudeTokenDelivery(spawnContext.claudeToken),
      );
      await Promise.all(pending);

      // Chat mode has no other surface: if the model answered in prose
      // instead of calling slack_reply, the human still gets the answer,
      // through the same lint + journal path.
      if (!failed && !this.repliedThisTurn && this.channel === null) {
        const text = texts.join('').trim();
        if (text.length > 0) {
          await this.emitReply(row.channel_id, threadId, text, true);
        }
      }

      // Peer exchange counter, other half (phase 5, findings review §2): the
      // inbound peer message that triggered this turn was already counted by
      // `passesPeerGates` (step 4). Counting only inbound turns means each
      // side of a ping-pong only sees every OTHER message, so a two-agent
      // conversation runs to ~2x `peer_exchange_limit` messages before either
      // side stops — twice the intended bound, and reached with no shared
      // storage (each agent still writes only its own inbox). Counting this
      // agent's own reply here too, when it was posted in answer to a peer,
      // means each side advances its own counter once per round-trip instead
      // of once every two, so the pair now stops at ~`peer_exchange_limit`
      // TOTAL messages, not double it. The next inbound peer message's
      // hold-check (`passesPeerGates` step 2) is what turns a limit crossed
      // here into the actual stop — this call only counts.
      if (this.repliedThisTurn && isPeerUser(row.user_id, this.options.config.slack.peer_agents)) {
        const count = inbox.bumpPeerExchange(threadId);
        await this.append('peer.exchange_reply_counted', {
          threadKey: threadId,
          channelId: row.channel_id,
          messageId: row.id,
          count,
        });
      }

      if (ranSessionId.length > 0) {
        inbox.bindSession(threadId, row.channel_id, ranSessionId);
        if (resumeId === undefined) {
          await this.append('session.bound', { threadId, sessionId: ranSessionId });
        }
      }
      // Phase 8, subscription resilience (task point 1a): a rate-limited
      // verdict never terminates the message `failed` — it is parked
      // `deferred` until the suspension's `resumeAt`, and the SAME turn that
      // detected the limit is what raises the suspension itself.
      if (failed && failureReason === 'rate_limited') {
        await this.suspendTurnForRateLimit(row, threadId);
      } else {
        inbox.complete(row.id, failed ? 'failed' : 'done');
      }
      inbox.touchSession(threadId);
      // A rate limit gets its own event TYPE, not just a `reason` field: an
      // eval's `journal_has` check (packages/evals) only ever compares
      // `event.type`, so a quota hit hidden in `data.reason` would still read
      // as an indistinguishable failure to any automated grader — exactly
      // the ambiguity this fix exists to remove.
      const eventType = !failed
        ? 'session.done'
        : failureReason === 'rate_limited'
          ? 'session.rate_limited'
          : 'session.failed';
      await this.append(eventType, {
        messageId: row.id,
        threadId,
        sessionId: ranSessionId.length > 0 ? ranSessionId : null,
        ...(failed ? { reason: failureReason ?? 'error' } : {}),
      });
      // Spend is booked once the turn is COMPLETE (rev. 2, §13), never
      // mid-run: a partially executed turn must not consume the day's budget
      // twice if it is retried.
      await this.budget.recordSpend(row.id, costUsd);
      // DÉFAUT 2 circuit breaker: a rate-limited failure is the provider's
      // fault, not the task's (see `AutonomyLoop.recordTurnOutcome`), so it is
      // excluded here exactly like the `ratelimit.backoff` path already
      // excludes it from being "just another failure".
      await this.recordTaskOutcome(
        row.id,
        !failed ? 'success' : failureReason === 'rate_limited' ? null : 'failure',
        lastErrorMessage,
      );
    } catch (error) {
      await Promise.all(pending.map((p) => p.catch(() => undefined)));
      const message = error instanceof Error ? error.message : String(error);
      const reason = failureReason ?? (isRateLimitError(message) ? 'rate_limited' : 'error');
      if (reason === 'rate_limited') {
        await this.suspendTurnForRateLimit(row, threadId);
      } else {
        inbox.complete(row.id, 'failed');
      }
      await this.append(reason === 'rate_limited' ? 'session.rate_limited' : 'session.failed', {
        messageId: row.id,
        threadId,
        sessionId: ranSessionId.length > 0 ? ranSessionId : null,
        error: message,
        reason,
      });
      await this.recordTaskOutcome(
        row.id,
        reason === 'rate_limited' ? null : 'failure',
        lastErrorMessage ?? message,
      );
    } finally {
      this.currentContext = null;
      this.currentMessageId = null;
    }
  }

  /**
   * DÉFAUT 2 circuit breaker: report a turn's outcome to the autonomy loop so
   * it can update the per-task consecutive-failure count (and open the
   * circuit — task `blocked` — once it reaches
   * `autonomy.max_consecutive_failures`). `null` means "do not count this
   * outcome at all" (a rate limit), matching {@link recordTurnOutcome}'s
   * contract.
   */
  private async recordTaskOutcome(
    messageId: string,
    outcome: 'success' | 'failure' | null,
    lastError: string | undefined,
  ): Promise<void> {
    const autonomy = this.autonomy;
    if (autonomy === undefined || outcome === null) {
      return;
    }
    try {
      await autonomy.recordTurnOutcome(messageId, outcome, lastError);
    } catch (error) {
      await this.append('autonomy.circuit_breaker.failed', {
        messageId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Journal one execution event. Tool traffic is compressed to names, key
   * names and sizes: tool inputs and results routinely carry file contents,
   * command lines and credentials, and the journal must never become a
   * secret sink.
   */
  private journalExecutionEvent(messageId: string, event: ExecutionEvent): Promise<void> {
    const base = { messageId };
    switch (event.kind) {
      case 'tool_use':
        return this.append('tool.call', {
          ...base,
          tool: event.tool,
          ...safeToolInput(event.input),
        });
      case 'tool_result':
        return this.append('tool.result', { ...base, tool: event.tool, ok: event.ok });
      case 'text':
        return this.append('session.text', { ...base, textLength: event.text.length });
      case 'error':
        return this.append('session.error', { ...base, error: event.message });
      case 'done':
        return this.append('session.usage', {
          ...base,
          sessionId: event.sessionId,
          costUsd: event.costUsd,
          turns: event.turns,
        });
      case 'timeout_paused':
        return this.append('session.timeout.paused', base);
      case 'timeout_resumed':
        return this.append('session.timeout.resumed', { ...base, waitedMs: event.waitedMs });
    }
  }

  // -------------------------------------------------------------------------
  // Prompt construction
  // -------------------------------------------------------------------------

  /**
   * Thread-history prefix for the FIRST turn of a NEW session on an EXISTING
   * thread (plan point 1). Delegates to {@link buildThreadHistoryPrefix},
   * which never touches the journal itself — its `onUnavailable`/`onInjected`
   * hooks are what let it stay a pure, directly testable function while this
   * wrapper is what actually records the outcome (plan point 4: "vérifie via
   * le journal").
   */
  private async fetchThreadHistoryPrefix(row: InboxRow, threadId: string): Promise<string> {
    return buildThreadHistoryPrefix(
      this.channel,
      row,
      threadId,
      this.selfUserId(),
      this.options.config.slack.peer_agents,
      {
        onUnavailable: (error) =>
          this.append('thread.history_unavailable', {
            threadId,
            channelId: row.channel_id,
            error: error instanceof Error ? error.message : String(error),
          }),
        onInjected: (info) =>
          this.append('thread.history_injected', {
            threadId,
            channelId: row.channel_id,
            ...info,
          }),
      },
    );
  }

  /**
   * Everything the next `claude` child gets through `extraEnv`. Public so a
   * test can assert on the environment a child REALLY receives without paying
   * for a session. Implemented by {@link SessionEnvironment}.
   */
  async sessionChildEnv(): Promise<Record<string, string>> {
    return this.sessionEnv.childEnv();
  }

  /** The child environment and the Claude token of one spawn, in ONE call. See {@link SessionEnvironment.spawnContext}. */
  async sessionSpawnContext(): Promise<{
    env: Record<string, string>;
    claudeToken: string | null;
  }> {
    return this.sessionEnv.spawnContext();
  }

  /** The environment the session's MCP servers are spawned with. See {@link SessionEnvironment.mcpServerEnv}. */
  mcpServerEnv(channelId: string, threadId: string): Record<string, string> {
    return this.sessionEnv.mcpServerEnv(channelId, threadId);
  }

  /** Write the session's 0600 MCP configuration and return its path. See {@link SessionEnvironment.writeMcpConfig}. */
  async writeMcpConfig(channelId: string, threadId: string): Promise<string> {
    return this.sessionEnv.writeMcpConfig(channelId, threadId);
  }

  /**
   * The plugin directories of the next spawn: one per skill whose installed
   * tree still matches `skills.lock.json`.
   *
   * Recomputed before EVERY spawn for two independent reasons:
   *
   * - a skill acquired during turn N must be loadable at turn N+1 without
   *   restarting the host — the entire user-visible point of `skill_acquire`;
   * - `SkillAcquirer.pluginDirs` RE-HASHES each installed tree against the
   *   lock at that moment (phase 4 review, blocker 2). A plugin edited after
   *   boot is quarantined and dropped from the list being built, so it never
   *   reaches the session it was edited for. Start-up verification alone left
   *   a window as long as the host's uptime.
   */
  private async currentPluginDirs(): Promise<string[]> {
    const skills = this.skills;
    if (skills === undefined) {
      return [];
    }
    try {
      return await skills.pluginDirs();
    } catch (error) {
      // Fail open on the *feature*, closed on nothing: a plugin list that
      // cannot be read means the session runs without its acquired skills,
      // never with an unverified one.
      await this.append('skill.plugindirs.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  // -------------------------------------------------------------------------
  // Voice lint + delivery
  // -------------------------------------------------------------------------

  /**
   * Deliver a message the HOST wrote, with no voice lint.
   *
   * {@link emitReply}'s lint can cost a `fast`-tier reformulation session, and
   * the one notice that must never spend money is "there is no money left".
   * The host's own wording is fixed and reviewed here, so there is nothing for
   * a lint to correct anyway.
   */
  private async emitHostNotice(channelId: string, threadId: string, text: string): Promise<void> {
    if (this.channel !== null) {
      await this.channel.post({
        channelId,
        ...(threadId.length > 0 ? { threadId } : {}),
        text,
      });
    } else {
      this.print(text);
    }
    await this.append('slack.message.out', {
      channelId,
      threadId: threadId.length > 0 ? threadId : null,
      text: truncateForJournal(text),
      length: text.length,
      fallback: true,
      voicePasses: 0,
      host: true,
    });
  }

  private async emitReply(
    channelId: string,
    threadId: string,
    text: string,
    fallback: boolean,
  ): Promise<void> {
    const { text: lintedText, violations, passes } = await this.applyVoiceLint(text);
    if (violations.length > 0) {
      await this.append('voice.lint.failed', {
        passes,
        rules: violations.map((violation) => violation.rule),
      });
    }

    // Incident 2026-09-07, #4: last line of defence, applied to whatever the
    // voice lint produced -- the system prompt already tells the model not
    // to do this, but a self-name prefix must never actually reach Slack
    // even when the model ignores that instruction.
    const { text: finalText, stripped } = stripSelfNamePrefix(lintedText, [
      this.agent,
      this.options.config.identity.display_name,
      this.options.config.identity.first_name,
    ]);
    if (stripped) {
      await this.append('slack.prefix_stripped', {
        channelId,
        threadId: threadId.length > 0 ? threadId : null,
      });
    }

    if (this.channel !== null) {
      await this.channel.post({
        channelId,
        ...(threadId.length > 0 ? { threadId } : {}),
        text: finalText,
      });
    } else {
      this.print(finalText);
    }

    this.repliedThisTurn = true;
    await this.append('slack.message.out', {
      channelId,
      threadId: threadId.length > 0 ? threadId : null,
      // The outbound text is kept (it is what the agent said, and the audit
      // trail would be worthless without it) but bounded: a long answer can
      // quote a file the agent read, and the journal must stay an index, not
      // a copy of everything that ever passed through. `length` is the full
      // one, so a truncation is always visible.
      text: truncateForJournal(finalText),
      length: finalText.length,
      fallback,
      voicePasses: passes,
    });
  }

  /**
   * Phase-1 lint policy (plan point 12). In channel mode a violation costs a
   * short `fast`-tier reformulation pass, twice at most, then the best
   * version is sent anyway. In chat mode (`channel === null`) there is no
   * reformulation: the violations are appended to the text instead, which
   * keeps `aziz chat` free of a second billed session per message.
   */
  private async applyVoiceLint(
    text: string,
  ): Promise<{ text: string; violations: VoiceViolation[]; passes: number }> {
    const opts = { solicited: true } as const;
    let current = text;
    let violations = lintVoice(current, opts);
    if (violations.length === 0) {
      return { text: current, violations, passes: 0 };
    }

    if (this.channel === null) {
      return { text: annotateVoiceViolations(current, violations), violations, passes: 0 };
    }

    let passes = 0;
    while (violations.length > 0 && passes < MAX_VOICE_PASSES) {
      passes += 1;
      const rewritten = await this.reformulate(current, violations);
      if (rewritten === null) {
        break;
      }
      current = rewritten;
      violations = lintVoice(current, opts);
    }
    return { text: current, violations, passes };
  }

  /** One short `fast`-tier session whose only job is to fix the violations. */
  private async reformulate(text: string, violations: VoiceViolation[]): Promise<string | null> {
    const backend = new ClaudeCliBackend({
      claudeBinary: this.binary,
      configDir: this.configDir,
      cwd: this.options.workspaceCwd,
      settings: buildClaudeSettings({ auto: [], ask: [], deny: [] }, this.protectedPaths),
      model: MODEL_BY_TIER,
    });
    const chunks: string[] = [];
    let failed = false;
    await this.runBackend(
      backend,
      {
        prompt: [
          'Réécris le message ci-dessous pour corriger ces violations du guide de voix :',
          formatViolations(violations),
          'Réponds uniquement avec le message corrigé, sans commentaire.',
          '<message>',
          text,
          '</message>',
        ].join('\n'),
        cwd: this.options.workspaceCwd,
        tier: 'fast',
        maxTurns: 1,
      },
      (event) => {
        if (event.kind === 'text') chunks.push(event.text);
        if (event.kind === 'error') failed = true;
      },
    );
    const rewritten = chunks.join('').trim();
    return failed || rewritten.length === 0 ? null : rewritten;
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private requireInbox(): Inbox {
    const inbox = this.inbox;
    if (inbox === undefined) {
      throw new Error('AgentRuntime: start() must be called before handling messages');
    }
    return inbox;
  }

  private async append(type: string, data: Record<string, unknown>): Promise<void> {
    await this.journal.append({ ts: new Date().toISOString(), agent: this.agent, type, data });
  }
}
