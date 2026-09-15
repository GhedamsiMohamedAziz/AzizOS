/**
 * `$AZIZ_HOME` resolution and on-disk layout, shared by every surface that
 * operates the fleet (ADR-0019 §2, plan M2 b). Moved here from `@aziz/cli`
 * unchanged; the CLI re-exports it from its old path.
 *
 * Layout (all directories created `0700`, all files private by default):
 *
 * ```
 * $AZIZ_HOME/
 *   config.json                  global config
 *   agents/
 *     <name>/
 *       agent.yaml                validated agent.yaml v2
 *       voice.md                  voice guide
 *       secrets.age                age-encrypted vault (connect slack/github)
 *       slack-manifest.yaml       generated Slack app manifest
 *       avatar.svg                initials avatar
 *       identity/                 keys (0700)
 *         age.key                 age identity, 0600
 *         age.recipient           public age recipient (not secret)
 *         git_ed25519             git signing key, 0600
 *         git_ed25519.pub         git signing key (public)
 *       state/                    runtime state (0700)
 *         host.pid
 *         host.log
 *         host.sock
 *         deploy.json
 *         stopped.marker            arret volontaire (aziz stop) ; efface par deploy
 *         aziz.sqlite
 *         audit.ndjson
 * ```
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  assertAgentName,
  assertSecureAzizHome,
  readGlobalConfigDocument,
  type GlobalConfig,
} from '@aziz/core';

// `assertSecureAzizHome`/`InsecureAzizHomeError` live in `@aziz/core` (see
// `aziz-home.ts`). Re-exported here because this module is where callers
// look for them.
export { assertSecureAzizHome, InsecureAzizHomeError } from '@aziz/core';

/**
 * Resolve `$AZIZ_HOME`, defaulting to `~/.aziz` when unset or blank, and
 * refuse a root that cannot be trusted ({@link assertSecureAzizHome}).
 *
 * @throws {InsecureAzizHomeError}
 */
export function resolveAzizHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.AZIZ_HOME;
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return assertSecureAzizHome(fromEnv.trim());
  }
  // Safety net (incident 2026-09-07: a test rotated the operator's REAL
  // dashboard token twice): under vitest, falling back to the real home is
  // never legitimate -- every test must set AZIZ_HOME to a temp dir. Refuse
  // loudly instead of silently mutating ~/.aziz.
  if (env.VITEST !== undefined) {
    throw new Error(
      'resolveAzizHome: AZIZ_HOME non defini sous vitest -- refus de retomber sur ~/.aziz (isolez le test avec un AZIZ_HOME temporaire).',
    );
  }
  return assertSecureAzizHome(join(homedir(), '.aziz'));
}

/**
 * Global `config.json` shape -- `@aziz/core`'s `globalConfigSchema`
 * (`global-config.ts`, ADR-0019 plan M5), the one place every section is
 * declared: `alerts` (Slack DM routing for `aziz watch`), `budgets` (spend
 * thresholds and the workflows monthly ceiling), `backup` (scheduled backups,
 * validated by `backup/schedule.ts` which fails CLOSED on a bad cron),
 * `workflows` (`drafting_agent`), `otel`, `watch`. `readGlobalConfig` hands the
 * document back as read, so every key -- known or not, in any section --
 * survives a read-modify-write.
 */
export type AzizGlobalConfig = GlobalConfig;

/** All paths that make up one agent's on-disk layout, rooted at `$AZIZ_HOME/agents/<name>`. */
export interface AgentPaths {
  root: string;
  agentYaml: string;
  voiceMd: string;
  secretsAge: string;
  slackManifest: string;
  avatarSvg: string;
  identityDir: string;
  ageKey: string;
  ageRecipient: string;
  gitKeyPrivate: string;
  gitKeyPublic: string;
  stateDir: string;
  sqlite: string;
  journal: string;
  socket: string;
  /**
   * The host's MODEL token (`state/host.token`). Written by the host next to
   * its socket, same protection (0700 state dir). Since lot « Sécurité 2 »
   * (threat model C2) it opens only the frames a MODEL may emit, so no CLI
   * command authenticates with it — {@link AgentPaths.operatorToken} is what
   * `aziz approvals` and the supervisor read. Kept in the layout because the
   * backup inventory excludes it by name and `aziz doctor` reports it.
   */
  hostToken: string;
  /**
   * The host's OPERATOR token (`state/operator.token`, 0600), the half of the
   * socket capability that decides things: `approvals_list`,
   * `approvals_resolve`, `workflow_ask`, `workflow_approval`. Being able to
   * read it IS the local-operator privilege — it lives inside the agent's
   * 0700 state directory and is never handed to the `claude` child.
   */
  operatorToken: string;
  hostPid: string;
  deployJson: string;
  logFile: string;
  /**
   * `state/stopped.marker` — written by `aziz stop`, removed by
   * `aziz deploy`. Its presence means "a human stopped this agent on
   * purpose": `aziz watch` must never resurrect it (phase 6 review,
   * finding 4).
   */
  stoppedMarker: string;
  /**
   * `state/deploy.lock` — a lockdir (`mkdir`, atomic across processes)
   * held by `deployLocal` for the duration of one deployment attempt. Closes
   * the race between a deployer that just spawned a host and a second
   * deployer (e.g. `aziz watch`'s tick) that would otherwise see "no
   * pidfile yet" and spawn a second one, corrupting the agent's HMAC
   * journal chain (incident 2026-09-07). A lockdir older than 60s is
   * treated as orphaned (its owner crashed without releasing it) and
   * reclaimed -- see `deploy.ts`'s `DEPLOY_LOCK_STALE_MS`.
   */
  deployLock: string;
  /**
   * `state/integrations-status.json` — the last REAL ping result for each
   * connectable integration (`github`, `slack`), written by
   * `checkIntegration` (phase 8). Never holds a secret, only `{ok, detail,
   * at}` plus the non-secret identity a successful ping revealed (GitHub
   * login/app slug, Slack team/bot user id).
   */
  integrationsStatus: string;
}

