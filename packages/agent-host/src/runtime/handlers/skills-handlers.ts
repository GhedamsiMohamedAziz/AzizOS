/**
 * Widening what the agent can do: acquire a skill, request an account.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import { accountTokenKey, DirectVaultBroker } from '@aziz/core';

import type { HostRequest } from '../../protocol.js';
import {
  ACCOUNT_APP_PATTERN,
  ACCOUNT_REQUEST_MAX_PER_WINDOW,
  ACCOUNT_REQUEST_WINDOW_MS,
} from '../account-requests.js';
import { truncateForJournal } from '../journal-safe.js';
import { type HostRequestHandlersDeps } from './shared.js';

export class SkillsHandlers {
  private readonly deps: HostRequestHandlersDeps;
  /** Apps with an `account_request` approval currently pending (dedup, phase 4 review 8). */
  private readonly pendingAccountApps = new Set<string>();

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * `mcp__azizsk__skill_acquire` (phase 4, revision 2 §1/§2).
   *
   * The whole decision lives in {@link SkillAcquirer}: catalogue resolution,
   * the pinned clone, the advisory scan, the human approval, the allowlisted
   * copy into a plugin the HOST builds, the lock file and the journal. This
   * handler only refuses when the feature is off, and turns a refusal into a
   * tool error so the model sees that nothing was installed.
   */
  async onSkillAcquire(
    request: Extract<HostRequest, { kind: 'skill_acquire' }>,
  ): Promise<{ ok: true; name: string; commit: string; verdict: string; availableNextTurn: true }> {
    const skills = this.deps.skills();
    if (skills === undefined) {
      await this.deps.journal('skill.rejected', {
        name: request.need,
        reason:
          'acquisition de skills désactivée pour cet agent (capabilities ou catalogue absent)',
        verdict: null,
      });
      throw new Error("cet agent n'a pas l'acquisition de skills activée");
    }
    const result = await skills.acquire(request.need, request.source);
    if (!result.ok) {
      throw new Error(`acquisition refusée : ${result.reason}`);
    }
    return {
      ok: true,
      name: result.name,
      commit: result.commit,
      verdict: result.verdict,
      // Said out loud to the model: `--plugin-dir` is resolved at spawn, so
      // the skill is on disk but not in THIS session. Without this the model
      // would try to use a capability it does not yet have.
      availableNextTurn: true,
    };
  }

  /**
   * `mcp__azizsk__account_request` (phase 4, plan decision 3).
   *
   * There is no OAuth in phase 4 and no hosted broker: "connecting an account"
   * means a HUMAN runs `aziz connect <app>` and pastes a token into the
   * agent's vault. So this handler does exactly three things — journal the
   * request, ask a human, and (once approved) hand the model the human-facing
   * instructions plus the vault's current state, read through
   * {@link DirectVaultBroker}. It never returns a token, and never connects
   * anything itself.
   *
   * `capabilities.account_request` is a three-valued knob shared with the
   * other capabilities, but only two of its values are meaningful here:
   *
   * - `off` — refused outright, journaled as `account.rejected`.
   * - `ask` — the nominal path.
   * - `auto` — DOES NOT EXIST for a direct broker, and cannot: "automatic"
   *   would have to mean the host provisions a credential on its own, and the
   *   only thing that can produce one is a human with the third party's
   *   console. It is therefore treated as `ask`, with the downgrade journaled
   *   (`account.mode.downgraded`) rather than silently honoured — an operator
   *   who wrote `auto` in `agent.yaml` must be able to find out that it bought
   *   them nothing.
   */
  async onAccountRequest(request: Extract<HostRequest, { kind: 'account_request' }>): Promise<{
    ok: true;
    app: string;
    connected: boolean;
    connectedApps: string[];
    instructions: string;
  }> {
    const mode = this.deps.config.capabilities.account_request;
    const app = request.app.trim().toLowerCase();

    if (mode === 'off') {
      await this.deps.journal('account.rejected', {
        app: truncateForJournal(app),
        reason: 'capabilities.account_request = off',
      });
      throw new Error("cet agent n'a pas le droit de demander de nouveaux comptes");
    }
    if (!ACCOUNT_APP_PATTERN.test(app)) {
      // The app name becomes a vault key (`<APP>_TOKEN`) and a shell command
      // an operator is told to run, so anything but a plain lowercase
      // identifier is refused before it reaches either.
      await this.deps.journal('account.rejected', {
        app: truncateForJournal(app),
        reason: 'nom application invalide',
      });
      throw new Error(
        `nom d'application invalide : ${JSON.stringify(request.app)} ` +
          `(attendu ${String(ACCOUNT_APP_PATTERN)})`,
      );
    }

    // Dedup: one pending approval per app, ever. Nothing is gained by letting
    // an agent ask twice for the same account while the human has not answered
    // the first time — the second request carries no new information and its
    // only effect is another notification.
    if (this.pendingAccountApps.has(app)) {
      await this.deps.journal('account.request.duplicate', {
        app,
        reason: 'approbation deja pendante',
      });
      throw new Error(
        `une demande de compte "${app}" est déjà en attente de réponse : attends-la, ` +
          `n'en relance pas une seconde`,
      );
    }

    // Throttle: at most ACCOUNT_REQUEST_MAX_PER_WINDOW accepted requests per
    // hour, ALL APPS CONFOUNDED. Dedup alone bounds repetition per app but not
    // the total: a loop over a hundred plausible app names would still put a
    // hundred notifications in front of a human, which is how an approval
    // prompt stops being read. The window is kept in memory AND in
    // `state/account-requests.json`, so a host restart is not a way to reset
    // it.
    const admission = await this.deps.accountRequests.admit(Date.now());
    if (!admission.ok) {
      await this.deps.journal('account.request.throttled', {
        app,
        recent: admission.recent,
        max: ACCOUNT_REQUEST_MAX_PER_WINDOW,
        windowMs: ACCOUNT_REQUEST_WINDOW_MS,
        retryInMs: admission.retryInMs,
      });
      throw new Error(
        `trop de demandes de comptes : ${String(ACCOUNT_REQUEST_MAX_PER_WINDOW)} au maximum ` +
          `par heure, toutes applications confondues. Réessaie dans ` +
          `${String(Math.ceil(admission.retryInMs / 60_000))} min.`,
      );
    }

    await this.deps.journal('account.requested', { app, mode });
    if (mode === 'auto') {
      await this.deps.journal('account.mode.downgraded', {
        app,
        from: 'auto',
        to: 'ask',
        reason: "aucun broker heberge en phase 4 : 'auto' est impossible pour un broker direct",
      });
    }

    const gate = this.deps.gate();
    if (gate === undefined) {
      await this.deps.journal('account.rejected', { app, reason: 'approval gate unavailable' });
      throw new Error('hôte non démarré : impossible de demander une approbation');
    }

    const broker = new DirectVaultBroker(this.deps.vault);
    const entity = `agent:${this.deps.agent}`;
    const before = await broker.listAccounts(entity);
    const alreadyConnected = before.some((account) => account.app === app);

    this.pendingAccountApps.add(app);
    let outcome;
    try {
      outcome = await gate.request({
        agent: this.deps.agent,
        tool: 'account_request',
        input: { app },
        reason: [
          `${this.deps.agent} demande un compte "${app}".`,
          alreadyConnected
            ? `Un jeton ${accountTokenKey(app)} est DÉJÀ dans son coffre.`
            : `Aucun jeton ${accountTokenKey(app)} dans son coffre.`,
          `Approuver ne connecte rien : cela autorise seulement l'agent à te demander de lancer ` +
            `\`aziz connect account <agent> ${app}\`.`,
        ].join('\n'),
        timeoutMs: this.deps.askTimeoutMs,
      });
    } finally {
      this.pendingAccountApps.delete(app);
    }

    if (outcome.status !== 'approved') {
      await this.deps.journal('account.denied', { app, status: outcome.status });
      throw new Error(
        outcome.status === 'expired'
          ? `demande de compte "${app}" expirée sans réponse`
          : `demande de compte "${app}" refusée`,
      );
    }

    // Re-read after the approval: a human may well have run `aziz connect`
    // while the request was pending, which is exactly the outcome asked for.
    const accounts = await broker.listAccounts(entity);
    const connectedApps = accounts.map((account) => account.app).sort();
    const connected = connectedApps.includes(app);

    await this.deps.journal('account.approved', { app, connected, connectedApps });

    return {
      ok: true,
      app,
      connected,
      connectedApps,
      instructions: connected
        ? `Le compte "${app}" est déjà connecté : son jeton est dans ton coffre sous ` +
          `${accountTokenKey(app)} et t'est injecté dans l'environnement quand la ` +
          `configuration de l'agent le prévoit. Utilise-le tel quel, ne le recopie nulle part.`
        : `Demande à l'opérateur : « lance \`aziz connect account ${this.deps.agent} ${app}\` et ` +
          `colle le jeton ${app} ». Il n'y a aucun OAuth automatique ici. Tant qu'il ne l'a pas ` +
          `fait, tu n'as pas ce compte : dis-le et continue sans, ne tente pas de contourner.`,
    };
  }
}
