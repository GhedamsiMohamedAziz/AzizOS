/**
 * Per-agent GitHub identity, fail-closed.
 *
 * ## The gap this closes
 *
 * `buildChildEnv` has always built the `claude` child's environment as a
 * literal allow-list (PATH, HOME, USER, CLAUDE_CONFIG_DIR + per-spawn
 * secrets), so no `GH_TOKEN` from the operator's shell was ever inherited.
 * But `HOME` *is* passed — Claude Code needs it — and both `gh` and `git`
 * read the agent's identity out of `$HOME`:
 *
 * - `gh` reads `$HOME/.config/gh/hosts.yml`, i.e. whatever `gh auth login`
 *   stored for the human running the host;
 * - `git` reads `$HOME/.gitconfig` for `user.name` / `user.email` **and** for
 *   `credential.helper` (on macOS the Homebrew install also puts
 *   `credential.helper = osxkeychain` in the SYSTEM config).
 *
 * So an agent whose vault held no GitHub credential silently pushed, opened
 * PRs and commented as the founder. That is the exact opposite of an audit
 * trail: the act is attributed to a human who did not perform it, and the
 * inherited credential is a broad one that `gh` can do anything with.
 *
 * ## The rule
 *
 * The agent uses **its own identity or none at all**. Three environment
 * variables, computed by {@link agentGitEnvPaths} and injected into the
 * `claude` child (and therefore into every `git`/`gh` it spawns):
 *
 * - `GH_CONFIG_DIR` → `state/gh/`, per agent, created empty. `gh` no longer
 *   sees the machine's `hosts.yml`; with no `GH_TOKEN` it is simply logged
 *   out and says so.
 * - `GIT_CONFIG_GLOBAL` → `state/gitconfig`, per agent, written by
 *   {@link renderAgentGitConfig}: `user.name`/`user.email` are the agent's
 *   own (`agent.yaml`), and `credential.helper` is reset to empty and then
 *   set to the AZIZ helper — never the machine's keychain.
 * - `GIT_CONFIG_NOSYSTEM=1` → the system config is not read either, which is
 *   what actually removes `osxkeychain` on a Homebrew git.
 *
 * With no credential in the vault the helper answers nothing, so `git push`
 * fails with GitHub's own authentication error and `gh` fails logged-out.
 * **Fail-closed: the machine's identity is never the fallback.**
 *
 * ## The escape hatch
 *
 * `AZIZ_ALLOW_MACHINE_GH=1` restores the old inheriting behaviour for local
 * development only (see {@link machineGhAllowed}). It is deliberately loud:
 * none of the three variables is injected, and the caller journals
 * `github.identity.machine_fallback` on every single turn.
 *
 * ## Trade-off, restated — and since narrowed
 *
 * This module used to end on: "the model still sees a GitHub token in its own
 * `env`; there is no way to give `gh` a credential without it". The second
 * half was wrong, and the token-descriptor lot acted on it: `gh` reads a
 * credential out of its `GH_CONFIG_DIR` just as happily as out of `GH_TOKEN`
 * (see {@link writeGhCredential}), so neither `GH_TOKEN` nor `GITHUB_TOKEN` is
 * put in the child's environment any more.
 *
 * What remains true is the part that was always the point: *which* token. An
 * agent-scoped fine-grained PAT or a GitHub App installation token, revocable
 * and audited on GitHub's side, instead of the founder's account-wide
 * credential.
 *
 * What remains open, and is written down rather than glossed: the `deny` on
 * `state/**` is textual, so `cd "$GH_CONFIG_DIR" && cat hosts.yml` does not
 * name the path and is not refused. Same class of fragility as H8, same
 * honest assessment — the closure of that class is one uid per agent, phase 7.
 */

import { access, chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { AgentConfig, Vault } from '@aziz/core';
import { loadGitHubAuthFromVault } from '@aziz/core';

/** Environment variable that re-enables the pre-fix machine inheritance. */
export const ALLOW_MACHINE_GH_ENV = 'AZIZ_ALLOW_MACHINE_GH';

/**
 * The variables that carry a GitHub identity and must therefore never be
 * inherited from the host process into a `claude` child.
 *
 * `buildChildEnv` already builds its result literally, so this list is not
 * what enforces the rule — it is what NAMES it, so a future widening of that
 * allow-list has something to check itself against (and
 * `claude-cli-backend.test.ts` asserts none of them survives).
 */
export const MACHINE_GITHUB_ENV = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_CONFIG_DIR',
  'GH_HOST',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
] as const;

/**
 * Floor between two `github.identity.missing` events from the same process.
 *
 * The watchers ask for a credential on every poll (45 s / 5 min); journaling
 * each refusal would drown the audit trail in a fact that does not change
 * until an operator runs `aziz connect github`.
 */
