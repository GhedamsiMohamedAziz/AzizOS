/**
 * Everything the `agent-host` process needs to work out *before* it starts:
 * where the agent's files are, which key signs its journal, and whether it
 * runs against Slack or against stdin/stdout.
 *
 * Kept apart from `main.ts` so it is ordinary, directly testable code: the
 * process shell around it (signal handlers, the stdin loop, `process.exit`)
 * is not.
 */

import { randomBytes } from 'node:crypto';
import { lstat, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentConfig, ChannelPort, InboundMessage, OutboundMessage, Vault } from '@aziz/core';
import {
  MAIL_APP_PASSWORD,
  MAIL_USER,
  resolveMailEndpoints,
  readGlobalConfigSection,
  resolveRequireAuthResults,
} from '@aziz/core';

import { MAIL_CHANNEL, MailChannelPort } from './mail/mail-port.js';
import type { OtelConfig } from './otel.js';
import { SlackChannelPort } from './slack/slack-port.js';

/** Vault key holding the journal's HMAC key, hex-encoded. */
export const JOURNAL_HMAC_KEY = 'JOURNAL_HMAC_KEY';

/**
 * Vault key holding the agent's Claude subscription OAuth token, produced by
 * `claude setup-token` on the operator's machine (phase-2 plan rev. 2, §2).
 * The runtime injects it as `CLAUDE_CODE_OAUTH_TOKEN` in the environment of
 * each `claude` child — the container mode's answer to a login flow that
 * needs an interactive TTY nobody has inside a container.
 */
export const CLAUDE_OAUTH_TOKEN = 'CLAUDE_OAUTH_TOKEN';

/** The channel id and thread id used by local `aziz chat` sessions. */
export const LOCAL_CHANNEL_ID = 'local';

/** Paths inside an agent directory (`$AZIZ_AGENT_DIR`). */
export interface AgentDirLayout {
  agentYaml: string;
  voiceMd: string;
  secretsAge: string;
  ageKey: string;
  stateDir: string;
  journal: string;
  hostPid: string;
  /** 0600 file holding the host's MODEL token, handed to the child's MCP servers. */
  hostToken: string;
  /**
   * 0600 file holding the host's OPERATOR token (threat model C2), read by
   * `aziz approvals`, the dashboard and the supervisor. Never handed to the
   * `claude` child.
   */
  operatorToken: string;
  /** The agent's own SQLite memory (phase 3, decision 4). */
  memory: string;
  /** Touched every 30 s in idle (container) mode; the image HEALTHCHECK reads its freshness. */
  heartbeat: string;
  workspace: string;
}

/**
 * Compute the layout of an agent directory.
 *
 * ```
 * <agentDir>/
 *   agent.yaml           validated with parseAgentConfig
 *   voice.md             injected in the system prompt
 *   secrets.age          the agent's vault
 *   identity/age.key     the age identity opening that vault
 *   workspace/           cwd of every claude session
 *   state/               0700: audit.ndjson, aziz.sqlite, host.sock, host.pid
 * ```
 */
export function agentDirLayout(agentDir: string): AgentDirLayout {
  const stateDir = join(agentDir, 'state');
  return {
    agentYaml: join(agentDir, 'agent.yaml'),
    voiceMd: join(agentDir, 'voice.md'),
    secretsAge: join(agentDir, 'secrets.age'),
    ageKey: join(agentDir, 'identity', 'age.key'),
    stateDir,
    journal: join(stateDir, 'audit.ndjson'),
    hostPid: join(stateDir, 'host.pid'),
    hostToken: join(stateDir, 'host.token'),
    operatorToken: join(stateDir, 'operator.token'),
    memory: join(stateDir, 'memory.sqlite'),
    heartbeat: join(stateDir, 'heartbeat'),
    workspace: join(agentDir, 'workspace'),
  };
}

