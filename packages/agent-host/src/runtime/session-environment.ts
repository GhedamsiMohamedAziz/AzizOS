/**
 * Everything one `claude` spawn needs that is computed per turn, and the
 * environment its MCP servers get (ADR-0019 §3, extracted from
 * `AgentRuntime` without changing a line of behaviour):
 *
 *  - the agent's credentials for this turn ({@link buildSessionCredentials}),
 *    journaled by channel and never by value;
 *  - the GitHub/git isolation variables and the per-agent `gh` credential file;
 *  - the OTel block, when the operator configured one;
 *  - the Claude subscription token handed over on a file descriptor;
 *  - the MCP servers' environment and the 0600 `mcp-config-<hash>.json`.
 *
 * It holds no session state of its own beyond the rate limit on
 * `github.identity.missing`; what it needs from the running host (the model
 * token minted at `start()`, whether skills are wired in) arrives as
 * functions, so the runtime stays the single owner of that state.
 */

import { createHash } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { loadGitHubAuthFromVault, type AgentConfig, type Vault } from '@aziz/core';

import {
  ALLOW_MACHINE_GH_ENV,
  MISSING_GITHUB_IDENTITY_LOG_INTERVAL_MS,
  agentGitEnvPaths,
  clearGhCredential,
  machineGhAllowed,
  prepareAgentGitEnv,
  writeGhCredential,
} from '../github-identity.js';
import { CLAUDE_OAUTH_TOKEN } from '../host-config.js';
import { buildOtelEnv, type OtelConfig } from '../otel.js';
import { CLAUDE_TOKEN_FD, type ClaudeTokenDelivery } from '../token-broker.js';

/**
 * The agent's short-lived credentials for one spawn.
 *
 * Both fields are secrets, and NEITHER is an environment variable any more —
 * that change is the whole token-descriptor lot
 * (`docs/plans/token-broker.md`). They leave this object by two channels the
 * model cannot read:
 *
 * - {@link claudeToken} is written on the child's file descriptor 3 and the
 *   pipe is closed (`token-broker.ts`); the environment carries the string
 *   `"3"`;
 * - {@link githubToken} is written to the agent's own `state/gh/hosts.yml` at
 *   0600 (`github-identity.ts`) and served to `git` by the existing credential
 *   helper.
 */
export interface SessionCredentials {
  /** GitHub installation token or PAT for this turn, `null` when the agent holds none. */
  githubToken: string | null;
  /** Claude subscription token from the vault, `null` when the agent logs in by config dir. */
  claudeToken: string | null;
}

/**
 * Fetch the agent's credentials for one spawn (phase-2 plan rev. 2, §2/§3/§4,
 * as amended by the token-descriptor lot).
 *
 * The GitHub token is fetched here, per turn, rather than held: an App
 * installation token lives one hour, so minting it at spawn is what keeps a
 * long-running agent from working with a dead credential. A turn that itself
 * exceeds an hour can still see its token expire — documented, intra-task
 * refresh is phase 3.
 *
 * The Claude token is read per turn for a second, cheaper reason: it is no
 * longer frozen into any environment, so a rotation (`claude setup-token` then
 * `aziz connect claude`) takes effect on the NEXT TURN with no redeploy.
 *
 * Exported so the assembly can be asserted against a real vault without
 * spending a `claude` session.
 */
export async function buildSessionCredentials(
  vault: Vault,
  config: AgentConfig,
): Promise<SessionCredentials> {
  let githubToken: string | null = null;
  const github = await loadGitHubAuthFromVault(vault, config.accounts.github);
  if (github !== null) {
    githubToken = (await github.getInstallationToken()).token;
  }

  const claudeToken = (await vault.has(CLAUDE_OAUTH_TOKEN))
    ? await vault.get(CLAUDE_OAUTH_TOKEN)
    : null;

  return { githubToken, claudeToken };
}

