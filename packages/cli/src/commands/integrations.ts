/**
 * Integrations management (phase 8): dashboard-manageable GitHub/Slack/Claude
 * connections for one agent, over the SAME vault keys and `agent.yaml`
 * fields `connect.ts` already uses -- no separate, divergent read/write path.
 *
 * `listIntegrations` is presence-only (`Vault.has`, never `.get`): it must
 * never decrypt or return a secret. `checkIntegration` is the one place that
 * DOES read a secret out of the vault, to make a real, bounded network call
 * with it -- the secret itself never leaves this function (not returned, not
 * logged, not journaled); only `{ok, detail, at}` plus a non-secret identity
 * (GitHub login/app slug, Slack team/bot user id) is persisted to
 * `state/integrations-status.json` and handed back to the caller.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';

import { createAppAuth } from '@octokit/auth-app';
import { checkMailAccount } from '@aziz/agent-host';
import {
  GITHUB_APP_PRIVATE_KEY,
  GITHUB_PAT,
  MAIL_APP_PASSWORD,
  MAIL_USER,
  parseAgentConfig,
  resolveMailEndpoints,
  resolveRequireAuthResults,
  withoutMail,
} from '@aziz/core';
import { WebClient } from '@slack/web-api';

import { agentPaths, pathExists } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { connectGithubPat, connectMailAccount } from './connect.js';

const SLACK_BOT_TOKEN = 'SLACK_BOT_TOKEN';
const SLACK_APP_TOKEN = 'SLACK_APP_TOKEN';

/** How long a real ping (GitHub or Slack) is allowed to run before it counts as a failure. */
const PING_TIMEOUT_MS = 10_000;

export type IntegrationKind = 'github' | 'slack' | 'mail';

/** One persisted ping result -- never a secret, only what `checkIntegration` learned. */
export interface IntegrationStatusEntry {
  ok: boolean;
  detail: string;
  at: string;
  account?: string;
  team?: string;
  botUserId?: string;
  /** Mail only: the mailbox address the check authenticated as. Never a password. */
  address?: string;
  /**
   * GitHub PAT only: the OAuth scopes GitHub reports for the token, read from
   * the `x-oauth-scopes` response header. A fine-grained PAT reports none (its
   * permissions are per-repository and not exposed here), which is precisely
   * why an EMPTY list is the good outcome, not a missing one.
   */
  scopes?: string[];
  /** Subset of {@link scopes} that grants far more than an agent needs. */
  broadScopes?: string[];
}

interface IntegrationsStatusFile {
  github?: IntegrationStatusEntry;
  slack?: IntegrationStatusEntry;
  mail?: IntegrationStatusEntry;
}

export interface ListIntegrationsResult {
  github: {
    connected: boolean;
    mode: 'pat' | 'app' | null;
    account?: string;
    /** Scopes the last check read off the token. Empty = fine-grained PAT or App. */
    scopes?: string[];
    /** Non-empty means the card must warn: this token can do far more than push. */
    broadScopes?: string[];
    lastCheck?: { ok: boolean; detail: string; at: string };
  };
  slack: {
    connected: boolean;
    botUserId?: string;
    team?: string;
    lastCheck?: { ok: boolean; detail: string; at: string };
  };
  mail: {
    connected: boolean;
    /** From `agent.yaml`, not from the vault: the mailbox address, never the login secret. */
    address?: string;
    provider?: string;
    sendPolicy?: 'ask' | 'auto';
    /** How many senders may address this agent. Zero means it hears nobody. */
    allowedSenders?: number;
    lastCheck?: { ok: boolean; detail: string; at: string };
  };
  claude: { configDir: string | null };
}

export interface ConnectGithubResult {
  ok: boolean;
  error?: string;
}

export interface CheckIntegrationResult {
  ok: boolean;
  detail: string;
  at: string;
}

/** `error instanceof Error ? error.message : String(error)`, with a clearer wording for an aborted (timed out) fetch. */
function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'AbortError') return `delai depasse (${String(PING_TIMEOUT_MS / 1000)} s)`;
    return error.message;
  }
  return String(error);
}

async function readIntegrationsStatus(path: string): Promise<IntegrationsStatusFile> {
  try {
    const raw = await readFile(path, 'utf8');
    return JSON.parse(raw) as IntegrationsStatusFile;
  } catch {
    // Missing, or corrupt: this file is a cache of the last real ping, never
    // the source of truth for `connected`, so an unreadable copy is treated
    // as "no check yet" rather than a hard failure.
    return {};
  }
}