/**
 * The OTHER agents' directories under `$AZIZ_HOME/agents/` (revision 2 §3).
 *
 * They become non-negotiable `deny` rules (see `foreignAgentDenyRules`): one
 * agent must never read a colleague's vault, age identity or journal. The
 * agent's own directory is excluded — it is protected separately, and more
 * narrowly, by `protectedDenyRules`, which leaves its workspace usable.
 *
 * ## Why this is an enumeration and not a glob
 *
 * The natural rule would be `deny Read(<azizHome>/agents/**)` with the agent's
 * own directory excluded. Claude Code's permission globs have no exclusion
 * form, and that rule matches the agent's OWN directory too — including the
 * `workspace/` it must be able to read and write. There is no "all but one"
 * pattern, so "all but one" has to be spelled out.
 *
 * ## Why it must be refreshed
 *
 * The list is a snapshot of who exists *right now*. An agent created after it
 * is taken is not in the deny list, so the rules are recomputed before every
 * spawn ({@link AgentRuntime}), not once at startup. The residual window is
 * one turn wide: an agent created *while* a session is already running is not
 * denied to that session. Closing it entirely needs a permission syntax with
 * exclusions, which does not exist.
 *
 * ## Fail-closed
 *
 * An `agents/` directory that exists but cannot be read is an **error**, not
 * an empty list. Returning `[]` there would silently produce a host with no
 * foreign-agent deny rules at all — the exact configuration this function
 * exists to prevent — from a transient permissions problem. Refusing to start
 * is loud, recoverable, and cannot be mistaken for "there are no colleagues".
 * A `agents/` directory that does not exist (ENOENT) genuinely means no
 * colleagues, and yields `[]`.
 *
 * @param azizHome - `$AZIZ_HOME`, or `undefined` when the host runs outside one.
 * @param agentName - The agent this host serves.
 * @throws When `$AZIZ_HOME/agents/` exists but cannot be listed.
 */