/** What the runtime hands a {@link SessionEnvironment}; every value is fixed for the life of the host except the two functions. */
export interface SessionEnvironmentDeps {
  readonly vault: Vault;
  readonly config: AgentConfig;
  readonly stateDir: string;
  readonly azizHome: string | undefined;
  readonly otel: OtelConfig | undefined;
  readonly socketPath: string;
  /** Directory the per-thread `mcp-config-<hash>.json` files are written into. */
  readonly mcpConfigDir: string;
  readonly mcpServerEntry: string;
  readonly companyMcpServerEntry: string;
  readonly skillsMcpServerEntry: string;
  readonly askTimeoutMs: number;
  /** Whether the host has a company (wires in the `azizco` server); read at each spawn like the other two functions. */
  readonly hasCompany: () => boolean;
  /** The MODEL token of the running host, minted at `start()`. */
  readonly sessionToken: () => string;
  /** True once a `SkillAcquirer` exists (wires in the `azizsk` server). */
  readonly skillsEnabled: () => boolean;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}

export class SessionEnvironment {
  private readonly deps: SessionEnvironmentDeps;
  /** Epoch ms of the last `github.identity.missing`; see {@link noteMissingGithubIdentity}. */
  private lastGithubIdentityMissingAt = 0;

  constructor(deps: SessionEnvironmentDeps) {
    this.deps = deps;
  }

