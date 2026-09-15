/**
 * The mail channel's outbound act, behind its three gates.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import { createHash } from 'node:crypto';

import { mailSendNeedsApproval, normalizeAddress } from '@aziz/core';

import { MAIL_CHANNEL } from '../../mail/mail-port.js';
import type { HostRequest } from '../../protocol.js';
import { approvalPreview, type HostRequestHandlersDeps } from './shared.js';

/**
 * How much of an outgoing mail's body a human is shown before approving it
 * (threat model H5). Long enough that a paragraph of exfiltrated context does
 * not hide past the cut, short enough to stay a Slack message.
 */
const MAIL_BODY_PREVIEW_CHARS = 800;

export class MailHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * `mcp__aziz__mail_send` (phase 9) — the mail channel's outbound act.
   *
   * Where `slack_reply` has one gate (the channel allowlist), a mail has
   * three, in this order, and the order is the point:
   *
   * 1. **A mailbox exists.** No `mail:` section, no port, no send.
   * 2. **The daily cap.** Checked BEFORE the approval so a send that could
   *    never happen does not first spend a human's attention; consumed only
   *    once the mail is truly about to leave, so a denied approval does not
   *    burn a slot.
   * 3. **`send_policy`.** `auto` skips the approval only for a recipient whose
   *    domain the operator listed in `auto_send_domains`; everything else —
   *    including every recipient under the default `ask` — waits for a human,
   *    which is a real `approval.requested` visible in the dashboard.
   *
   * `inReplyTo` defaults to the mail thread the current turn is answering, so
   * "réponds par mail à un mail" produces a properly threaded reply even when
   * the model omits the header it never saw.
   *
   * The journal records `mail.sent` (to, subject, message id) and
   * `mail.message.out` — never the body: an audit trail must say who was
   * written to about what, not become a copy of the agent's correspondence.
   */
  async onMailSend(
    request: Extract<HostRequest, { kind: 'mail_send' }>,
  ): Promise<{ ok: true; messageId: string }> {
    const mail = this.deps.config.mail;
    const port = this.deps.mailPort;
    const quota = this.deps.mailQuota;
    if (mail === undefined || port === null || quota === null) {
      await this.deps.journal('mail.send.blocked', {
        to: normalizeAddress(request.to),
        reason: 'aucune boîte mail configurée pour cet agent',
      });
      throw new Error("cet agent n'a pas de boîte mail connectée (section mail: absente)");
    }

    const to = normalizeAddress(request.to);
    if (to === '') {
      await this.deps.journal('mail.send.blocked', {
        to: null,
        reason: 'adresse destinataire invalide',
      });
      throw new Error(`adresse destinataire invalide : ${request.to}`);
    }

    const used = await quota.used();
    if (used >= quota.dailyLimit) {
      await this.deps.journal('mail.send.blocked', {
        to,
        subject: request.subject,
        reason: 'limite quotidienne atteinte',
        limit: quota.dailyLimit,
        used,
      });
      throw new Error(
        `limite d'envoi atteinte (${String(quota.dailyLimit)} mails/jour) : ` +
          'demande à un humain avant de continuer',
      );
    }

    if (mailSendNeedsApproval(mail, to)) {
      const gate = this.deps.gate();
      if (gate === undefined) {
        await this.deps.journal('mail.send.blocked', {
          to,
          subject: request.subject,
          reason: 'hôte non démarré : approbation impossible',
        });
        throw new Error('hôte non démarré : approbation impossible');
      }
      // Threat model H5: the human now sees the BODY, not just the envelope.
      // The audit line keeps the envelope plus a sha256 — enough to prove
      // afterwards which exact text was approved, never enough to read it.
      const bodyDigest = createHash('sha256').update(request.body, 'utf8').digest('hex');
      await this.deps.journal('mail.send.requested', {
        to,
        subject: request.subject,
        bodyLength: request.body.length,
        bodySha256: bodyDigest,
      });
      const outcome = await gate.request({
        agent: this.deps.agent,
        tool: 'mail_send',
        // Only the envelope goes into `input`, which the gate journals the
        // KEYS of: the body travels in `preview`, which the journal never
        // sees.
        input: { to, subject: request.subject },
        preview: approvalPreview(request.body, MAIL_BODY_PREVIEW_CHARS),
        reason: `envoi d'un mail à ${to} (send_policy: ${mail.send_policy})`,
        timeoutMs: this.deps.askTimeoutMs,
      });
      if (outcome.status !== 'approved') {
        await this.deps.journal('mail.send.denied', {
          to,
          subject: request.subject,
          bodySha256: bodyDigest,
          status: outcome.status,
        });
        throw new Error(
          outcome.status === 'expired' ? 'approbation expirée' : 'approbation refusée',
        );
      }
    }

    if (!(await quota.consume())) {
      await this.deps.journal('mail.send.blocked', {
        to,
        subject: request.subject,
        reason: 'limite quotidienne atteinte',
        limit: quota.dailyLimit,
      });
      throw new Error(`limite d'envoi atteinte (${String(quota.dailyLimit)} mails/jour)`);
    }

    const inReplyTo =
      request.inReplyTo ??
      (this.deps.currentContext()?.channelId === MAIL_CHANNEL
        ? this.deps.currentContext()?.threadId
        : undefined);
    const messageId = await port.send({
      to,
      subject: request.subject,
      body: request.body,
      ...(inReplyTo === undefined ? {} : { inReplyTo }),
    });

    this.deps.markReplied();
    await this.deps.journal('mail.sent', { to, subject: request.subject, messageId });
    await this.deps.journal('mail.message.out', {
      to,
      subject: request.subject,
      messageId,
      inReplyTo: inReplyTo ?? null,
      length: request.body.length,
    });
    return { ok: true, messageId };
  }
}