export async function resolveForeignAgentDirs(
  azizHome: string | undefined,
  agentName: string,
): Promise<string[]> {
  if (azizHome === undefined || azizHome.trim() === '') {
    return [];
  }
  const agentsDir = join(azizHome, 'agents');
  let entries;
  try {
    entries = await readdir(agentsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw new Error(
      `cannot enumerate ${agentsDir} to build the foreign-agent deny rules: ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `Refusing to start without them.`,
      { cause: error },
    );
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== agentName)
    .map((entry) => join(agentsDir, entry.name))
    .sort();
}

/**
 * Thrown when `$AZIZ_PLAYBOOKS_DIR` / `$AZIZ_SKILLS_CATALOG` names something
 * that cannot be trusted as an override. Refuses to use it — see
 * {@link checkOverride} for why this is a hard refusal rather than a silent
 * fall-through to the built-in candidates.
 */
export class InsecureProductOverrideError extends Error {
  constructor(envVar: string, path: string, detail: string) {
    super(`refusing ${envVar}=${path}: ${detail}`);
    this.name = 'InsecureProductOverrideError';
  }
}

/**
 * M3: validate a `$AZIZ_PLAYBOOKS_DIR` / `$AZIZ_SKILLS_CATALOG` OVERRIDE
 * before {@link resolveProductPath} trusts it. These two variables pick the
 * playbook corpus (deliberately un-fenced content an autonomous task may
 * read) and the skills-catalogue TRUST ROOT (`skill_acquire`'s allowlist of
 * installable code) — an attacker who can set an env var on the host process
 * therefore chose what the agent acquires, and the previous check (a bare
 * `stat`, which FOLLOWS symlinks) proved nothing about the override itself,
 * only about whatever it ultimately pointed at.
 *
 * The threat model offers two fixes: ignore the variables outside test, or
 * apply the `lstat` control `otel.ts`'s `readOtelHeaders` already applies to
 * a far less sensitive asset (an OTLP headers file). Ignoring them outside
 * test is the WORSE option here: both variables are load-bearing for the
 * real (no-mock) test suites that point a host at a fixture set —
 * `packages/agent-host/test/fixtures.ts`'s `SKILLS_CATALOG_PATH`,
 * `packages/cli/src/commands/skills.test.ts` and
 * `packages/web/src/dashboard-server.test.ts` all rely on the override
 * working precisely when a test sets it — so disabling it outside
 * `NODE_ENV=test`/`VITEST` would break those suites for no security gain a
 * proper ownership/mode check does not already give for free. `lstat`,
 * never `stat`, exactly like {@link readOtelHeaders}: `stat` reports the
 * *target's* mode, so a trustworthy-looking file behind a world-writable
 * symlink would still pass.
 *
 * Deliberately NARROWER than `@aziz/core`'s `assertSecureAzizHome`, which
 * this mirrors: a KIND mismatch (a file where a directory was expected, or
 * the reverse) is left to the existing `stat`-based candidate loop in
 * {@link resolveProductPath}, which already treats it as "this candidate
 * doesn't qualify, try the next one" rather than a security refusal —
 * changing that would turn an operator's typo (pointing
 * `$AZIZ_PLAYBOOKS_DIR` at the wrong kind of file) into a hard boot failure
 * instead of the existing, intentional degrade-to-"off" behaviour.
 *
 * @returns `'absent'` when the path cannot even be `lstat`ed (fall through
 *   to the built-in candidates — an override that does not exist yet is a
 *   configuration nicety, not an attack); `'ok'` when it is safe to trust.
 * @throws {InsecureProductOverrideError} when the override is a symlink, is
 *   owned by another uid, or is group/world-writable.
 */
async function checkOverride(envVar: string, path: string): Promise<'ok' | 'absent'> {
  let stats;
  try {
    stats = await lstat(path);
  } catch {
    return 'absent';
  }
  const refuse = (detail: string): never => {
    throw new InsecureProductOverrideError(envVar, path, detail);
  };
  if (stats.isSymbolicLink()) {
    refuse('symlinks are refused (the mode of the target proves nothing about the link)');
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    refuse(`owned by uid ${String(stats.uid)}, not the current uid (${String(uid)})`);
  }
  const mode = stats.mode & 0o777;
  if ((mode & 0o022) !== 0) {
    refuse(
      `mode 0${mode.toString(8)} is group- or world-writable -- fix with \`chmod go-w ${path}\``,
    );
  }
  return 'ok';
}

/**
 * Locate a file or directory that is part of the PRODUCT (not of an agent):
 * `playbooks/` and `skills-catalog.json`. Both live at the repository root in
 * a checkout, and next to the deployed `dist/` inside the agent image.
 *
 * Returns the first candidate that exists, or `undefined` — every caller
 * treats "absent" as "that feature is simply off for this host", which is the
 * correct degradation: an unresolvable playbook reference is already inert,
 * and an agent with no catalogue may install nothing at all.
 *
 * @param envVar Name of the override env var, for {@link checkOverride}'s
 *   error message only.
 */
async function resolveProductPath(
  relative: string,
  override: string | undefined,
  kind: 'file' | 'dir',
  envVar: string,
): Promise<string | undefined> {
  // The override is checked SEPARATELY from the built-in candidates below,
  // with `lstat` (M3), and is the only one of the three that can be handed
  // to this process by an attacker rather than shipped with the product —
  // see `checkOverride`. Kind (`file` vs `dir`) is still verified below,
  // alongside the built-in candidates, by falling a vouched-for `override`
  // into the same `stat`-based loop — `checkOverride` only vouches for
  // ownership/symlink/mode, not shape.
  const trimmedOverride = override?.trim();
  const overrideOk =
    trimmedOverride !== undefined &&
    trimmedOverride !== '' &&
    (await checkOverride(envVar, trimmedOverride)) === 'ok';
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(overrideOk && trimmedOverride !== undefined ? [trimmedOverride] : []),
    // Deployed: /app/dist/host-config.js -> /app/<relative>
    join(here, '..', relative),
    // Checkout: packages/agent-host/src/host-config.ts -> <repo>/<relative>
    join(here, '..', '..', '..', relative),
  ];
  for (const candidate of candidates) {
    try {
      // The KIND is checked, not just the existence: `playbooks` must be a
      // directory and `skills-catalog.json` a file. A `stat` that accepted
      // anything meant a stray FILE named `playbooks` next to `dist/` shadowed
      // the real directory one level up and silently turned every playbook
      // reference inert — a wrong candidate is worse than no candidate,
      // because the loop stops at it.
      const stats = await stat(candidate);
      if (kind === 'dir' ? stats.isDirectory() : stats.isFile()) {
        return candidate;
      }
    } catch {
      // Next candidate.
    }
  }
  return undefined;
}

/**
 * The product's `playbooks/` directory (phase 4, decision 1), or `undefined`
 * when this host ships without one. `$AZIZ_PLAYBOOKS_DIR` overrides it, which
 * is how a test points a host at a fixture set.
 */
export function resolvePlaybooksDir(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  return resolveProductPath('playbooks', env['AZIZ_PLAYBOOKS_DIR'], 'dir', 'AZIZ_PLAYBOOKS_DIR');
}

/**
 * The curated `skills-catalog.json` (phase 4, revision 2 §1) — the trust root
 * of `skill_acquire`. `$AZIZ_SKILLS_CATALOG` overrides it.
 */