/** Atomic tmp+rename write, 0600, merging into whatever the file already holds for the other kind. */
async function writeIntegrationsStatusEntry(
  path: string,
  kind: IntegrationKind,
  entry: IntegrationStatusEntry,
): Promise<void> {
  const current = await readIntegrationsStatus(path);
  current[kind] = entry;
  const tmpPath = `${path}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmpPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpPath, path);
}

/**
 * Classic-PAT scopes an agent must never need.
 *
 * `repo` is whole-account write access to every repository the human can
 * reach, public and private — the blast radius of a prompt injection with one
 * of these is the operator's entire GitHub account, not one repo. `admin:org`
 * and `delete_repo` are destructive at the organisation level; `workflow` can
 * rewrite the CI that reviews the agent's own PRs.
 *
 * The fix is always the same and is what the RUNBOOK recommends: a
 * fine-grained PAT scoped to the repositories the agent actually works in
 * (fine-grained tokens report NO scope here at all), or a GitHub App.
 */
const BROAD_GITHUB_SCOPES = new Set([
  'repo',
  'admin:org',
  'admin:repo_hook',
  'delete_repo',
  'workflow',
  'write:packages',
]);

/** Split the `x-oauth-scopes` header GitHub returns for a classic PAT. */
export function parseGithubScopes(header: string | null): string[] {
  if (header === null) return [];
  return header
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope !== '');
}

/** Those of `scopes` that are wider than an agent's job ever requires. */
export function broadGithubScopes(scopes: readonly string[]): string[] {
  return scopes.filter((scope) => BROAD_GITHUB_SCOPES.has(scope));
}

/**
 * `GET https://api.github.com/user` with a PAT -- the phase-1 GitHub identity
 * shape, and what `aziz connect check <agent> github` reports: the login the
 * agent actually acts as (never the token) and the scopes GitHub attributes
 * to that token, so an over-broad credential is visible before it is used.
 */
async function pingGithubUser(token: string): Promise<{
  ok: boolean;
  detail: string;
  account?: string;
  scopes?: string[];
  broadScopes?: string[];
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `token ${token}`,
        'User-Agent': 'aziz-cli',
        Accept: 'application/vnd.github+json',
      },
      signal: controller.signal,
    });
    if (res.ok) {
      const body = (await res.json()) as { login?: unknown };
      const login = typeof body.login === 'string' ? body.login : undefined;
      const scopes = parseGithubScopes(res.headers.get('x-oauth-scopes'));
      const broad = broadGithubScopes(scopes);
      const scopeDetail =
        scopes.length === 0
          ? ' ; portee fine (aucun scope classique)'
          : broad.length > 0
            ? ` ; SCOPES LARGES : ${broad.join(', ')} — preferez un PAT fine-grained par depot`
            : ` ; scopes : ${scopes.join(', ')}`;
      return {
        ok: true,
        detail: `${login !== undefined ? `connecte en tant que ${login}` : 'connecte'}${scopeDetail}`,
        ...(login !== undefined ? { account: login } : {}),
        scopes,
        ...(broad.length > 0 ? { broadScopes: broad } : {}),
      };
    }
    return { ok: false, detail: `GitHub a repondu ${String(res.status)} ${res.statusText}` };
  } catch (error) {
    return { ok: false, detail: errorDetail(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** `GET https://api.github.com/app`, authenticated as the app itself (a JWT, not an installation token). */
async function pingGithubApp(
  appId: string,
  privateKey: string,
  installationId: string,
): Promise<{ ok: boolean; detail: string; account?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    const auth = createAppAuth({ appId, privateKey, installationId });
    const { token } = await auth({ type: 'app' });
    const res = await fetch('https://api.github.com/app', {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'aziz-cli',
        Accept: 'application/vnd.github+json',
      },
      signal: controller.signal,
    });
    if (res.ok) {
      const body = (await res.json()) as { slug?: unknown; name?: unknown };
      const account =
        typeof body.slug === 'string'
          ? body.slug
          : typeof body.name === 'string'
            ? body.name
            : undefined;
      return {
        ok: true,
        detail: account !== undefined ? `App GitHub "${account}" verifiee` : 'App GitHub verifiee',
        ...(account !== undefined ? { account } : {}),
      };
    }
    return { ok: false, detail: `GitHub a repondu ${String(res.status)} ${res.statusText}` };
  } catch (error) {
    return { ok: false, detail: errorDetail(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** `auth.test` with the bot token -- the real, minimal Slack liveness check. */
async function pingSlack(
  botToken: string,
): Promise<{ ok: boolean; detail: string; team?: string; botUserId?: string }> {
  const client = new WebClient(botToken);
  try {
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error(`delai depasse (${String(PING_TIMEOUT_MS / 1000)} s)`)),
        PING_TIMEOUT_MS,
      );
    });
    const result = await Promise.race([client.auth.test(), timeout]);
    const team = typeof result.team === 'string' ? result.team : undefined;
    const botUserId = typeof result.user_id === 'string' ? result.user_id : undefined;
    return {
      ok: true,
      detail: `connecte (team: ${team ?? '?'})`,
      ...(team !== undefined ? { team } : {}),
      ...(botUserId !== undefined ? { botUserId } : {}),
    };
  } catch (error) {
    return { ok: false, detail: errorDetail(error) };
  }
}

/**
 * `GET /api/admin/integrations?agent=` -- vault PRESENCE only (never a
 * secret value) plus the last real ping from `state/integrations-status.json`,
 * if any.
 */
export async function listIntegrations(
  azizHome: string,
  agent: string,
): Promise<ListIntegrationsResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  const vault = await loadAgentVault(paths);
  const status = await readIntegrationsStatus(paths.integrationsStatus);

  const githubMode = config.accounts.github?.kind ?? null;
  const githubConnected =
    githubMode === 'pat'
      ? await vault.has(GITHUB_PAT)
      : githubMode === 'app'
        ? await vault.has(GITHUB_APP_PRIVATE_KEY)
        : false;
  const slackConnected = (await vault.has(SLACK_BOT_TOKEN)) && (await vault.has(SLACK_APP_TOKEN));
  // A mailbox is connected only when BOTH halves are there: the `mail:`
  // section that says where to dial, and the two vault keys that say as whom.
  // Half a configuration is not a channel (see `buildMailChannel`).
  const mailConnected =
    config.mail !== undefined &&
    (await vault.has(MAIL_USER)) &&
    (await vault.has(MAIL_APP_PASSWORD));

  return {
    github: {
      connected: githubConnected,
      mode: githubMode,
      ...(status.github?.account !== undefined ? { account: status.github.account } : {}),
      ...(status.github?.scopes !== undefined ? { scopes: status.github.scopes } : {}),
      ...(status.github?.broadScopes !== undefined
        ? { broadScopes: status.github.broadScopes }
        : {}),
      ...(status.github !== undefined
        ? {
            lastCheck: { ok: status.github.ok, detail: status.github.detail, at: status.github.at },
          }
        : {}),
    },
    slack: {
      connected: slackConnected,
      ...(status.slack?.botUserId !== undefined ? { botUserId: status.slack.botUserId } : {}),
      ...(status.slack?.team !== undefined ? { team: status.slack.team } : {}),
      ...(status.slack !== undefined
        ? { lastCheck: { ok: status.slack.ok, detail: status.slack.detail, at: status.slack.at } }
        : {}),
    },
    mail: {
      connected: mailConnected,
      ...(config.mail !== undefined
        ? {
            address: config.mail.address,
            provider: config.mail.provider,
            sendPolicy: config.mail.send_policy,
            allowedSenders: config.mail.allow_senders.length,
          }
        : {}),
      ...(status.mail !== undefined
        ? { lastCheck: { ok: status.mail.ok, detail: status.mail.detail, at: status.mail.at } }
        : {}),
    },
    claude: { configDir: config.accounts.claude?.config_dir ?? null },
  };
}

