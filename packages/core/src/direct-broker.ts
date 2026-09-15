/**
 * `DirectVaultBroker` -- the only {@link AccountBroker} phase 4 ships (plan
 * decision 3: "brokers hébergés = planned", Composio/Nango stay out of
 * scope). There is no OAuth flow here at all: connecting an account means an
 * operator runs `aziz connect account <agent> <app>`, pastes a token, and it
 * lands in the agent's own vault under `ACCOUNT_<APP>_TOKEN`. This broker's
 * whole job is to make that convention legible through the
 * {@link AccountBroker} interface, so the `account_request` MCP tool (wired by
 * a later lot) has something real to call.
 *
 * What it explicitly does NOT do:
 *
 * - {@link DirectVaultBroker.beginConnect} never opens a browser or returns a
 *   real URL -- `authUrl` is always `''`. The MCP tool this broker backs is
 *   expected to turn the returned instructions into an `ask` approval
 *   telling a human to run `aziz connect account <agent> <app>` (plan decision
 *   3); this class
 *   only tracks *whether* that has happened, never performs it.
 * - {@link DirectVaultBroker.execute} always throws {@link NotSupportedError}.
 *   A direct broker holds no session of its own to execute anything with --
 *   the token it manages is handed to the AGENT (via the vault), and the
 *   agent calls the third-party API itself. "Broker-side execution" is a
 *   hosted-broker feature (Composio/Nango), explicitly `planned`, not this.
 */

import type { AccountBroker, ConnectedAccount, Vault } from './interfaces.js';

/** Thrown by {@link DirectVaultBroker.execute}: this broker never runs anything itself. */
export class NotSupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotSupportedError';
  }
}

/**
 * The vault key a BROKER account's token is stored under:
 * `accountTokenKey("notion")` -> `"ACCOUNT_NOTION_TOKEN"`.
 *
 * ## Why the `ACCOUNT_` prefix exists (phase 4 review, major 11)
 *
 * The original convention was a bare `<APP>_TOKEN`, which made
 * {@link DirectVaultBroker.listAccounts} claim every `*_TOKEN` key in the
 * vault as a "connected account". That is wrong twice over: `SLACK_BOT_TOKEN`,
 * `SLACK_APP_TOKEN`, `GITHUB_PAT` and `CLAUDE_CODE_OAUTH_TOKEN` are the
 * agent's own *infrastructure* credentials — its mouth, its identity, its
 * login — not third-party accounts an operator connected on its behalf, and
 * `account_request` must not report "slack is already connected" as if it were
 * one. It also meant any future `*_TOKEN` key silently became a phantom
 * account.
 *
 * So broker accounts get their own namespace, and only it is enumerated.
 * `aziz connect account <agent> <app>` writes `ACCOUNT_<APP>_TOKEN` from now
 * on. The existing `SLACK_*` / `GITHUB_*` / `CLAUDE_*` keys are deliberately
 * NOT migrated and NOT renamed: they are read by name elsewhere (the Slack
 * port, the GitHub identity, the CLI child's env), they were never broker
 * accounts, and touching them would break every already-provisioned agent for
 * no gain.
 */
export function accountTokenKey(app: string): string {
  return `ACCOUNT_${app.toUpperCase()}_TOKEN`;
}

/**
 * `"ACCOUNT_NOTION_TOKEN"` -> `"notion"`; the inverse of
 * {@link accountTokenKey}. `null` for every other key, INCLUDING the
 * infrastructure credentials that merely end in `_TOKEN`.
 */
const TOKEN_KEY_PATTERN = /^ACCOUNT_([A-Z][A-Z0-9_]*)_TOKEN$/;
function appFromKey(key: string): string | null {
  const match = TOKEN_KEY_PATTERN.exec(key);
  return match?.[1] !== undefined ? match[1].toLowerCase() : null;
}

/** `beginConnect`'s `requestId`: round-trips `entity`/`app` without needing separate state. */
function encodeRequestId(entity: string, app: string): string {
  return `direct:${encodeURIComponent(entity)}:${encodeURIComponent(app)}`;
}

