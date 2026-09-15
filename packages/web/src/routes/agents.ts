/**
 * Domaine « agents » : la liste, la carte « maintenant », l'avatar et la
 * projection lisible d'un `agent.yaml`.
 *
 * ```
 * GET /api/agents                            un resume par agent, tout droit du disque
 * GET /api/agents/<agent>/now                ce que l'agent fait a cet instant
 * GET /api/agents/<agent>/avatar             son `avatar.svg`, avec sa propre CSP
 * GET /api/config-summary?agent[&resolveChannels=1]
 * ```
 *
 * Aucune de ces routes n'est conditionnee a `admin` : elles ne lisent que des
 * fichiers locaux et le grand livre de la compagnie, et restent donc servies
 * par un dashboard lance sans actions admin.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  azizCliDenyRules,
  pluginWriteDenyRules,
  protectedDenyRules,
  readSuspension,
  skillsLockDenyRules,
  type Suspension,
} from '@aziz/agent-host';
import { lockLiveness, parseAgentConfig } from '@aziz/core';

import { agentRoot, listAgentNames, webAgentPaths, type WebAgentPaths } from '../agents.js';
import { readJournalHmacKey } from '../hmac-key.js';
import { verifyJournalLines, type JournalVerifyStatus } from '../journal-verify.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { SECURITY_HEADERS } from '../server/csp.js';
import {
  openVaultReadOnly,
  pathExists,
  readJournalLinesFromDisk,
  readJournalTailWindow,
  WATCH_TAIL_MAX_BYTES,
} from '../server/disk-read.js';
import { writeJson } from '../server/http.js';
import { isReadOverloadError, type ReadStore } from '../server/read-store.js';
import { readChannelNameCache, resolveChannelNames } from '../slack-channels.js';
import { startOfUtcDayIso, startOfUtcMonthIso } from './costs.js';

export const domain = 'agents';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/agents', role: 'viewer', handler: 'buildAgentSummary' },
  { method: 'GET', path: '/api/agents/<agent>/now', role: 'viewer', handler: 'buildAgentNow' },
  { method: 'GET', path: '/api/agents/<agent>/avatar', role: 'viewer', handler: 'serveAvatar' },
  {
    method: 'GET',
    path: '/api/config-summary',
    role: 'viewer',
    handler: 'buildConfigSummary',
  },
];

export interface AgentSummary {
  name: string;
  /** `'valide' | 'invalide' | 'absent'`. */
  config: 'valide' | 'invalide' | 'absent';
  host: { alive: boolean; pid: number | null };
  lastJournalEventAgeMs: number | null;
  heartbeatAgeMs: number | null;
  verify: JournalVerifyStatus;
  /**
   * `state/suspended.json` (phase 8, subscription resilience), or `null`
   * when the agent is not suspended -- straight off disk, same as every
   * other field here.
   */
  suspended: Suspension | null;
  /**
   * The agent's OWN Slack user id, as `aziz team link` resolved it from a
   * real `auth.test` (`state/slack-identity.json`), or `null` when it was
   * never resolved. Additive (lot « P2/P3 » §3): it is what tells the peers
   * editor which colleagues can actually be declared as a peer -- an agent
   * whose id is unknown cannot be one, because `slack.peer_agents` is keyed
   * by id.
   */
  slackUserId?: string | null;
  /**
   * Whether `avatar.svg` is on disk for this agent (lot « P2/P3 » §4).
   *
   * The dashboard uses it to decide whether to ASK for the avatar at all.
   * Without it every avatar in the UI would be a speculative fetch, and every
   * agent without one would answer 404 -- which the browser logs as a console
   * error on every render, for every agent, forever. A flag on a read the
   * roster already makes costs one `stat` and removes the whole class of noise.
   */
  hasAvatar?: boolean;
}

/**
 * `state/slack-identity.json`'s `user_id`, or `null`.
 *
 * The CLI writes this file (`commands/team.ts`) and reads it back through its
 * own helper; the dashboard reads `$AZIZ_HOME` directly for everything else
 * and does so here too -- `packages/web` must never depend on `packages/cli`.
 */
async function readSlackUserId(paths: WebAgentPaths): Promise<string | null> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(paths.stateDir, 'slack-identity.json'), 'utf8'),
    );
    if (typeof parsed !== 'object' || parsed === null) return null;
    const id = (parsed as Record<string, unknown>)['user_id'];
    return typeof id === 'string' && id !== '' ? id : null;
  } catch {
    return null;
  }
}