/**
 * `POST /api/admin/integrations/mail` -- same mutation as `aziz connect mail`.
 * The application password never appears in the result, a log line or the
 * journal; only `{ok}` (or a validation message) comes back.
 */
export async function connectMail(
  azizHome: string,
  agent: string,
  input: {
    provider: 'gmail' | 'yahoo' | 'outlook' | 'custom';
    address: string;
    appPassword: string;
    allowSenders?: readonly string[] | undefined;
  },
): Promise<ConnectGithubResult> {
  try {
    await connectMailAccount(azizHome, agent, input);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** `POST /api/admin/integrations/github` -- same mutation as `aziz connect github --pat`. */
export async function connectGitHub(
  azizHome: string,
  agent: string,
  pat: string,
): Promise<ConnectGithubResult> {
  try {
    await connectGithubPat(azizHome, agent, pat);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * `POST /api/admin/integrations/disconnect` -- removes `kind`'s vault keys.
 * Never fails when a key is already absent: disconnecting an
 * already-disconnected integration is idempotent.
 */
export async function disconnectIntegration(
  azizHome: string,
  agent: string,
  kind: IntegrationKind,
): Promise<{ ok: boolean }> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const vault = await loadAgentVault(paths);
  if (kind === 'github') {
    await vault.delete(GITHUB_PAT);
    await vault.delete(GITHUB_APP_PRIVATE_KEY);
  } else if (kind === 'mail') {
    await vault.delete(MAIL_USER);
    await vault.delete(MAIL_APP_PASSWORD);
    // The `mail:` section goes too: a configuration with no credentials is a
    // host that retries a doomed login every poll interval, and an address
    // still shown as the agent's own in a dashboard nobody can use.
    const yaml = await readFile(paths.agentYaml, 'utf8');
    const updated = withoutMail(yaml);
    if (updated !== yaml) await writeFile(paths.agentYaml, updated, { mode: 0o600 });
  } else {
    await vault.delete(SLACK_BOT_TOKEN);
    await vault.delete(SLACK_APP_TOKEN);
  }
  return { ok: true };
}

/**
 * `POST /api/admin/integrations/check` -- a REAL, bounded (10 s) ping
 * against the live provider, using whatever secret is currently in the
 * vault. Persists `{ok, detail, at}` (plus any non-secret identity learned)
 * to `state/integrations-status.json`; never the secret itself.
 */
export async function checkIntegration(
  azizHome: string,
  agent: string,
  kind: IntegrationKind,
): Promise<CheckIntegrationResult> {
  const paths = agentPaths(azizHome, agent);
  if (!(await pathExists(paths.agentYaml))) {
    throw new Error(`agent "${agent}" introuvable : ${paths.agentYaml} n'existe pas`);
  }
  const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
  const vault = await loadAgentVault(paths);
  const at = new Date().toISOString();

  if (kind === 'github') {
    const github = config.accounts.github;
    let result: {
      ok: boolean;
      detail: string;
      account?: string;
      scopes?: string[];
      broadScopes?: string[];
    };
    if (github?.kind === 'app') {
      if (github.app_id === undefined || github.installation_id === undefined) {
        result = {
          ok: false,
          detail: 'configuration GitHub App incomplete (app_id/installation_id manquants)',
        };
      } else if (!(await vault.has(GITHUB_APP_PRIVATE_KEY))) {
        result = { ok: false, detail: 'aucune cle GitHub App dans le coffre' };
      } else {
        result = await pingGithubApp(
          github.app_id,
          await vault.get(GITHUB_APP_PRIVATE_KEY),
          github.installation_id,
        );
      }
    } else if (!(await vault.has(GITHUB_PAT))) {
      result = { ok: false, detail: 'aucun PAT GitHub dans le coffre' };
    } else {
      result = await pingGithubUser(await vault.get(GITHUB_PAT));
    }
    await writeIntegrationsStatusEntry(paths.integrationsStatus, 'github', { ...result, at });
    return { ok: result.ok, detail: result.detail, at };
  }

  if (kind === 'mail') {
    const mail = config.mail;
    let result: { ok: boolean; detail: string; address?: string };
    if (mail === undefined) {
      result = { ok: false, detail: "aucune section mail: dans l'agent.yaml" };
    } else if (!(await vault.has(MAIL_USER)) || !(await vault.has(MAIL_APP_PASSWORD))) {
      result = { ok: false, detail: "aucun mot de passe d'application dans le coffre" };
    } else {
      // The one place a mail secret is read: to make a REAL login. It is
      // never returned, logged or journaled -- only `{ok, detail}` is.
      const endpoints = resolveMailEndpoints(mail);
      const checked = await checkMailAccount({
        user: await vault.get(MAIL_USER),
        password: await vault.get(MAIL_APP_PASSWORD),
        imap: endpoints.imap,
        smtp: endpoints.smtp,
      });
      // Threat model H4: `custom` gets no `Authentication-Results` default,
      // because a self-hosted server may stamp none — and a mailbox that
      // hears nobody looks exactly like a mailbox that works. The check is
      // the moment to say so out loud, next to a login that just succeeded.
      const warning =
        !resolveRequireAuthResults(mail) && checked.ok
          ? " — ATTENTION : require_auth_results est desactive (provider: custom). L'authenticite de " +
            "l'expediteur repose sur le seul en-tete From:, qui est forgeable. Activez " +
            'mail.require_auth_results: true si votre serveur pose bien Authentication-Results.'
          : '';
      result = { ...checked, detail: `${checked.detail}${warning}`, address: mail.address };
    }
    await writeIntegrationsStatusEntry(paths.integrationsStatus, 'mail', { ...result, at });
    return { ok: result.ok, detail: result.detail, at };
  }

  if (!(await vault.has(SLACK_BOT_TOKEN))) {
    const result = { ok: false, detail: 'aucun jeton bot Slack dans le coffre' };
    await writeIntegrationsStatusEntry(paths.integrationsStatus, 'slack', { ...result, at });
    return { ...result, at };
  }
  const pingResult = await pingSlack(await vault.get(SLACK_BOT_TOKEN));
  await writeIntegrationsStatusEntry(paths.integrationsStatus, 'slack', { ...pingResult, at });
  return { ok: pingResult.ok, detail: pingResult.detail, at };
}