export function resolveSkillsCatalogPath(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  return resolveProductPath(
    'skills-catalog.json',
    env['AZIZ_SKILLS_CATALOG'],
    'file',
    'AZIZ_SKILLS_CATALOG',
  );
}

/**
 * Read the `otel` section of `$AZIZ_HOME/config.json` (phase 4, revision 2
 * §6), or `undefined` when there is no home, no file, or no section.
 *
 * This is the ONLY place the OTel endpoint can come from: revision 2 §6
 * requires it FROZEN in a file an operator wrote, never inherited from the
 * process environment. `buildOtelEnv` enforces the other half of that rule by
 * never reading `process.env` at all; this function enforces this half by
 * never falling back to it either — a missing file means telemetry off, not
 * "look somewhere else".
 *
 * Fails closed and silently: a `config.json` that is unreadable, malformed, or
 * whose `otel` section fails its schema (`@aziz/core`'s `global-config.ts`)
 * yields `undefined` (no telemetry) rather than aborting the host's start.
 * Telemetry is an observability nicety; refusing to run an agent because a
 * metrics endpoint is mistyped would be a self-inflicted outage.
 */
export async function readOtelConfig(
  azizHome: string | undefined,
): Promise<OtelConfig | undefined> {
  if (azizHome === undefined || azizHome.trim() === '') {
    return undefined;
  }
  const read = await readGlobalConfigSection(azizHome, 'otel');
  if (read.kind !== 'ok') {
    return undefined;
  }
  return {
    endpoint: read.value.endpoint,
    headersFile: read.value.headersFile,
    metricsOnly: read.value.metricsOnly === true,
  };
}

/**
 * Resolve the agent's `CLAUDE_CONFIG_DIR`.
 *
 * An `agent.yaml` without an `accounts.claude` block resolves to `''`, which
 * leaves `CLAUDE_CONFIG_DIR` unset in the child and therefore inherits the
 * subscription login of the user running the host. That is the shape
 * `aziz agent create` produces: pointing a fresh agent at a config dir nobody
 * has ever logged into would make every session fail with "Not logged in".
 * A dedicated login is opt-in through `aziz connect claude`.
 */
export function resolveClaudeConfigDir(config: AgentConfig): string {
  return config.accounts.claude?.config_dir ?? '';
}

/**
 * Read the journal's HMAC key from the vault, generating and storing a fresh
 * 32-byte one on first start. Generating it (rather than defaulting to a
 * constant) means the audit chain is signed from its very first event.
 */
export async function ensureJournalHmacKey(vault: Vault): Promise<Buffer> {
  if (await vault.has(JOURNAL_HMAC_KEY)) {
    return Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex');
  }
  const key = randomBytes(32);
  await vault.set(JOURNAL_HMAC_KEY, key.toString('hex'));
  return key;
}

/**
 * Both channels behind one {@link ChannelPort} (phase 9).
 *
 * The host has exactly one channel seam, and an agent may now legitimately
 * have two mailboxes onto the world: a Slack workspace and an e-mail address.
 * This composite fans `connect`/`disconnect` out to both and ROUTES every
 * outbound act by `channelId` — `mail` goes to the mail port, everything else
 * to Slack — which is possible because the mail adapter stamps that one
 * channel id on every message it delivers ({@link MAIL_CHANNEL}).
 *
 * It is deliberately dumb: no policy, no allowlist, no fallback to "the other
 * channel" when one is missing. A reply addressed to a channel this host does
 * not have is an error the runtime's own gates should already have caught, and
 * silently rerouting a Slack message into someone's inbox would be worse than
 * failing.
 *
 * ## Why it forwards more than `ChannelPort`
 *
 * `openDm`, `selfUserId` and `fetchThreadHistory` are ADDITIONS to the
 * concrete Slack port, not members of the frozen `ChannelPort` contract — the
 * host narrows to them with a `typeof … === 'function'` probe rather than
 * forcing every adapter to implement a Slack-shaped idea.
 *
 * A composite that implements only the frozen interface therefore ANSWERS NO
 * to all three, even when its Slack half answers yes. The visible symptom was
 * every approval of a Slack+mail agent falling back to a public channel post
 * with `approval.dm.unavailable: channel adapter has no openDm` in the
 * journal — the DM path was not broken, it was invisible. The three
 * narrowings are forwarded below, each guarded, so the composite reports
 * exactly the capabilities its Slack half really has.
 */
