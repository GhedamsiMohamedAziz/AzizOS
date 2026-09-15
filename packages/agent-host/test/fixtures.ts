/**
 * Shared fixtures for the agent-host end-to-end suites.
 *
 * Lives outside `src/` on purpose: it is test scaffolding, so it must not
 * appear in the published build nor in the coverage denominator (which is
 * scoped to `packages/*&#47;src/**`). It builds *real* things only — a real
 * agent directory on a tmpdir, a real age vault, a real hash-chained
 * journal. There is no fake host, no fake channel and no fake CLI anywhere.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AgeFileVault,
  FileEventJournal,
  parseAgentConfig,
  type AuditEvent,
  type InboundMessage,
} from '@aziz/core';

import { HostClient } from '../src/mcp/socket-client.js';
import type { AgentRuntimeOptions } from '../src/runtime.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** The built MCP server the runtime spawns inside every claude session. */
export const MCP_SERVER_ENTRY = join(packageRoot, 'dist', 'mcp', 'server-main.js');

/**
 * The built `azizco` MCP server (phase 3). Both entry points must be pointed
 * at `dist/` explicitly: under vitest the runtime module is loaded from
 * `src/`, so its default "next to me" resolution would look for a `.js` file
 * that only exists after a build.
 */
export const COMPANY_MCP_SERVER_ENTRY = join(packageRoot, 'dist', 'mcp', 'company-server-main.js');

/** The built `azizsk` MCP server (phase 4). Same "point at dist/" reasoning. */
export const SKILLS_MCP_SERVER_ENTRY = join(packageRoot, 'dist', 'mcp', 'skills-server-main.js');

/**
 * The TEST skill catalogue: the shipped entries plus the local `zzmagictest`
 * fixture the e2e suites acquire.
 *
 * `zzmagictest` used to live in the repository's own
 * `skills-catalog.json`, which meant every operator's dashboard listed a test
 * fixture as an installable skill. The production catalogue is now clean, and
 * the fixture entry lives here instead -- tests point
 * `resolveSkillsCatalogPath()` at this file explicitly (via
 * `$AZIZ_SKILLS_CATALOG` or a `skillsCatalogPath` option) rather than relying
 * on the shipped catalogue to carry their fixture.
 */
export const SKILLS_CATALOG_PATH = join(packageRoot, 'test', 'skills-catalog.test.json');

/** The real, curated catalogue this repository SHIPS (no test fixtures in it). */
export const PRODUCTION_SKILLS_CATALOG_PATH = join(repoRoot, 'skills-catalog.json');

/** Directory holding the two skill fixtures (harmless, and booby-trapped). */
export const SKILL_FIXTURES = join(packageRoot, 'test', 'skills-fixtures');