/** One agent's full dashboard summary, straight off disk -- no mocks, no cache. */
export async function buildAgentSummary(
  azizHome: string,
  name: string,
  now: number,
): Promise<AgentSummary> {
  const paths = webAgentPaths(azizHome, name);

  let config: AgentSummary['config'] = 'absent';
  if (await pathExists(paths.agentYaml)) {
    try {
      parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      config = 'valide';
    } catch {
      config = 'invalide';
    }
  }

  const host = await lockLiveness(paths.hostPid);

  const lines = await readJournalLinesFromDisk(paths.journal);
  const lastJournalEventAgeMs =
    lines.length > 0 ? now - new Date(lines[lines.length - 1]!.ts).getTime() : null;

  let heartbeatAgeMs: number | null;
  try {
    const st = await stat(paths.heartbeat);
    heartbeatAgeMs = now - st.mtimeMs;
  } catch {
    heartbeatAgeMs = null;
  }

  let verify: JournalVerifyStatus;
  const vault = await openVaultReadOnly(paths);
  if (vault === null) {
    verify =
      lines.length === 0
        ? { status: 'empty' }
        : { status: 'unverifiable', reason: 'coffre illisible (identité absente ou corrompue)' };
  } else {
    let hmacKey: Buffer | undefined;
    try {
      hmacKey = await readJournalHmacKey(vault);
    } catch {
      hmacKey = undefined;
    }
    verify = verifyJournalLines(lines, hmacKey);
  }

  const suspended = await readSuspension(paths.stateDir);

  return {
    name,
    config,
    host,
    lastJournalEventAgeMs,
    heartbeatAgeMs,
    verify,
    suspended,
    slackUserId: await readSlackUserId(paths),
    hasAvatar: await pathExists(join(paths.root, 'avatar.svg')),
  };
}

/**
 * `GET /api/config-summary?agent=` -- a readable projection of the agent's
 * `agent.yaml`, never the file itself.
 *
 * `available: false` means the document is there but does not validate
 * (`detail` carries the parse error): the dashboard still renders the agent's
 * card instead of showing nothing, which is exactly when a viewer most needs
 * to see something. A MISSING file is a 404 at the route level, not this.
 */
export interface ConfigSummaryApiResponse {
  available: boolean;
  /** Set only when `available` is false: `'invalide'`, plus `detail`. */
  error?: string;
  detail?: string;
  role?: string;
  /**
   * The agent's DEFAULT model tier (`high` | `standard` | `fast`), which the
   * host maps to a real Claude model at spawn time (`MODEL_BY_TIER` in
   * `@aziz/agent-host`'s `runtime.ts`: high -> opus, standard -> sonnet,
   * fast -> haiku). This is the per-agent model choice.
   */
  tier?: string;
  /**
   * The tier used for CONVERSATION turns specifically (`agent.yaml`'s
   * `tier_conversation`). Absent when unset, in which case a conversation
   * turn runs at `standard` -- a small-talk exchange must not cost the same
   * as a real task by default.
   */
  tierConversation?: string;
  profile?: string;
  identity?: {
    firstName: string;
    displayName: string;
    email: string;
    timezone: string;
    language: string;
  };
  slack?: {
    connected: boolean;
    channels: string[];
    listen: string[];
    /**
     * `channelId -> name` for the ids this server could name (lot « P2/P3 »
     * §4). Served from the 24 h disk cache on every read; only a request
     * carrying `?resolveChannels=1` ever asks Slack, and only for ids the
     * cache cannot answer. An id absent from this map is displayed as an id,
     * exactly as before.
     */
    channelNames?: Record<string, string>;
    /** `slack.peer_exchange_limit` -- the ceiling the peers editor writes. */
    peerExchangeLimit?: number;
  };
  /**
   * `mail:`, when the agent has one. The OPERATIONAL half only: no address,
   * no provider, no endpoint -- those belong to the Intégrations card, and no
   * credential ever leaves the vault.
   */
  mail?: {
    allowSenders: string[];
    sendPolicy: 'ask' | 'auto';
    autoSendDomains: string[];
    pollInterval: string;
  };
  autonomy?: { level: string; askOnlyFor: string[] };
  policy?: {
    autoCount: number;
    askCount: number;
    denyCount: number;
    deny: string[];
    auto: string[];
    /** Full `policy.auto`/`policy.ask`, for the editor (iteration 4) -- never truncated, same rationale as `deny`. */
    autoAll: string[];
    ask: string[];
    askTimeout: string;
    askTimeouts: Array<{ match: string; timeout: string }>;
    /**
     * Rule strings the HOST injects into `deny` unconditionally, regardless
     * of `agent.yaml` (see `@aziz/agent-host`'s `claude-settings.ts`). The
     * editor shows these as locked/non-removable chips; they are NEVER part
     * of `agent.yaml` itself.
     */
    protectedDeny: string[];
  };
  capabilities?: {
    skillAcquisition: string;
    selfImprovement: string;
    subagents: string;
    codeExec: boolean;
  };
  memory?: { scopes: string[]; nightlyRetro?: string };
  limits?: {
    maxTurnsPerTask: number;
    budgets: { perTask: number; perDay: number; perMonth: number };
  };
  peers?: Array<{ name: string; user_id: string }>;
}