export const MISSING_GITHUB_IDENTITY_LOG_INTERVAL_MS = 60 * 60 * 1000;

/** Git hosts the credential helper is willing to answer for. */
export const GITHUB_CREDENTIAL_HOSTS = new Set(['github.com', 'gist.github.com']);

/**
 * Username presented alongside the token. GitHub ignores it for a PAT and
 * requires exactly this value for an App installation token, so one constant
 * covers both.
 */
export const GIT_CREDENTIAL_USERNAME = 'x-access-token';

/** `true` when the operator explicitly opted into machine-identity inheritance. */
export function machineGhAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_MACHINE_GH_ENV] === '1';
}

/** Per-agent paths and values for the three isolation variables. */
export interface AgentGitEnvPaths {
  /** `state/gh/` — the agent's own (empty) `gh` configuration directory. */
  ghConfigDir: string;
  /** `state/gitconfig` — the agent's own global git configuration. */
  gitConfigGlobal: string;
}

/** Where the isolation files live for an agent whose state directory is `stateDir`. */
export function agentGitEnvPaths(stateDir: string): AgentGitEnvPaths {
  return {
    ghConfigDir: join(stateDir, 'gh'),
    gitConfigGlobal: join(stateDir, 'gitconfig'),
  };
}

/** The agent's git author identity, as `agent.yaml` declares it. */
export interface AgentGitIdentity {
  name: string;
  email: string;
}

/**
 * The name/e-mail a commit made by this agent must carry.
 *
 * `identity.git.name` is the dedicated field (an agent may sign commits under
 * a name that is not its display name); `identity.email` is the single
 * address the agent owns.
 */
export function agentGitIdentity(config: AgentConfig): AgentGitIdentity {
  return { name: config.identity.git.name, email: config.identity.email };
}

/** Quote one argument for a `sh -c` command line (git runs `!`-helpers through a shell). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Quote a git-config value: the file format understands `\\` and `\"` inside `"..."`. */
function gitConfigQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/**
 * Render the agent's `GIT_CONFIG_GLOBAL` file.
 *
 * The `helper =` line with an empty value is not decoration: git ACCUMULATES
 * credential helpers, and an empty value resets the accumulated list. Writing
 * it first means that even if a helper leaked in from somewhere below this
 * file's precedence, it is dropped before the AZIZ helper is added.
 *
 * @param identity Name and e-mail every commit of this agent must carry.
 * @param helperCommand The shell command line implementing the credential
 *   helper, or `null` when it could not be resolved. `null` writes the reset
 *   line and NO helper — the fail-closed outcome, never a fall-through to the
 *   machine's keychain.
 */