export class CompositeChannelPort implements ChannelPort {
  private readonly slack: ChannelPort | null;
  private readonly mail: ChannelPort | null;

  constructor(slack: ChannelPort | null, mail: ChannelPort | null) {
    this.slack = slack;
    this.mail = mail;
    // The narrowings are a CAPABILITY PROBE (`typeof … === 'function'`), so a
    // composite with no Slack half must not answer yes to them. The methods
    // live on the prototype, so they are SHADOWED by an own `undefined`
    // property rather than deleted (a `delete` on the instance would be a
    // no-op). Keeping them and throwing instead would report a capability
    // that is not there, turning "this agent has no DMs" into "this agent's
    // DM failed".
    for (const name of ['selfUserId', 'openDm', 'fetchThreadHistory'] as const) {
      const forwarded = (slack as Record<string, unknown> | null)?.[name];
      if (typeof forwarded !== 'function') {
        Object.defineProperty(this, name, { value: undefined, configurable: true });
      }
    }
  }

  async connect(handler: (message: InboundMessage) => Promise<void>): Promise<void> {
    await this.slack?.connect(handler);
    await this.mail?.connect(handler);
  }

  async disconnect(): Promise<void> {
    await this.slack?.disconnect();
    await this.mail?.disconnect();
  }

  async post(message: OutboundMessage): Promise<string> {
    return this.portFor(message.channelId).post(message);
  }

  async react(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.portFor(channelId).react(channelId, messageId, emoji);
  }

  async setStatus(text: string, emoji?: string): Promise<void> {
    // A status is not addressed to a channel, so it goes to every adapter that
    // has a notion of one (the mail port's is a documented no-op).
    await this.slack?.setStatus(text, emoji);
    await this.mail?.setStatus(text, emoji);
  }

  /**
   * The agent's own Slack user id, when the Slack half knows it. `undefined`
   * for a mail-only composite, which is what the caller already handles.
   */
  selfUserId(): string | undefined {
    const slack = this.slack;
    const fn = (slack as { selfUserId?: unknown } | null)?.selfUserId;
    if (typeof fn !== 'function') return undefined;
    const value: unknown = (fn as () => unknown).call(slack);
    return typeof value === 'string' && value !== '' ? value : undefined;
  }

  /** Open (or reopen) the private conversation with `userId`, through Slack. */
  async openDm(userId: string): Promise<string> {
    const slack = this.slack;
    const fn = (slack as { openDm?: unknown } | null)?.openDm;
    if (typeof fn !== 'function') {
      throw new Error('aucun adaptateur Slack : pas de conversation privée possible');
    }
    return (fn as (id: string) => Promise<string>).call(slack, userId);
  }

  /** An existing thread's history, through Slack. */
  async fetchThreadHistory(channelId: string, threadId: string, limit: number): Promise<unknown[]> {
    const slack = this.slack;
    const fn = (slack as { fetchThreadHistory?: unknown } | null)?.fetchThreadHistory;
    if (typeof fn !== 'function') {
      throw new Error("aucun adaptateur Slack : pas d'historique de fil disponible");
    }
    return (fn as (channel: string, thread: string, limit: number) => Promise<unknown[]>).call(
      slack,
      channelId,
      threadId,
      limit,
    );
  }

  private portFor(channelId: string): ChannelPort {
    const port = channelId === MAIL_CHANNEL ? this.mail : this.slack;
    if (port === null) {
      throw new Error(`aucun adaptateur pour le canal ${channelId}`);
    }
    return port;
  }
}

/** What {@link buildChannel} produced: the seam, plus the typed mail adapter. */
export interface BuiltChannel {
  /** What the runtime receives on and replies through, or `null` in chat mode. */
  channel: ChannelPort | null;
  /** The mail adapter, when this agent has a mailbox — `mail_send` needs it typed. */
  mail: MailChannelPort | null;
}

/**
 * Build the agent's channel(s) from what it ACTUALLY HOLDS, never from a flag:
 *
 * - Slack, when both tokens are in the vault;
 * - Mail, when `agent.yaml` has a `mail:` section AND the vault holds
 *   `MAIL_USER` + `MAIL_APP_PASSWORD`;
 * - both, composed behind {@link CompositeChannelPort};
 * - neither — `{ channel: null }`, chat mode.
 *
 * A `mail:` section without credentials (or the reverse) yields NO mail
 * channel, deliberately and silently: half a configuration must never produce
 * a host that retries a doomed IMAP login every poll interval. `aziz connect
 * check <agent> mail` is where an operator learns why.
 */
