/**
 * The permission prompt, the operator's approval frames, and audit notes.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import { evaluatePolicy, type ApprovalRequest } from '@aziz/core';

import type { HostRequest } from '../../protocol.js';
import { safeToolInput } from '../journal-safe.js';
import { type HostRequestHandlersDeps } from './shared.js';

/** Result shape expected by `claude --permission-prompt-tool`. */
type PermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string };

export class ApprovalHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * Host-side re-evaluation of the agent's policy for one permission
   * request. `deny` never reaches the human; `auto` is allowed and journaled
   * (the CLI settings would have let it through anyway, this is the second
   * layer); only `ask` opens an approval.
   */
  async onApprove(request: Extract<HostRequest, { kind: 'approve' }>): Promise<PermissionResult> {
    const decision = evaluatePolicy(this.deps.policy(), request.tool, request.input);
    const base = {
      tool: request.tool,
      rule: decision.rule,
      reason: decision.reason,
      ...safeToolInput(request.input),
    };

    if (decision.decision === 'deny') {
      await this.deps.journal('policy.denied', base);
      return { behavior: 'deny', message: `refusé par la politique : ${decision.reason}` };
    }
    if (decision.decision === 'auto') {
      await this.deps.journal('policy.auto', base);
      return { behavior: 'allow' };
    }

    const gate = this.deps.gate();
    if (gate === undefined) {
      await this.deps.journal('policy.denied', { ...base, error: 'approval gate unavailable' });
      return { behavior: 'deny', message: 'hôte non démarré : approbation impossible' };
    }

    const outcome = await gate.request({
      agent: this.deps.agent,
      tool: request.tool,
      input: request.input,
      reason: decision.reason,
      timeoutMs: this.timeoutForRule(decision.rule),
    });
    if (outcome.status === 'approved') {
      return { behavior: 'allow' };
    }
    return {
      behavior: 'deny',
      message: outcome.status === 'expired' ? 'approbation expirée' : 'approbation refusée',
    };
  }

  /**
   * The timeout for one `ask` decision: the first {@link askTimeoutOverrides}
   * entry whose `match` equals `rule` exactly, else {@link askTimeoutMs}.
   * `rule` is `null` for a decision with no matched `ask` rule (e.g. an
   * autonomy-level escalation) — that case always falls back to the default.
   */
  private timeoutForRule(rule: string | null): number {
    if (rule === null) return this.deps.askTimeoutMs;
    const override = this.deps.askTimeoutOverrides.find((entry) => entry.match === rule);
    return override?.timeoutMs ?? this.deps.askTimeoutMs;
  }

  /**
   * The operator approval surface (rev. 2, §6): `aziz approvals
   * list|approve|deny`, the dashboard's Approbations page, and nothing else.
   *
   * WHY `isAuthorized` IS TRUE HERE, now that C2 is closed. The host does not
   * read `users.json` and has no way to check an identity against
   * `slack.allow_users` — that check belongs to the surface that authenticated
   * the human (the dashboard's role check, or the local account running the
   * CLI). What the host CAN require, and now does, is two things the audit
   * called for:
   *
   *  - the frame arrived on the OPERATOR token, which never leaves the
   *    agent's 0700 state directory and is never handed to the model, so a
   *    model with code execution can no longer resolve its own approvals;
   *  - `by` is a PRINCIPAL and not a free string (`dashboard:<user id>`,
   *    `cli:<uid>`, `slack:<Uxxx>`), enforced by the transport, so the audit
   *    line always names the channel that asserted the decision.
   *
   * A Slack click takes an entirely different path ({@link ApprovalNotifier.handleClick}),
   * where `allow_users` IS consulted and a peer agent's click is refused.
   */
  onApprovalsList(): Promise<ApprovalRequest[]> {
    return this.deps.pendingApprovals();
  }

  async onApprovalsResolve(
    request: Extract<HostRequest, { kind: 'approvals_resolve' }>,
  ): Promise<{ ok: true; resolved: boolean }> {
    const gate = this.deps.gate();
    if (gate === undefined) {
      throw new Error('hôte non démarré : aucune approbation en attente');
    }
    const resolved = await gate.resolve(request.approvalId, request.approved, request.by, true);
    await this.deps.journal('approval.cli', {
      id: request.approvalId,
      approved: request.approved,
      by: request.by,
      resolved,
    });
    if (!resolved) {
      // An id the gate no longer holds is not "resolved: false, all good": the
      // request either never existed, or it already expired (and expiry
      // DENIES, per the frozen contract). Answering `ok` would let an
      // operator believe they had just unblocked a run that is in fact
      // already refused, so this is a clean, explicit error instead.
      throw new Error(
        `approbation ${request.approvalId} inconnue, deja resolue ou expiree : rien a decider`,
      );
    }
    return { ok: true, resolved };
  }

  // -------------------------------------------------------------------------
  // Workflows (lot 3) — the supervisor's engine, seen from an agent
  // -------------------------------------------------------------------------

  /**
   * `audit_note` — un outil local décrit un fait, l'hôte l'inscrit.
   *
   * C'est la moitié « écriture » de la trame décrite dans `protocol.ts` : le
   * helper `aziz git-credential` tourne dans SON propre processus, lancé par
   * `git` au milieu d'un tour, et la chaîne HMAC de l'agent n'admet qu'un seul
   * écrivain. Plutôt qu'un second format d'audit à côté de la chaîne, l'outil
   * envoie ce qu'il a fait et l'hôte — qui est cet unique écrivain — l'ajoute
   * à la chaîne comme n'importe lequel de ses propres événements, filtres de
   * secret et de taille compris.
   */
  async onAuditNote(request: Extract<HostRequest, { kind: 'audit_note' }>): Promise<{ ok: true }> {
    await this.deps.journal(request.type, request.data);
    return { ok: true };
  }
}