/** Thrown by {@link DirectVaultBroker.checkConnect} for a `requestId` it did not issue. */
export class InvalidRequestIdError extends Error {
  constructor(requestId: string) {
    super(`not a DirectVaultBroker requestId: ${JSON.stringify(requestId)}`);
    this.name = 'InvalidRequestIdError';
  }
}

function decodeRequestId(requestId: string): { entity: string; app: string } {
  const parts = requestId.split(':');
  if (parts.length !== 3 || parts[0] !== 'direct') {
    throw new InvalidRequestIdError(requestId);
  }
  return { entity: decodeURIComponent(parts[1] ?? ''), app: decodeURIComponent(parts[2] ?? '') };
}

/**
 * The one {@link AccountBroker} implementation phase 4 ships: no OAuth, no
 * hosted session -- just the agent's own vault, read through the
 * `ACCOUNT_<APP>_TOKEN` naming convention that `aziz connect account` writes.
 */
export class DirectVaultBroker implements AccountBroker {
  private readonly vault: Vault;

  constructor(vault: Vault) {
    this.vault = vault;
  }

  /**
   * There is no automated OAuth flow to begin (plan decision 3): `authUrl` is
   * always empty, and the `requestId` merely encodes which app/entity this
   * connection is about, so {@link checkConnect} can answer without any
   * broker-side state of its own. The human-facing instruction -- run
   * `aziz connect account <agent> <app>` -- is the caller's job to surface
   * (typically as an
   * `ask` approval), not this method's.
   */
  async beginConnect(entity: string, app: string): Promise<{ authUrl: string; requestId: string }> {
    await Promise.resolve();
    return { authUrl: '', requestId: encodeRequestId(entity, app) };
  }

  /**
   * `connected` exactly when `ACCOUNT_<APP>_TOKEN` is present in the vault;
   * `pending` otherwise. There is no `revoked` state distinct from "absent" -- once a
   * token is deleted ({@link revoke}), a direct connection has no memory of
   * ever having existed, which is the correct behaviour for a store that
   * holds nothing but the current token.
   */
  async checkConnect(requestId: string): Promise<ConnectedAccount> {
    const { entity, app } = decodeRequestId(requestId);
    const connected = await this.vault.has(accountTokenKey(app));
    return { app, entity, status: connected ? 'connected' : 'pending' };
  }

  /**
   * Every `ACCOUNT_<APP>_TOKEN` key currently in the vault, mapped back to an
   * app name — and ONLY those: see {@link accountTokenKey} for why a bare
   * `<APP>_TOKEN` is not enumerated any more. `entity` is echoed as given --
   * this broker has no per-entity vault partitioning; the vault it is
   * constructed over already belongs to one agent.
   */
  async listAccounts(entity: string): Promise<ConnectedAccount[]> {
    const keys = await this.vault.list();
    const accounts: ConnectedAccount[] = [];
    for (const key of keys) {
      const app = appFromKey(key);
      if (app !== null) {
        accounts.push({ app, entity, status: 'connected' });
      }
    }
    return accounts;
  }

  /** Delete `ACCOUNT_<APP>_TOKEN`. A no-op (not an error) if it was never connected. */
  async revoke(entity: string, app: string): Promise<void> {
    void entity;
    if (await this.vault.has(accountTokenKey(app))) {
      await this.vault.delete(accountTokenKey(app));
    }
  }

  /**
   * Always throws. A direct broker never runs a third-party call on the
   * agent's behalf -- the token lives in the agent's own vault precisely so
   * the agent's own session (via `aziz connect`-provisioned credentials) is
   * what calls the API, not a broker acting as a hidden intermediary.
   */
  async execute(
    entity: string,
    app: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    void entity;
    void args;
    await Promise.resolve();
    throw new NotSupportedError(
      `DirectVaultBroker ne fournit aucune execution hebergee pour "${app}" (${tool}) : ` +
        `il n'y a pas de broker heberge en phase 4. Connecte le compte via ` +
        `\`aziz connect account <agent> ${app}\` et utilise le jeton directement ` +
        `depuis l'agent.`,
    );
  }
}