/** `policy.auto` is a working allowlist, often long: only the head is shown. */
const CONFIG_SUMMARY_AUTO_MAX = 12;

/**
 * Build one agent's config summary straight off disk -- the real
 * `agent.yaml`, parsed by `@aziz/core`'s own `parseAgentConfig` (never a
 * hand-rolled YAML read), and the real vault for `slack.connected`. No mocks,
 * no cache.
 *
 * `slack.connected` is PRESENCE ONLY: `AgeFileVault.has` for both Slack keys,
 * never `.get` -- the dashboard has no reason to decrypt a token it will
 * never display.
 *
 * `policy.deny` is returned in FULL and never truncated: a governance rule a
 * viewer cannot see is a governance rule that does not exist for him.
 *
 * @returns `null` when the agent has no `agent.yaml` at all (the caller turns
 *   that into a 404).
 */
export async function buildConfigSummary(
  azizHome: string,
  name: string,
  resolveChannels = false,
): Promise<ConfigSummaryApiResponse | null> {
  const paths = webAgentPaths(azizHome, name);
  if (!(await pathExists(paths.agentYaml))) return null;

  let config;
  try {
    config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  } catch (error) {
    return {
      available: false,
      error: 'invalide',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const vault = await openVaultReadOnly(paths);
  let slackConnected = false;
  if (vault !== null) {
    try {
      slackConnected = (await vault.has('SLACK_BOT_TOKEN')) && (await vault.has('SLACK_APP_TOKEN'));
    } catch {
      slackConnected = false;
    }
  }

  // Channel NAMES. The cache is consulted on every read (it is one small file
  // and no network); Slack itself is asked only when the caller explicitly
  // opted in AND the agent actually has a bot token to ask with. This is the
  // one place the dashboard decrypts a Slack token, and the token is used for
  // exactly one read-only call before it goes out of scope.
  let channelNames: Record<string, string> = {};
  if (config.slack.channels.length > 0) {
    channelNames = await readChannelNameCache(azizHome, config.slack.channels);
    const missing = config.slack.channels.filter((id) => channelNames[id] === undefined);
    if (resolveChannels && missing.length > 0 && vault !== null && slackConnected) {
      try {
        const botToken = await vault.get('SLACK_BOT_TOKEN');
        channelNames = {
          ...channelNames,
          ...(await resolveChannelNames(azizHome, missing, botToken)),
        };
      } catch {
        // No usable token, or an unreadable vault: ids stay ids.
      }
    }
  }

  return {
    available: true,
    role: config.role,
    tier: config.tier,
    ...(config.tier_conversation !== undefined
      ? { tierConversation: config.tier_conversation }
      : {}),
    profile: config.profile,
    identity: {
      firstName: config.identity.first_name,
      displayName: config.identity.display_name,
      email: config.identity.email,
      timezone: config.identity.timezone,
      language: config.identity.language,
    },
    slack: {
      connected: slackConnected,
      channels: config.slack.channels,
      listen: config.slack.listen,
      ...(Object.keys(channelNames).length > 0 ? { channelNames } : {}),
      peerExchangeLimit: config.slack.peer_exchange_limit,
    },
    ...(config.mail !== undefined
      ? {
          mail: {
            allowSenders: config.mail.allow_senders,
            sendPolicy: config.mail.send_policy,
            autoSendDomains: config.mail.auto_send_domains,
            pollInterval: config.mail.poll_interval,
          },
        }
      : {}),
    autonomy: { level: config.autonomy.level, askOnlyFor: config.autonomy.ask_only_for },
    policy: {
      autoCount: config.policy.auto.length,
      askCount: config.policy.ask.length,
      denyCount: config.policy.deny.length,
      deny: config.policy.deny,
      auto: config.policy.auto.slice(0, CONFIG_SUMMARY_AUTO_MAX),
      autoAll: config.policy.auto,
      ask: config.policy.ask,
      askTimeout: config.policy.ask_timeout,
      askTimeouts: config.policy.ask_timeouts.map((entry) => ({
        match: entry.match,
        timeout: entry.timeout,
      })),
      protectedDeny: [
        ...protectedDenyRules(paths.root),
        ...pluginWriteDenyRules(paths.root),
        ...skillsLockDenyRules(paths.root),
        ...azizCliDenyRules(),
      ],
    },
    capabilities: {
      skillAcquisition: config.capabilities.skill_acquisition,
      selfImprovement: config.capabilities.self_improvement,
      subagents: config.capabilities.subagents,
      codeExec: config.capabilities.code_exec,
    },
    memory: { scopes: config.memory.scopes, nightlyRetro: config.memory.nightly_retro },
    limits: {
      maxTurnsPerTask: config.limits.max_turns_per_task,
      budgets: {
        perTask: config.limits.budget_usd.per_task,
        perDay: config.limits.budget_usd.per_day,
        perMonth: config.limits.budget_usd.per_month,
      },
    },
    ...(config.slack.peer_agents.length > 0 ? { peers: config.slack.peer_agents } : {}),
  };
}

// ---------------------------------------------------------------------------
// `GET /api/agents/<name>/now` (lot « P1 produit » §5) -- the one card that
// answers "what is this agent doing RIGHT NOW", assembled from the four
// sources that already hold the answer: the company ledger, the agent's own
// journal, `state/suspended.json`, and the heartbeat file. Read-only, like
// every other builder here.
// ---------------------------------------------------------------------------

/** How much of a message body travels with the card. The full text stays in the journal. */
const NOW_MESSAGE_PREVIEW_CHARS = 200;

/** How far back a failure still counts as "the last error". */
const NOW_ERROR_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Statuses that mean "the agent is on this task right now", in priority order. */
const NOW_ACTIVE_TASK_STATUSES = ['in_progress', 'review'] as const;

/** Journal types that explain why a host is not running. Newest match wins. */
const NOW_STOP_CAUSE_TYPES = new Set([
  'host.stopped',
  'host.fatal',
  'watch.restart.failed',
  'restart.failed',
]);

export interface AgentNowMessage {
  ts: string;
  /** `'in'` (received) or `'out'` (sent). */
  direction: 'in' | 'out';
  /** Slack channel id when the journal carried one -- an id, never a name this server invented. */
  channelId: string | null;
  /** At most {@link NOW_MESSAGE_PREVIEW_CHARS} characters, never the full body. */
  preview: string;
}

export interface AgentNowApiResponse {
  agent: string;
  host: { alive: boolean; pid: number | null };
  heartbeatAgeMs: number | null;
  suspended: Suspension | null;
  /** The task the agent is on, or `null`. `available: false` on `tasks` means no ledger at all. */
  currentTask: {
    id: string;
    title: string;
    status: string;
    projectId: string;
    updatedAt: string;
  } | null;
  lastIn: AgentNowMessage | null;
  lastOut: AgentNowMessage | null;
  spend: { dayUsd: number; monthUsd: number; available: boolean };
  lastError: { ts: string; type: string; detail: string } | null;
  /**
   * Why the host is not running, when it is not: the most recent
   * `host.stopped` / `host.fatal` / `watch.restart.failed` in the journal.
   * `null` while the host is alive, or when the journal says nothing.
   */
  stopCause: { ts: string; type: string; detail: string } | null;
}

/** `data[key]` as a trimmed, bounded string, or `''`. */
function nowPreview(data: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = data[key];
    if (typeof value === 'string' && value.trim() !== '') {
      const text = value.trim();
      return text.length > NOW_MESSAGE_PREVIEW_CHARS
        ? `${text.slice(0, NOW_MESSAGE_PREVIEW_CHARS)}…`
        : text;
    }
  }
  return '';
}

function nowChannelId(data: Record<string, unknown>): string | null {
  const value = data['channelId'] ?? data['channel'];
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * The agent's live picture.
 *
 * SLACK CHANNEL NAMES: the journal records channel IDs, and this route
 * deliberately does NOT resolve them to names. Doing so would mean a Slack
 * API call per card refresh, from a server whose whole contract is "reads
 * local files"; the id is what the journal actually holds, and the front-end
 * already knows how to display one. When a name is wanted, it belongs in the
 * config summary (`agent.yaml`'s `slack.channels`), which is a local read.
 */
export async function buildAgentNow(
  azizHome: string,
  reads: ReadStore,
  agent: string,
  now: number,
): Promise<AgentNowApiResponse> {
  const paths = webAgentPaths(azizHome, agent);
  const host = await lockLiveness(paths.hostPid);

  let heartbeatAgeMs: number | null;
  try {
    heartbeatAgeMs = now - (await stat(paths.heartbeat)).mtimeMs;
  } catch {
    heartbeatAgeMs = null;
  }

  const suspended = await readSuspension(paths.stateDir);

  // One bounded pass over the journal answers three questions at once
  // (last in, last out, last error / stop cause) instead of three reads.
  const lines = await readJournalTailWindow(paths.journal, WATCH_TAIL_MAX_BYTES);
  let lastIn: AgentNowMessage | null = null;
  let lastOut: AgentNowMessage | null = null;
  let lastError: AgentNowApiResponse['lastError'] = null;
  let stopCause: AgentNowApiResponse['stopCause'] = null;
  for (const line of lines) {
    const data = line.data;
    if (line.type === 'message.in') {
      lastIn = {
        ts: line.ts,
        direction: 'in',
        channelId: nowChannelId(data),
        preview: nowPreview(data, ['text', 'body', 'message']),
      };
    } else if (line.type === 'slack.message.out' || line.type === 'message.out') {
      lastOut = {
        ts: line.ts,
        direction: 'out',
        channelId: nowChannelId(data),
        preview: nowPreview(data, ['text', 'body', 'message']),
      };
    }
    if (
      (line.type.endsWith('.failed') || line.type.endsWith('.error')) &&
      now - new Date(line.ts).getTime() <= NOW_ERROR_WINDOW_MS
    ) {
      lastError = {
        ts: line.ts,
        type: line.type,
        detail: nowPreview(data, ['error', 'reason', 'detail']),
      };
    }
    if (NOW_STOP_CAUSE_TYPES.has(line.type)) {
      stopCause = {
        ts: line.ts,
        type: line.type,
        detail: nowPreview(data, ['reason', 'error', 'detail']),
      };
    }
  }
  // A host that is running now was, by definition, not stopped by whatever
  // the journal last recorded -- showing that entry would explain a state the
  // agent is no longer in.
  if (host.alive) stopCause = null;

  let currentTask: AgentNowApiResponse['currentTask'] = null;
  let dayUsd = 0;
  let monthUsd = 0;
  let ledgerAvailable: boolean;
  try {
    const read = await reads.agentNow({
      agent,
      statuses: NOW_ACTIVE_TASK_STATUSES,
      dayStart: startOfUtcDayIso(now),
      monthStart: startOfUtcMonthIso(now),
    });
    ledgerAvailable = read.available;
    if (read.task !== null) {
      currentTask = {
        id: read.task.id,
        projectId: read.task.project_id,
        title: read.task.title,
        status: read.task.status,
        updatedAt: read.task.updated_at,
      };
    }
    dayUsd = read.dayUsd;
    monthUsd = read.monthUsd;
  } catch (error) {
    if (isReadOverloadError(error)) throw error;
    // Écriture concurrente ou lecture corrompue : même repli que `buildCosts`
    // et `buildBudgets` -- dépense nulle, pas de tâche, jamais un 500.
    ledgerAvailable = true;
  }

  return {
    agent,
    host,
    heartbeatAgeMs,
    suspended,
    currentTask,
    lastIn,
    lastOut,
    spend: { dayUsd, monthUsd, available: ledgerAvailable },
    lastError,
    stopCause,
  };
}

/* ---- Dispatch ---- */

function isRoster(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'agents';
}

function isNow(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 4 && s[0] === 'api' && s[1] === 'agents' && s[3] === 'now';
}

function isAvatar(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 4 && s[0] === 'api' && s[1] === 'agents' && s[3] === 'avatar';
}

function isConfigSummary(s: readonly string[], m: string): boolean {
  return m === 'GET' && s.length === 2 && s[0] === 'api' && s[1] === 'config-summary';
}

export function matches(segments: readonly string[], method: string): boolean {
  return (
    isRoster(segments, method) ||
    isNow(segments, method) ||
    isAvatar(segments, method) ||
    isConfigSummary(segments, method)
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, url, segments, method } = ctx;
  const azizHome = ctx.azizHome;

  if (isRoster(segments, method)) {
    const names = await listAgentNames(azizHome);
    const summaries = await Promise.all(
      names.map((name) => buildAgentSummary(azizHome, name, ctx.now)),
    );
    writeJson(res, 200, summaries);
    return;
  }

  // `GET /api/agents/<name>/now` (lot « P1 produit » §5) -- read-only, and
  // deliberately NOT gated on `admin`: same family as `/api/agents`, it only
  // reads local files and the company ledger.
  if (isNow(segments, method)) {
    const agent = segments[2] ?? '';
    try {
      agentRoot(azizHome, agent);
    } catch {
      writeJson(res, 400, { error: `nom d'agent invalide : ${agent}` });
      return;
    }
    if (!(await pathExists(webAgentPaths(azizHome, agent).agentYaml))) {
      writeJson(res, 404, { error: `agent "${agent}" introuvable` });
      return;
    }
    writeJson(res, 200, await buildAgentNow(azizHome, ctx.reads, agent, ctx.now));
    return;
  }

  // `GET /api/agents/<name>/avatar` -- the agent's own `avatar.svg` (lot
  // « P2/P3 » §4). Read-only, token-gated like everything else.
  //
  // The file is GENERATED by AZIZ itself (`writeAvatarSvg`), never uploaded,
  // so it carries no author-supplied markup. It is still served with its own
  // `content-security-policy: default-src 'none'` and it is only ever
  // referenced from an `<img src>` (which never executes script inside an
  // SVG), so a future avatar source could not turn this into an XSS vector.
  if (isAvatar(segments, method)) {
    const agent = segments[2] ?? '';
    let svgPath: string;
    try {
      svgPath = join(agentRoot(azizHome, agent), 'avatar.svg');
    } catch {
      writeJson(res, 400, { error: `nom d'agent invalide : ${agent}` });
      return;
    }
    const svg = await readFile(svgPath, 'utf8').catch(() => null);
    if (svg === null) {
      writeJson(res, 404, { error: `aucun avatar pour « ${agent} »` });
      return;
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'image/svg+xml; charset=utf-8',
      // `default-src` does not cover `frame-ancestors`: state it explicitly
      // (see `bundleContentSecurityPolicy` for why it matters even with
      // `x-frame-options: DENY` already set).
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      // An avatar changes only when a human regenerates it, and the UI
      // invalidates its own cache then; a minute of browser caching keeps a
      // roster of a dozen agents from re-fetching a dozen SVGs every poll.
      'cache-control': 'private, max-age=60',
      'content-length': String(Buffer.byteLength(svg, 'utf8')),
    });
    res.end(svg);
    return;
  }

  // Read-only, and deliberately NOT gated on `admin`: this is the same family
  // as `/api/agents` (it only reads `agent.yaml` and asks the vault whether
  // the Slack keys are there), so it stays available on a dashboard launched
  // with no admin actions at all.
  const agent = url.searchParams.get('agent');
  if (agent === null || agent.trim() === '') {
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  let summary: ConfigSummaryApiResponse | null;
  try {
    // `?resolveChannels=1` is the ONLY thing that lets this route touch the
    // network. The dashboard's polling query never sends it; a one-shot query
    // sent once per agent view does, which warms the 24 h cache every later
    // poll then reads.
    summary = await buildConfigSummary(
      azizHome,
      agent,
      url.searchParams.get('resolveChannels') === '1',
    );
  } catch {
    writeJson(res, 400, { error: `nom d'agent invalide : ${agent}` });
    return;
  }
  if (summary === null) {
    writeJson(res, 404, { error: `agent "${agent}" introuvable : aucun agent.yaml` });
    return;
  }
  writeJson(res, 200, summary);
}
