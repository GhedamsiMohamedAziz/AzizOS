/**
 * Per-agent GitHub identity (phase 2, lot E).
 *
 * An agent reaches GitHub either as a **GitHub App installation** (the
 * production shape: one app per agent, tokens minted on demand and valid one
 * hour) or with a **personal access token** (the phase-1 shape, kept working).
 * Both are exposed behind {@link GitTokenProvider} so the runtime has exactly
 * one thing to call at spawn time.
 *
 * Security shape (phase-2 plan rev. 2, §3/§4):
 *
 * - The private key (or the PAT) never leaves the agent's age vault; only the
 *   short-lived token derived from it is handed out.
 * - A token is fetched **per spawn** and injected in the environment of the
 *   `claude` child process only — never in the container's `Config.Env`
 *   (`docker inspect` shows it in clear), never on an argument vector, never
 *   in the journal.
 * - A task running longer than one hour can outlive its installation token;
 *   intra-task refresh is phase 3 (rev. 2, §4).
 */

import { createAppAuth } from '@octokit/auth-app';

import type { Vault } from './interfaces.js';
import type { AgentConfig } from './schema.js';

/** Vault key holding the GitHub App private key (PEM), for `kind: app`. */
export const GITHUB_APP_PRIVATE_KEY = 'GITHUB_APP_PRIVATE_KEY';

/** Vault key holding the personal access token, for `kind: pat`. */
export const GITHUB_PAT = 'GITHUB_PAT';

/**
 * Renew an installation token this long before it expires. GitHub issues them
 * with a one-hour TTL; five minutes of margin covers a long turn start and a
 * slow clock without ever handing out a token that dies mid-call.
 */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** A git credential: the token itself and, when it has one, its expiry. */
export interface GitToken {
  token: string;
  /** ISO-8601 expiry, or `null` for a credential that does not expire (PAT). */
  expiresAt: string | null;
}

/** The one thing the runtime needs from a GitHub identity. */
export interface GitTokenProvider {
  /** A token valid *now*, minted or served from cache as needed. */
  getInstallationToken(): Promise<GitToken>;
}

/**
 * Cache decision for an installation token, extracted as a pure function so
 * the renewal rule is tested directly rather than against GitHub's clock.
 *
 * - `null` expiry (a PAT) never needs refreshing.
 * - An expiry that is not a parseable date refreshes: an unreadable deadline
 *   must not be read as "still valid" (fail-closed).
 *
 * @param expiresAt ISO-8601 expiry of the cached token, or `null`.
 * @param now Current time, in epoch milliseconds.
 */
export function shouldRefresh(expiresAt: string | null, now: number): boolean {
  if (expiresAt === null) {
    return false;
  }
  const deadline = Date.parse(expiresAt);
  if (Number.isNaN(deadline)) {
    return true;
  }
  return deadline - now < TOKEN_REFRESH_MARGIN_MS;
}

/** Constructor options for {@link GitHubAppAuth}. */
export interface GitHubAppAuthOptions {
  /** Numeric app id, as a string (`agent.yaml` keeps it textual). */
  appId: string;
  /** The app's private key, PEM-encoded — read from the vault, never from disk. */
  privateKey: string;
  /** The installation this agent acts through. */
  installationId: string;
}

/**
 * GitHub App installation authentication for one agent.
 *
 * Holds the last token it minted and reuses it until it is within
 * {@link TOKEN_REFRESH_MARGIN_MS} of expiry, so a burst of spawns costs one
 * API call rather than one per spawn.
 */
export class GitHubAppAuth implements GitTokenProvider {
  private readonly auth: ReturnType<typeof createAppAuth>;
  private cached: GitToken | null = null;

  constructor(options: GitHubAppAuthOptions) {
    this.auth = createAppAuth({
      appId: options.appId,
      privateKey: options.privateKey,
      installationId: options.installationId,
    });
  }

  /**
   * A valid installation token, from the in-memory cache when it still has
   * more than {@link TOKEN_REFRESH_MARGIN_MS} to live, otherwise freshly
   * minted against the GitHub API.
   *
   * ASSUMED TRADE-OFF — the token is reused across turns, up to T-5 min.
   * Minting one token per turn would be strictly "fresher", but an
   * installation token is valid one hour by construction, so per-turn minting
   * buys no security (the previous token stays valid regardless) and spends
   * GitHub's app rate limit for nothing. What actually matters is that a
   * token never reaches a child process after it has expired, and that is
   * guaranteed structurally rather than by luck: every spawn goes through
   * this method, which compares `expiresAt` against the clock and re-mints
   * inside the 5-minute margin. The blast radius of the reuse window is a
   * token that is already scoped to this single installation and that lives
   * only in the memory of the spawning process — never in `Config.Env`, never
   * on disk, never journalled.
   */
  async getInstallationToken(): Promise<GitToken> {
    const cached = this.cached;
    if (cached !== null && !shouldRefresh(cached.expiresAt, Date.now())) {
      return cached;
    }
    const authentication = await this.auth({ type: 'installation' });
    const fresh: GitToken = {
      token: authentication.token,
      expiresAt: authentication.expiresAt,
    };
    this.cached = fresh;
    return fresh;
  }
}

/** A vault-held PAT, presented through the same interface as an App token. */
class PersonalAccessTokenProvider implements GitTokenProvider {
  constructor(private readonly token: string) {}

  getInstallationToken(): Promise<GitToken> {
    return Promise.resolve({ token: this.token, expiresAt: null });
  }
}

/**
 * Build the agent's GitHub token provider from its `agent.yaml` account block
 * and its vault.
 *
 * @param vault The agent's vault; the private key / PAT is read from it and
 *   nowhere else.
 * @param github `accounts.github`, or `undefined` for an agent with no GitHub
 *   identity.
 * @returns The provider, or `null` when the agent declares no GitHub account
 *   or has not been connected yet (its vault holds no credential). A `null`
 *   means "no token to inject", never a silent downgrade of `kind`.
 * @throws {Error} When `kind: app` is declared without `app_id` /
 *   `installation_id` — a configuration error the runtime must not paper over.
 */
export async function loadGitHubAuthFromVault(
  vault: Vault,
  github: AgentConfig['accounts']['github'],
): Promise<GitTokenProvider | null> {
  if (github === undefined) {
    return null;
  }

  if (github.kind === 'app') {
    if (github.app_id === undefined || github.installation_id === undefined) {
      throw new Error(
        'accounts.github.kind vaut "app" mais app_id et/ou installation_id manquent dans agent.yaml',
      );
    }
    if (!(await vault.has(GITHUB_APP_PRIVATE_KEY))) {
      return null;
    }
    return new GitHubAppAuth({
      appId: github.app_id,
      privateKey: await vault.get(GITHUB_APP_PRIVATE_KEY),
      installationId: github.installation_id,
    });
  }

  if (!(await vault.has(GITHUB_PAT))) {
    return null;
  }
  return new PersonalAccessTokenProvider(await vault.get(GITHUB_PAT));
}