/** Build the package if the MCP server entry point is missing. */
export function ensureBuilt(): void {
  if (
    existsSync(MCP_SERVER_ENTRY) &&
    existsSync(COMPANY_MCP_SERVER_ENTRY) &&
    existsSync(SKILLS_MCP_SERVER_ENTRY)
  ) {
    return;
  }
  execFileSync('pnpm', ['--filter', '@aziz/agent-host...', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  for (const entry of [MCP_SERVER_ENTRY, COMPANY_MCP_SERVER_ENTRY, SKILLS_MCP_SERVER_ENTRY]) {
    if (!existsSync(entry)) {
      throw new Error(`expected build output at ${entry}`);
    }
  }
}

/** Installed `claude` version, or `null` when the binary is absent. */
export function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** The GitHub repository the phase-3 end-to-end suites really work in. */
export const TEST_REPO = 'GhedamsiMohamedAziz/aziz-test-playground';

/**
 * Every artefact the real GitHub end-to-end creates is named with this
 * prefix, so a run that dies before `afterAll` leaves something a human can
 * recognise and sweep (plan rev. 2, §13).
 */
export const E2E_PREFIX = 'aziz-e2e-';

/**
 * The token of the locally authenticated `gh`, or `null` when `gh` is absent
 * or logged out. This is a REAL credential for a REAL repository: the suites
 * that use it are gated on it and loudly skipped without it.
 */
export function ghToken(): string | null {
  try {
    const token = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Serialise every suite that creates issues on the shared test repository.
 *
 * Two suites do (`watchers.test.ts` and `phase3-e2e.test.ts`) and vitest runs
 * test *files* in parallel, so without this they race — and the race is not
 * cosmetic: the autonomy loop picks its candidate deterministically (lowest
 * id first), so an issue another suite opened a second earlier is the one it
 * would take, and the phase-3 end-to-end would assert against work the agent
 * was never asked to do. A lock file is the mechanism because the contenders
 * are separate processes, not separate tasks in one.
 *
 * A lock older than {@link GITHUB_LOCK_STALE_MS} is broken: a suite killed
 * mid-run must not block every later run on this machine for ever.
 */
export const GITHUB_LOCK_STALE_MS = 30 * 60 * 1000;

const githubLockPath = join(tmpdir(), 'aziz-e2e-github.lock');

/** Hold the shared GitHub lock for the duration of `fn`. */
export async function withGitHubLock<T>(fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + GITHUB_LOCK_STALE_MS;
  for (;;) {
    try {
      await writeFile(githubLockPath, `${String(process.pid)} ${new Date().toISOString()}\n`, {
        flag: 'wx',
        mode: 0o600,
      });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // The holder may release it between our failed write and this stat, in
      // which case there is nothing to age out: retry immediately.
      const age = await stat(githubLockPath).then(
        (stats) => Date.now() - stats.mtimeMs,
        () => 0,
      );
      if (age > GITHUB_LOCK_STALE_MS) {
        await rm(githubLockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for the shared GitHub lock (${githubLockPath})`, {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(githubLockPath, { force: true });
  }
}

/** The built `aziz` CLI entry point, building the package if it is missing. */
export function ensureCliBuilt(): string {
  const entry = join(repoRoot, 'packages', 'cli', 'dist', 'main.js');
  if (!existsSync(entry)) {
    execFileSync('pnpm', ['--filter', '@aziz/cli...', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  if (!existsSync(entry)) {
    // `tsc -b` is incremental: a `dist/` deleted by hand leaves a
    // `.tsbuildinfo` claiming everything is up to date, so the build above
    // reports success and emits nothing. `--force` is the only way back.
    execFileSync('npx', ['tsc', '-b', 'packages/cli/tsconfig.build.json', '--force'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  if (!existsSync(entry)) {
    throw new Error(`expected the aziz CLI at ${entry}`);
  }
  return entry;
}

/** Policy knobs a test wants to vary; everything else is fixed boilerplate. */
export interface TestPolicy {
  auto: string[];
  ask: string[];
  deny: string[];
  ask_timeout: string;
  /** `policy.ask_timeouts`: per-rule overrides of `ask_timeout`. Default none. */
  askTimeouts?: { match: string; timeout: string }[];
  /** `limits.max_turns_per_task`. Default 4: enough for a tool call + an answer. */
  maxTurns?: number;
  /**
   * `persona`, i.e. the trusted half of the system prompt. Tests that need
   * the agent to *do* something must instruct it here: the anti-injection
   * framing makes the agent (correctly) refuse orders that arrive as user
   * text inside `<slack_message>`.
   */
  persona?: string;
  /** `slack.allow_users`: who may answer a Block Kit approval. */
  allowUsers?: string[];
  /** `slack.channels`: the outbound reply allowlist. */
  channels?: string[];
  /**
   * `autonomy.self_assign`: which sources the autonomy loop may poll. Defaults
   * to all three, because that is what a test agent exercising autonomy needs;
   * pass `[]` for a purely reactive agent.
   */
  selfAssign?: string[];
  /**
   * `mail:` — the mail channel (phase 9). Absent by default, so every existing
   * fixture keeps producing a Slack-only agent.
   */
  mail?: {
    address: string;
    imap: { host: string; port: number; tls: boolean };
    smtp: { host: string; port: number; starttls: boolean };
    allowSenders: string[];
    sendPolicy?: 'ask' | 'auto';
    autoSendDomains?: string[];
    pollInterval?: string;
  };
  /** `capabilities.skill_acquisition`. Default `off`. */
  skillAcquisition?: 'auto' | 'ask' | 'off';
  /** `capabilities.account_request`. Default `off`. */
  accountRequest?: 'auto' | 'ask' | 'off';
  /**
   * `slack.listen`. Default `['dm']`. Phase 5 (ADR-0005) tests pass
   * `['mention', 'ambient']` to opt an agent into spontaneous interjections.
   */
  listen?: ('mention' | 'dm' | 'thread_reply' | 'ambient')[];
  /**
   * `slack.peer_agents` (phase 5, volet CTO §1): the colleague agents this one
   * knows by Slack id. Empty by default, which is the pre-peer behaviour.
   */
  peerAgents?: { name: string; user_id: string }[];
  /** `slack.peer_exchange_limit`. Default 6, as in the schema. */
  peerExchangeLimit?: number;
  /**
   * `limits.max_concurrent_sessions` (incident 2026-09-07, #2). Default 1 —
   * the historical, fully sequential behaviour every existing test still
   * gets; the concurrency suite passes 2 explicitly.
   */
  maxConcurrentSessions?: number;
}

/** A minimal but schema-valid `agent.yaml` v2 for a test agent. */
export function testAgentYaml(policy: TestPolicy): string {
  const list = (values: string[]): string => JSON.stringify(values);
  return `version: 2
name: testbot
role: engineer
tier: standard
identity:
  first_name: Test
  handle: testbot
  display_name: Test Bot
  title: Ingenieure
  bio: "Agent IA · powered by Claude"
  email: testbot@example.com
  timezone: Europe/Paris
  language: fr
  git:
    name: Test Bot
persona: ${JSON.stringify(policy.persona ?? 'Reponds toujours en une phrase, sans fioriture.')}
packs: { method: [], roles: [], quality: [], humanize: [], local: [] }
accounts: {}
mcp: {}
workspace:
  repos: []
  volume: testbot-workspace
slack:
  channels: ${list(policy.channels ?? [])}
  allow_users: ${list(policy.allowUsers ?? [])}
  listen: ${list(policy.listen ?? ['dm'])}
  peer_agents: ${JSON.stringify(policy.peerAgents ?? [])}
  peer_exchange_limit: ${String(policy.peerExchangeLimit ?? 6)}
${
  policy.mail === undefined
    ? ''
    : `mail:
  provider: custom
  address: ${policy.mail.address}
  imap: { host: ${policy.mail.imap.host}, port: ${String(policy.mail.imap.port)}, tls: ${String(policy.mail.imap.tls)} }
  smtp: { host: ${policy.mail.smtp.host}, port: ${String(policy.mail.smtp.port)}, starttls: ${String(policy.mail.smtp.starttls)} }
  allow_senders: ${list(policy.mail.allowSenders)}
  poll_interval: ${policy.mail.pollInterval ?? '30s'}
  send_policy: ${policy.mail.sendPolicy ?? 'ask'}
  auto_send_domains: ${list(policy.mail.autoSendDomains ?? [])}
`
}autonomy:
  level: guarded
  ask_only_for: []
  self_assign: ${list(
    policy.selfAssign ?? [
      'company:tasks:assigned',
      'github:issues:assigned',
      'github:check_run.failed:own_prs',
    ],
  )}
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  auto: ${list(policy.auto)}
  ask: ${list(policy.ask)}
  deny: ${list(policy.deny)}
  ask_timeout: ${policy.ask_timeout}
  ask_timeouts: ${JSON.stringify(policy.askTimeouts ?? [])}
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: off
  workflows: off
  skill_acquisition: ${policy.skillAcquisition ?? 'off'}
  account_request: ${policy.accountRequest ?? 'off'}
  self_improvement: off
memory:
  backend: claude-mem
  scopes: [tasks]
  nightly_retro: "0 3 * * *"
playbooks: []
rhythm: { heartbeat: 5m, schedule: [], watch: [] }
limits:
  max_concurrent_sessions: ${String(policy.maxConcurrentSessions ?? 1)}
  max_turns_per_task: ${String(policy.maxTurns ?? 4)}
  budget_usd:
    per_task: 0.5
    per_day: 5
    per_month: 50
`;
}

/**
 * A ready-to-run agent: real directory, real vault, real journal, chat mode.
 *
 * `extra.agentDir` places the agent inside a directory the caller already
 * owns — a `TempHome` in practice — so the suite has ONE thing to
 * remove instead of a home plus a stray `aziz-runtime-*` beside it. Left out,
 * a fresh `mkdtemp` is minted and the caller owns its removal.
 */
export async function makeAgent(
  yamlText: string,
  extra: Partial<AgentRuntimeOptions> = {},
): Promise<{
  dir: string;
  journal: FileEventJournal;
  options: AgentRuntimeOptions;
}> {
  const dir = extra.agentDir ?? (await mkdtemp(join(tmpdir(), 'aziz-runtime-')));
  const stateDir = join(dir, 'state');
  const workspace = join(dir, 'workspace');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(workspace, { recursive: true, mode: 0o700 });

  await writeFile(join(dir, 'agent.yaml'), yamlText, 'utf8');
  await writeFile(
    join(dir, 'voice.md'),
    'Ton direct, phrases courtes, pas de titres Markdown, jamais "En tant qu\'IA".\n',
    'utf8',
  );

  const { identity } = await AgeFileVault.generateIdentity();
  const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
  const journal = FileEventJournal.create({
    filePath: join(stateDir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });

  return {
    dir,
    journal,
    options: {
      config: parseAgentConfig(yamlText),
      stateDir,
      vault,
      journal,
      channel: null,
      // Deliberately the host user's own subscription login: '' leaves
      // CLAUDE_CONFIG_DIR unset (see buildChildEnv's TSDoc for why that is
      // not the same as pointing at ~/.claude).
      configDir: '',
      workspaceCwd: workspace,
      voicePath: join(dir, 'voice.md'),
      mcpServerEntry: MCP_SERVER_ENTRY,
      companyMcpServerEntry: COMPANY_MCP_SERVER_ENTRY,
      skillsMcpServerEntry: SKILLS_MCP_SERVER_ENTRY,
      agentDir: dir,
      print: () => undefined,
      ...extra,
    },
  };
}

/**
 * A real agent inside a real `$AZIZ_HOME`, laid out exactly as the `aziz` CLI
 * expects (`$AZIZ_HOME/agents/<name>/{agent.yaml,secrets.age,identity,state,
 * workspace}`) — which is what lets the real CLI drive this agent's host
 * socket in the phase-3 end-to-end suite.
 *
 * The home is created under `/tmp`, NOT under `os.tmpdir()`, and on purpose:
 * a Unix socket path is capped at ~104 bytes on macOS, and macOS's `tmpdir()`
 * alone eats half of that (`/var/folders/xx/…/T/`). A home one level under
 * `/tmp` keeps `…/agents/<name>/state/host.sock` comfortably inside the cap.
 *
 * @param name The agent name; also its directory under `agents/`.
 * @param yamlText The `agent.yaml` to install.
 * @param secrets Vault entries to write (e.g. `{ GITHUB_PAT: '…' }`).
 */
export async function makeHomeAgent(
  name: string,
  yamlText: string,
  secrets: Record<string, string> = {},
): Promise<{
  home: string;
  dir: string;
  journal: FileEventJournal;
  vault: AgeFileVault;
  options: AgentRuntimeOptions;
}> {
  const home = await mkdtemp('/tmp/az-');
  const dir = join(home, 'agents', name);
  const stateDir = join(dir, 'state');
  const workspace = join(dir, 'workspace');
  for (const path of [join(home, 'agents'), dir, join(dir, 'identity'), stateDir, workspace]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }

  await writeFile(join(dir, 'agent.yaml'), yamlText, 'utf8');
  await writeFile(
    join(dir, 'voice.md'),
    'Ton direct, phrases courtes, pas de titres Markdown, jamais "En tant qu\'IA".\n',
    'utf8',
  );

  const { identity } = await AgeFileVault.generateIdentity();
  await writeFile(join(dir, 'identity', 'age.key'), `${identity}\n`, { mode: 0o600 });
  const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
  for (const [key, value] of Object.entries(secrets)) {
    await vault.set(key, value);
  }

  const journal = FileEventJournal.create({
    filePath: join(stateDir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });

  return {
    home,
    dir,
    journal,
    vault,
    options: {
      config: parseAgentConfig(yamlText),
      stateDir,
      agentDir: dir,
      vault,
      journal,
      channel: null,
      configDir: '',
      workspaceCwd: workspace,
      voicePath: join(dir, 'voice.md'),
      mcpServerEntry: MCP_SERVER_ENTRY,
      companyMcpServerEntry: COMPANY_MCP_SERVER_ENTRY,
      azizHome: home,
      print: () => undefined,
    },
  };
}

/**
 * A {@link HostClient} holding the OPERATOR token of a running host (threat
 * model C2).
 *
 * `runtime.mcpServerEnv()` hands out the MODEL token, which no longer opens
 * `approvals_list` / `approvals_resolve` / `workflow_ask` /
 * `workflow_approval`. Operator-side tests must read `state/operator.token`
 * off disk, exactly as `aziz approvals`, the dashboard and the supervisor do —
 * so this helper reads the real file rather than reaching into the runtime.
 */
export async function operatorClient(
  stateDir: string,
  options: { defaultTimeoutMs?: number } = {},
): Promise<HostClient> {
  const token = (await readFile(join(stateDir, 'operator.token'), 'utf8')).trim();
  return new HostClient({
    socketPath: join(stateDir, 'host.sock'),
    token,
    approveTimeoutMs: options.defaultTimeoutMs ?? 30_000,
    defaultTimeoutMs: options.defaultTimeoutMs ?? 30_000,
  });
}

let counter = 0;

/** One inbound DM in the local chat thread. */
export function inboundDm(text: string, threadId = 'local'): InboundMessage {
  counter += 1;
  return {
    channelId: 'local',
    threadId,
    messageId: `msg-${String(counter)}-${randomBytes(4).toString('hex')}`,
    userId: 'local',
    text,
    kind: 'dm',
  };
}

/**
 * One inbound `'ambient'` message (phase 5, ADR-0005): a root channel
 * message the agent was never addressed in — carries no `threadId`, exactly
 * as `translateSlackEvent` would produce for a real one.
 */
export function inboundAmbient(text: string, userId = 'local'): InboundMessage {
  counter += 1;
  return {
    channelId: 'local',
    threadId: undefined,
    messageId: `ambient-${String(counter)}-${randomBytes(4).toString('hex')}`,
    userId,
    text,
    kind: 'ambient',
  };
}

/** Event type names, in order. */
export function typesOf(events: AuditEvent[]): string[] {
  return events.map((event) => event.type);
}