export function renderAgentGitConfig(
  identity: AgentGitIdentity,
  helperCommand: string | null,
): string {
  const lines = [
    '# Generated by aziz-agent-host. Do not edit: rewritten before every turn.',
    "# This file is the agent's ONLY global git configuration (GIT_CONFIG_GLOBAL),",
    '# and the system configuration is disabled (GIT_CONFIG_NOSYSTEM=1), so the',
    "# operator's ~/.gitconfig and keychain helper are out of reach by construction.",
    '[user]',
    `\tname = ${gitConfigQuote(identity.name)}`,
    `\temail = ${gitConfigQuote(identity.email)}`,
    '[credential]',
    '\t# Empty value = reset the accumulated helper list (fail-closed).',
    '\thelper =',
  ];
  if (helperCommand !== null) {
    lines.push(`\thelper = ${gitConfigQuote(`!${helperCommand}`)}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// `gh` credential, out of the environment (plan token-broker.md, lot B / G2)
// ---------------------------------------------------------------------------

/**
 * The agent's `gh` configuration files, written fresh before every spawn.
 *
 * ## Why the token moved out of `GH_TOKEN`
 *
 * `git` had already stopped needing an environment variable: the credential
 * helper above hands it the token on stdout. `GH_TOKEN`/`GITHUB_TOKEN`
 * survived in the child's environment for ONE consumer, the `gh` binary — and
 * that was enough to keep threat-model C1's environment vector open for the
 * GitHub half. Closing it for Claude and leaving it open for GitHub would have
 * bought nothing: "there is nothing to read in the environment" is a property
 * that holds for all of it or for none of it.
 *
 * So `gh` now reads its credential where it normally does — its own
 * configuration directory, which is already per-agent (`GH_CONFIG_DIR` ->
 * `state/gh/`) and already sealed by `protectedDenyRules`'s
 * `Read(<agentDir>/state/**)` and `Bash(*<agentDir>/state*)`.
 *
 * The asymmetry that makes this work: `gh pr create` never NAMES the path (it
 * resolves it from `GH_CONFIG_DIR`), so it passes; `cat <state>/gh/hosts.yml`
 * does name it, so it is denied.
 *
 * ## Why the file is written directly rather than by `gh auth login --with-token`
 *
 * The plan named the command; the file is what the command produces, and
 * measured on `gh` 2.92.0 the command is a worse way to produce it:
 *
 * - it **validates the token online** (`HTTP 401: Bad credentials` on a bad
 *   one), so it would turn every turn into a network round-trip and would
 *   fail-closed on a transient GitHub outage — for a credential the turn may
 *   never use;
 * - it needs `gh` to be installed on the host, which is not a dependency the
 *   agent host has ever had.
 *
 * The written form is the one `gh` itself reads, verified against the real
 * binary: `gh auth token` returns the token and `gh auth status` reports the
 * account as active, with no migration prompt. `config.yml` carries the
 * version pin for exactly that reason — without it `gh` 2.92 attempts a
 * multi-account migration that needs the network and aborts.
 *
 * @param token The installation token (or PAT) for this turn.
 */
export function renderGhHosts(token: string): string {
  // Two spellings of the same credential: the modern per-user map and the
  // flat legacy keys. `gh` reads either depending on its code path, and
  // writing both is what makes the file version-proof for the price of two
  // lines.
  return [
    'github.com:',
    '    users:',
    `        ${GIT_CREDENTIAL_USERNAME}:`,
    `            oauth_token: ${token}`,
    '    git_protocol: https',
    `    user: ${GIT_CREDENTIAL_USERNAME}`,
    `    oauth_token: ${token}`,
    '',
  ].join('\n');
}

/** `config.yml` pinning the schema version, so `gh` skips its online migration. */
export const GH_CONFIG_YML = 'version: "1"\n';

/**
 * Write the agent's `gh` credential files (0600) into its `GH_CONFIG_DIR`.
 *
 * Called before EVERY spawn, not once: a GitHub App installation token lives
 * one hour, so the file is as short-lived as the credential in it.
 *
 * @returns The path of the written `hosts.yml`.
 */
export async function writeGhCredential(ghConfigDir: string, token: string): Promise<string> {
  await mkdir(ghConfigDir, { recursive: true, mode: 0o700 });
  const hostsPath = join(ghConfigDir, 'hosts.yml');
  await writeFile(join(ghConfigDir, 'config.yml'), GH_CONFIG_YML, { mode: 0o600 });
  await writeFile(hostsPath, renderGhHosts(token), { mode: 0o600 });
  // `writeFile`'s mode only applies on creation; an existing file keeps the
  // mode it had, and this one is rewritten every hour.
  await chmod(hostsPath, 0o600);
  return hostsPath;
}

/**
 * Remove any `gh` credential left in the agent's config directory.
 *
 * Fail-closed counterpart of {@link writeGhCredential}: an agent that no
 * longer holds a GitHub identity (revoked App installation, deleted PAT) must
 * end up LOGGED OUT, not running on the token of a previous turn.
 */
export async function clearGhCredential(ghConfigDir: string): Promise<void> {
  await rm(join(ghConfigDir, 'hosts.yml'), { force: true });
}

/**
 * Absolute path of the `aziz` CLI entry point, which hosts the credential
 * helper subcommand.
 *
 * `$AZIZ_BIN` wins when the operator set it (a packaged install, a wrapper
 * script). Otherwise the path is derived from this module's own location:
 * `<...>/agent-host/dist/github-identity.js` → `<...>/cli/dist/main.js`,
 * which is the same relative hop in the monorepo (`packages/`) and in an
 * installed tree (`node_modules/@aziz/`).
 *
 * @returns The entry point, or `null` when nothing usable was found — the
 *   caller then writes a git configuration with no helper at all.
 */
export async function resolveAzizCliEntry(
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
): Promise<string | null> {
  const fromEnv = env['AZIZ_BIN'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return fromEnv.trim();
  }
  const candidate = join(dirname(fileURLToPath(moduleUrl)), '..', '..', 'cli', 'dist', 'main.js');
  try {
    await access(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** Inputs of {@link prepareAgentGitEnv}. */
export interface PrepareAgentGitEnvOptions {
  /** The agent's `state/` directory; both isolation files live under it. */
  stateDir: string;
  /** `$AZIZ_HOME`, needed by the helper to find the vault. */
  azizHome: string | undefined;
  config: AgentConfig;
  /** Defaults to `process.env`; only `AZIZ_BIN` and the escape hatch are read. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Create the agent's `gh` config directory and write its git configuration,
 * then return the three variables to merge into the `claude` child's
 * environment.
 *
 * @returns The variables to inject, or an EMPTY object when
 *   {@link machineGhAllowed} — in which case the child keeps reading `$HOME`
 *   exactly as before, and the caller must journal
 *   `github.identity.machine_fallback`.
 */
export async function prepareAgentGitEnv(
  options: PrepareAgentGitEnvOptions,
): Promise<Record<string, string>> {
  const env = options.env ?? process.env;
  if (machineGhAllowed(env)) {
    return {};
  }

  const paths = agentGitEnvPaths(options.stateDir);
  await mkdir(paths.ghConfigDir, { recursive: true, mode: 0o700 });

  // No `$AZIZ_HOME` means no vault to read from, so no helper either: the
  // agent gets its name and e-mail, and no credential at all.
  const entry =
    options.azizHome === undefined || options.azizHome.trim() === ''
      ? null
      : await resolveAzizCliEntry(env);
  const helperCommand =
    entry === null
      ? null
      : [
          shellQuote(process.execPath),
          shellQuote(entry),
          'git-credential',
          shellQuote(options.config.name),
          '--home',
          shellQuote(options.azizHome as string),
        ].join(' ');

  await writeFile(
    paths.gitConfigGlobal,
    renderAgentGitConfig(agentGitIdentity(options.config), helperCommand),
    { mode: 0o600 },
  );

  return {
    GH_CONFIG_DIR: paths.ghConfigDir,
    GIT_CONFIG_GLOBAL: paths.gitConfigGlobal,
    GIT_CONFIG_NOSYSTEM: '1',
  };
}

// ---------------------------------------------------------------------------
// git credential helper
// ---------------------------------------------------------------------------

/** One parsed `git credential` request (the `key=value` block read on stdin). */
export interface GitCredentialRequest {
  protocol?: string;
  host?: string;
  path?: string;
}

/**
 * Parse git's credential protocol: `key=value` lines, terminated by a blank
 * line or EOF. Unknown keys are ignored; only the three that decide whether
 * this helper may answer are kept.
 */
export function parseCredentialRequest(input: string): GitCredentialRequest {
  const request: GitCredentialRequest = {};
  for (const line of input.split('\n')) {
    if (line === '') continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1).trimEnd();
    if (key === 'protocol') request.protocol = value;
    else if (key === 'host') request.host = value;
    else if (key === 'path') request.path = value;
  }
  return request;
}

/**
 * Whether a credential may be served for this request.
 *
 * Two conditions, both necessary: the transport is HTTPS (a helper answering
 * plain `http` would hand the token to a downgrade), and the host is a GitHub
 * one. Anything else — a corporate GitLab, an attacker-controlled remote the
 * agent was talked into adding — gets nothing.
 */
export function isGithubCredentialRequest(request: GitCredentialRequest): boolean {
  return request.protocol === 'https' && request.host !== undefined
    ? GITHUB_CREDENTIAL_HOSTS.has(request.host)
    : false;
}

/** Format the helper's answer. An empty string means "I have no credential". */
export function formatCredentialResponse(token: string | null): string {
  if (token === null) return '';
  return `username=${GIT_CREDENTIAL_USERNAME}\npassword=${token}\n`;
}

/** Dependencies of {@link serveGitCredential}. */
export interface ServeGitCredentialOptions {
  /** `get`, `store` or `erase` — git's own operation argument. */
  operation: string;
  /** The raw `key=value` block git wrote on stdin. */
  input: string;
  vault: Vault;
  config: AgentConfig;
  /** Called with the outcome; NEVER receives the token itself. */
  onServed?: (detail: {
    served: boolean;
    host: string | null;
    reason: 'ok' | 'not_github' | 'no_identity' | 'unsupported_operation' | 'error';
  }) => Promise<void> | void;
}

/**
 * Answer one `git credential` invocation, read-only.
 *
 * `store` and `erase` are accepted and do nothing: the vault is written by
 * `aziz connect github` and by nothing else, so git must never be able to
 * plant or delete a credential in it. Only `get` can produce output.
 *
 * Every outcome is reported through `onServed` with the host and a reason and
 * **without the secret** — that is what makes "the agent pushed as itself"
 * auditable after the fact.
 *
 * @returns Exactly what to write on stdout: the credential block, or `''`.
 */
export async function serveGitCredential(options: ServeGitCredentialOptions): Promise<string> {
  const request = parseCredentialRequest(options.input);
  const host = request.host ?? null;

  if (options.operation !== 'get') {
    await options.onServed?.({ served: false, host, reason: 'unsupported_operation' });
    return '';
  }
  if (!isGithubCredentialRequest(request)) {
    await options.onServed?.({ served: false, host, reason: 'not_github' });
    return '';
  }

  let token: string | null;
  try {
    const provider = await loadGitHubAuthFromVault(options.vault, options.config.accounts.github);
    token = provider === null ? null : (await provider.getInstallationToken()).token;
  } catch {
    await options.onServed?.({ served: false, host, reason: 'error' });
    return '';
  }

  if (token === null) {
    await options.onServed?.({ served: false, host, reason: 'no_identity' });
    return '';
  }
  await options.onServed?.({ served: true, host, reason: 'ok' });
  return formatCredentialResponse(token);
}