  /**
   * The agent's credentials for the spawn about to happen, journaled by
   * CHANNEL — never by value, and no longer by variable name either, because
   * there are no secret variables left to name.
   *
   * A credential that cannot be obtained (GitHub down, key revoked,
   * installation removed) does not fail the turn: the agent runs without it
   * and simply cannot reach GitHub, which is a far better outcome than
   * dropping the human's message. The failure is journaled.
   */
  async credentials(): Promise<SessionCredentials> {
    let credentials: SessionCredentials;
    try {
      credentials = await buildSessionCredentials(this.deps.vault, this.deps.config);
    } catch (error) {
      await this.deps.journal('session.secrets.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { githubToken: null, claudeToken: null };
    }
    const channels: string[] = [];
    if (credentials.githubToken !== null) channels.push('github:gh_config_dir');
    if (credentials.claudeToken !== null) channels.push(`claude:fd${String(CLAUDE_TOKEN_FD)}`);
    if (channels.length > 0) {
      // Channels only. Before the token-descriptor lot this line carried the
      // NAMES of the injected environment variables; those names are gone, and
      // an audit trail that still printed them would be describing a spawn
      // that no longer happens.
      await this.deps.journal('session.secrets.injected', { channels });
    }
    return credentials;
  }

  /**
   * Install (or remove) the agent's `gh` credential in its own
   * `GH_CONFIG_DIR`, before the spawn — lot B of the token-descriptor plan.
   *
   * Fail-closed in both directions, and both directions matter:
   *
   * - a token present is written at 0600 and overwrites the previous turn's,
   *   which is what keeps a one-hour installation token fresh;
   * - a token ABSENT deletes the file, so an agent whose identity was revoked
   *   ends the turn logged out rather than running on an hour-old credential.
   *
   * A write failure is journaled and does not fail the turn: the agent then
   * simply cannot reach GitHub through `gh`, exactly as before it had an
   * identity at all.
   */
  private async prepareGhCredential(ghConfigDir: string, token: string | null): Promise<void> {
    try {
      if (token === null) {
        await clearGhCredential(ghConfigDir);
        return;
      }
      const path = await writeGhCredential(ghConfigDir, token);
      await this.deps.journal('github.credential.installed', { path, mode: '0600' });
    } catch (error) {
      await this.deps.journal('github.credential.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Journal `github.identity.missing` — the agent holds no GitHub credential,
   * so everything that would have reached GitHub is disabled rather than done
   * under the machine's identity.
   *
   * Rate-limited to once per hour per process: the watchers ask on every poll
   * (5 min for the PR-merge watcher, 45 s for the issue watchers), and a
   * journal that says the same thing 1200 times a day says nothing at all.
   */
  noteMissingGithubIdentity(source: string): void {
    const now = Date.now();
    if (now - this.lastGithubIdentityMissingAt < MISSING_GITHUB_IDENTITY_LOG_INTERVAL_MS) {
      return;
    }
    this.lastGithubIdentityMissingAt = now;
    void this.deps.journal('github.identity.missing', { source });
  }

  /**
   * The GitHub/git isolation variables for the spawn about to happen
   * (`GH_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM`), and the
   * side effect of writing the per-agent git configuration they point at.
   *
   * Fail-closed in both directions:
   *
   * - the normal outcome injects the three variables, so `git` and `gh` in
   *   the child read the agent's own identity and NOTHING from `$HOME`;
   * - if preparing them throws (an unwritable state directory), the turn is
   *   not dropped — but the failure is journaled AND the variables are still
   *   returned, pointing at files that may be stale or absent. An absent
   *   `GIT_CONFIG_GLOBAL` is an empty configuration, which is exactly the
   *   fail-closed shape; silently omitting the variables would hand the child
   *   the operator's identity back.
   *
   * The one exception is the documented, dev-only escape hatch: with
   * `AZIZ_ALLOW_MACHINE_GH=1` no variable is injected and
   * `github.identity.machine_fallback` is journaled on EVERY turn.
   */
  private async gitIdentityEnv(): Promise<Record<string, string>> {
    if (machineGhAllowed()) {
      await this.deps.journal('github.identity.machine_fallback', {
        env: ALLOW_MACHINE_GH_ENV,
        note: "developpement local uniquement : l'agent utilise l'identite GitHub de la machine",
      });
      return {};
    }
    const paths = agentGitEnvPaths(this.deps.stateDir);
    try {
      return await prepareAgentGitEnv({
        stateDir: this.deps.stateDir,
        azizHome: this.deps.azizHome,
        config: this.deps.config,
      });
    } catch (error) {
      await this.deps.journal('github.identity.setup_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        GH_CONFIG_DIR: paths.ghConfigDir,
        GIT_CONFIG_GLOBAL: paths.gitConfigGlobal,
        GIT_CONFIG_NOSYSTEM: '1',
      };
    }
  }

  /**
   * Everything the next `claude` child gets through `extraEnv`: the agent's
   * per-spawn secrets ({@link credentials}) plus, when the operator
   * configured one, the OTel block (phase 4, revision 2 §6).
   *
   * The two are merged here rather than in `sessionSecretEnv` because they are
   * not the same kind of value: the OTel variables carry no credential (the
   * one that could — `OTEL_EXPORTER_OTLP_HEADERS` — comes from a 0600 file
   * `buildOtelEnv` refuses to read at any other mode), and unlike a vault
   * secret they are safe to journal by name AND by endpoint, which is what
   * makes a misrouted exporter findable in the audit trail.
   *
   * Secrets win a name collision, deliberately: `buildOtelEnv` only ever
   * produces `OTEL_*`/`CLAUDE_CODE_ENABLE_TELEMETRY` keys, so a collision
   * would mean the config had grown a key it must not have.
   *
   * Public for the same reason {@link writeMcpConfig} is: it is what a test
   * feeds to `buildChildEnv` to assert on the environment a child REALLY
   * receives, without paying for a `claude` session to observe it.
   */
  async childEnv(): Promise<Record<string, string>> {
    return (await this.spawnContext()).env;
  }

  /**
   * Everything one spawn needs that is computed per turn: the child's
   * environment ({@link childEnv}) and the Claude subscription token to
   * hand over on file descriptor 3.
   *
   * The two are produced together, in ONE call, because they share a side
   * effect that must happen exactly once per turn: minting the GitHub
   * installation token (one REST round-trip) and writing it into the agent's
   * `gh` configuration. Splitting them would either mint twice or leave the
   * `gh` credential stale.
   */
  async spawnContext(): Promise<{
    env: Record<string, string>;
    claudeToken: string | null;
  }> {
    // The GitHub isolation variables come FIRST and unconditionally: a failure
    // to obtain a credential (below) must never be the reason the child falls
    // back on reading `$HOME/.gitconfig` and the machine's `gh` login.
    const gitEnv = await this.gitIdentityEnv();
    const credentials = await this.credentials();

    // `gh` gets its credential through its own config dir, never through the
    // environment (lot B). `GH_CONFIG_DIR` is absent only under the dev-only
    // `AZIZ_ALLOW_MACHINE_GH=1` escape hatch, where the machine's own `gh`
    // login is deliberately the one in use and must not be overwritten.
    const ghConfigDir = gitEnv['GH_CONFIG_DIR'];
    if (ghConfigDir !== undefined) {
      await this.prepareGhCredential(ghConfigDir, credentials.githubToken);
    }

    const secrets = gitEnv;
    const claudeToken = credentials.claudeToken;
    const otelConfig = this.deps.otel;
    if (otelConfig === undefined) {
      return { env: secrets, claudeToken };
    }
    let otelEnv: Readonly<Record<string, string>>;
    try {
      otelEnv = await buildOtelEnv(otelConfig);
    } catch (error) {
      // A misconfigured exporter (e.g. a headers file left world-readable)
      // must not cost the human their turn: run without telemetry and say so.
      await this.deps.journal('otel.failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return { env: secrets, claudeToken };
    }
    if (Object.keys(otelEnv).length === 0) {
      return { env: secrets, claudeToken };
    }
    await this.deps.journal('otel.enabled', {
      endpoint: otelEnv['OTEL_EXPORTER_OTLP_ENDPOINT'] ?? null,
      metricsOnly: otelConfig.metricsOnly === true,
      // The headers VALUE is never journaled; only whether there was one.
      headers: otelEnv['OTEL_EXPORTER_OTLP_HEADERS'] !== undefined,
    });
    return { env: { ...otelEnv, ...secrets }, claudeToken };
  }

  /**
   * The token delivery for one spawn, or `undefined` when the agent
   * authenticates through its own `CLAUDE_CONFIG_DIR` login instead.
   *
   * `token.served` / `token.serve_failed` carry the method and the outcome and
   * never the secret — the shape `git.credential.served` already established
   * for the other credential.
   */
  claudeTokenDelivery(token: string | null): ClaudeTokenDelivery | undefined {
    if (token === null) return undefined;
    return {
      token,
      onServed: async (result) => {
        // AWAITED, never `void`: an unobserved append on the hot path of a
        // spawn is a journal write whose failure nobody would ever see.
        await this.deps.journal(result.ok ? 'token.served' : 'token.serve_failed', {
          kind: 'claude',
          method: `fd${String(CLAUDE_TOKEN_FD)}`,
          ...(result.ok ? {} : { error: result.error ?? 'unknown' }),
        });
      },
    };
  }

  /**
   * The environment that lets a process reach this host's socket for one
   * session. It is what the MCP stdio server is spawned with, and it is the
   * only supported way to speak the host protocol — so an end-to-end test
   * can drive the real socket through the real {@link HostClient} instead of
   * standing up a substitute host.
   */
  mcpServerEnv(channelId: string, threadId: string): Record<string, string> {
    return {
      AZIZ_HOST_SOCKET: this.deps.socketPath,
      // The MODEL token, and only it (threat model C2). The operator token
      // has no env var by design: adding one here would put the governance
      // half back inside the child's address space, which is the whole thing
      // this split exists to prevent.
      AZIZ_HOST_TOKEN: this.deps.sessionToken(),
      AZIZ_DEFAULT_CHANNEL: channelId,
      AZIZ_THREAD_ID: threadId,
      // The MCP client must outlive the host's own ask timeout, or it would
      // report a transport timeout instead of the host's deny.
      AZIZ_APPROVE_TIMEOUT_MS: String(this.deps.askTimeoutMs + 60_000),
    };
  }

  /**
   * Both MCP servers of a session.
   *
   * They are two processes on purpose (rev. 2, §1): `aziz` carries the
   * approval bridge and is auto-allowed by the generated settings, while
   * `azizco` mutates the company and is subject to the agent's ordinary
   * policy. Splitting them at the server level is what makes that distinction
   * expressible as a permission pattern (`mcp__aziz__*` vs `mcp__azizco__*`).
   * The company server is only wired in when the host actually has a company.
   */
  private buildMcpConfig(channelId: string, threadId: string): object {
    const env = this.mcpServerEnv(channelId, threadId);
    const servers: Record<string, unknown> = {
      aziz: {
        type: 'stdio',
        command: process.execPath,
        args: [this.deps.mcpServerEntry],
        env,
      },
    };
    if (this.deps.hasCompany()) {
      servers['azizco'] = {
        type: 'stdio',
        command: process.execPath,
        args: [this.deps.companyMcpServerEntry],
        env,
      };
    }
    // A third namespace for the same reason `azizco` is one (phase 4, rev. 2
    // §1): `mcp__azizsk__*` is deliberately NOT in the generated allowlist, so
    // acquiring a skill follows the agent's ordinary policy instead of riding
    // on the approval bridge's exemption. It carries both "ask the host to
    // widen what I can do" tools — `skill_acquire` and `account_request` — so
    // it is wired in as soon as EITHER capability is on; each tool refuses on
    // its own when its own capability is off.
    if (this.deps.skillsEnabled() || this.deps.config.capabilities.account_request !== 'off') {
      servers['azizsk'] = {
        type: 'stdio',
        command: process.execPath,
        args: [this.deps.skillsMcpServerEntry],
        env,
      };
    }
    return { mcpServers: servers };
  }

  /**
   * Write the session's MCP configuration to a 0600 file in the agent's 0700
   * state directory and return its path.
   *
   * The configuration carries {@link mcpServerEnv}'s session token, which is
   * what authenticates the MCP server to the host socket. Passing it inline
   * to `--mcp-config` would publish it in the CLI's argument vector, and an
   * argument vector is world-readable through `ps` — including to the agent's
   * own `Bash` tool, which could then speak the host protocol directly and
   * bypass every approval. On disk, the file is reachable only by the agent's
   * uid, and the `state/` deny rules keep the agent's own tools away from it.
   *
   * Public so a test can assert on the real file and the real argument
   * vector built from it.
   */
  async writeMcpConfig(channelId: string, threadId: string): Promise<string> {
    const path = this.mcpConfigPathFor(threadId);
    await writeFile(path, `${JSON.stringify(this.buildMcpConfig(channelId, threadId))}\n`, {
      mode: 0o600,
    });
    // `writeFile`'s mode only applies when it creates the file; force it so a
    // pre-existing file from an earlier run cannot keep looser permissions.
    await chmod(path, 0o600);
    return path;
  }

  /**
   * One `mcp-config-<hash>.json` per thread (see the `mcpConfigDir` field
   * doc for why this must not be a single shared path once two turns can run
   * concurrently). Hashed rather than the raw thread id: a thread id is not
   * guaranteed to be filesystem-safe (Slack thread `ts` values carry a `.`,
   * autonomy attempt ids carry a `:`), and a hash keeps the filename bounded
   * regardless of what the id looks like.
   */
  private mcpConfigPathFor(threadId: string): string {
    const digest = createHash('sha256').update(threadId).digest('hex').slice(0, 32);
    return join(this.deps.mcpConfigDir, `mcp-config-${digest}.json`);
  }
}