export async function buildChannel(vault: Vault, config: AgentConfig): Promise<BuiltChannel> {
  const slack =
    (await vault.has('SLACK_BOT_TOKEN')) && (await vault.has('SLACK_APP_TOKEN'))
      ? new SlackChannelPort({
          botToken: await vault.get('SLACK_BOT_TOKEN'),
          appToken: await vault.get('SLACK_APP_TOKEN'),
          allowUsers: config.slack.allow_users,
          // Findings review §7: `peer_agents` is now a functional, independent
          // audibility source (`shouldDeliverInboundMessage`), not merely
          // tolerated through a coincidental `allow_users` entry.
          peerUsers: config.slack.peer_agents.map((peer) => peer.user_id),
          channels: config.slack.channels,
          listen: config.slack.listen,
        })
      : null;

  const mail = await buildMailChannel(vault, config);

  if (slack === null && mail === null) return { channel: null, mail: null };
  if (mail === null) return { channel: slack, mail: null };
  if (slack === null) return { channel: mail, mail };
  return { channel: new CompositeChannelPort(slack, mail), mail };
}

/**
 * The mail adapter, or `null`. Split out of {@link buildChannel} so the
 * "configuration + credentials, or nothing" rule has one place, and so
 * `aziz connect check` can build the same port the host would.
 *
 * @param stateDir Where the `Message-ID` -> thread map is persisted. Defaults
 *   to the agent directory's own `state/`, resolved from `$AZIZ_AGENT_DIR`;
 *   a caller outside a host (the CLI's live check) passes its own.
 */
export async function buildMailChannel(
  vault: Vault,
  config: AgentConfig,
  stateDir?: string,
): Promise<MailChannelPort | null> {
  const mail = config.mail;
  if (mail === undefined) return null;
  if (!(await vault.has(MAIL_USER)) || !(await vault.has(MAIL_APP_PASSWORD))) return null;
  const endpoints = resolveMailEndpoints(mail);
  const resolvedStateDir =
    stateDir ?? agentDirLayout(process.env['AZIZ_AGENT_DIR'] ?? process.cwd()).stateDir;
  return new MailChannelPort({
    address: mail.address,
    displayName: config.identity.display_name,
    user: await vault.get(MAIL_USER),
    password: await vault.get(MAIL_APP_PASSWORD),
    imap: endpoints.imap,
    smtp: endpoints.smtp,
    allowSenders: mail.allow_senders,
    // Threat model H4. Resolved HERE, from the config, so the host and
    // `aziz connect check` build the same port with the same rule.
    requireAuthResults: resolveRequireAuthResults(mail),
    folderProcessed: mail.folder_processed,
    folderIgnored: mail.folder_ignored,
    pollIntervalMs: parseMailPollIntervalMs(mail.poll_interval),
    threadStorePath: join(resolvedStateDir, 'mail-threads.json'),
  });
}

/**
 * `poll_interval` (`45s`/`2m`/`1h`) in milliseconds, floored at 30 s.
 *
 * The floor is not politeness: a consumer provider throttles — and eventually
 * blocks — a client that reconnects every few seconds, and IDLE already makes
 * a short interval pointless where it works. Duplicated rather than imported
 * from `runtime.ts` on purpose: `host-config` must not depend on the runtime,
 * which depends on it.
 */
export function parseMailPollIntervalMs(value: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(value);
  if (match === null) return 120_000;
  const amount = Number(match[1]);
  const unit = match[2];
  const ms = unit === 's' ? amount * 1000 : unit === 'm' ? amount * 60_000 : amount * 3_600_000;
  return Math.max(ms, 30_000);
}

/**
 * Turn one stdin line into an inbound chat message. The whole local session
 * is a single thread, so `aziz chat` resumes the same claude session for
 * every line the user types.
 */
export function chatLineToMessage(line: string, index: number): InboundMessage {
  return {
    channelId: LOCAL_CHANNEL_ID,
    threadId: LOCAL_CHANNEL_ID,
    messageId: `local-${String(index)}-${randomBytes(6).toString('hex')}`,
    userId: 'local',
    text: line,
    kind: 'dm',
  };
}