/** Create a directory (recursively) with `0700` permissions, forcing the mode even if it already exists. */
async function mkdirPrivate(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

/**
 * Compute (without creating) the full path layout for agent `name` under
 * `azizHome`.
 *
 * `name` comes straight from an argv in every command that calls this, so it
 * is validated here rather than at each call site: this is the single place a
 * name becomes a path, and `aziz approvals list ../other` must not resolve to
 * a colleague's host token.
 *
 * @throws {InvalidAgentNameError} when `name` is not `^[a-z][a-z0-9-]{0,31}$`.
 */
export function agentPaths(azizHome: string, name: string): AgentPaths {
  const root = join(azizHome, 'agents', assertAgentName(name));
  const identityDir = join(root, 'identity');
  const stateDir = join(root, 'state');
  return {
    root,
    agentYaml: join(root, 'agent.yaml'),
    voiceMd: join(root, 'voice.md'),
    secretsAge: join(root, 'secrets.age'),
    slackManifest: join(root, 'slack-manifest.yaml'),
    avatarSvg: join(root, 'avatar.svg'),
    identityDir,
    ageKey: join(identityDir, 'age.key'),
    ageRecipient: join(identityDir, 'age.recipient'),
    gitKeyPrivate: join(identityDir, 'git_ed25519'),
    gitKeyPublic: join(identityDir, 'git_ed25519.pub'),
    stateDir,
    sqlite: join(stateDir, 'aziz.sqlite'),
    // Same name as `agentDirLayout` in @aziz/agent-host: the host writes it,
    // the CLI reads it, and there is only ever one audit journal per agent.
    journal: join(stateDir, 'audit.ndjson'),
    socket: join(stateDir, 'host.sock'),
    hostToken: join(stateDir, 'host.token'),
    operatorToken: join(stateDir, 'operator.token'),
    hostPid: join(stateDir, 'host.pid'),
    deployJson: join(stateDir, 'deploy.json'),
    logFile: join(stateDir, 'host.log'),
    stoppedMarker: join(stateDir, 'stopped.marker'),
    deployLock: join(stateDir, 'deploy.lock'),
    integrationsStatus: join(stateDir, 'integrations-status.json'),
  };
}

/** Ensure `$AZIZ_HOME` and its `agents/` directory exist, 0700. */
export async function ensureAzizHome(azizHome: string): Promise<void> {
  await mkdirPrivate(azizHome);
  await mkdirPrivate(join(azizHome, 'agents'));
}

/** Create the full directory layout for a new agent (root, identity/, state/), all 0700. */
export async function ensureAgentLayout(azizHome: string, name: string): Promise<AgentPaths> {
  const paths = agentPaths(azizHome, name);
  await mkdirPrivate(paths.root);
  await mkdirPrivate(paths.identityDir);
  await mkdirPrivate(paths.stateDir);
  return paths;
}

/**
 * Read the global `config.json`, or `null` if it doesn't exist yet.
 *
 * The document is returned AS READ, typed by `globalConfigSchema` but never
 * replaced by its parsed value: a parsed section drops the keys it does not
 * know and materialises defaults, and a read-modify-write through
 * `writeGlobalConfig` must do neither. Each section reader validates on its
 * own (`readGlobalConfigSection`). Only a file that cannot be read or parsed
 * throws -- the original error, `code` and all, exactly as before.
 *
 * @throws {NodeJS.ErrnoException | SyntaxError} on an unreadable or malformed file.
 */
export async function readGlobalConfig(azizHome: string): Promise<AzizGlobalConfig | null> {
  const read = await readGlobalConfigDocument(azizHome);
  if (read.kind === 'absent') return null;
  if (read.kind === 'unreadable') throw read.cause;
  return read.value as AzizGlobalConfig;
}

/** Write the global `config.json`, 0600. */
export async function writeGlobalConfig(azizHome: string, config: AzizGlobalConfig): Promise<void> {
  await writeFile(join(azizHome, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
}
