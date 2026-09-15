/**
 * How an approval request reaches a human, and how the answer comes back
 * (ADR-0019 §3, extracted from `AgentRuntime` without changing a line of
 * behaviour): a Block Kit message with two buttons -- by DM to the first
 * human approver when the adapter can open one, in the working thread
 * otherwise -- a mail for a mailbox-only agent, or a console line in chat
 * mode; and the `block_actions` click that resolves the gate, authorised on
 * `allow_users` and never for a peer agent.
 *
 * What it needs from the running turn (the channel and thread being answered,
 * the message being processed, the gate) arrives as functions: the runtime
 * stays the single owner of that state.
 */

import type { AgentConfig, ApprovalRequest, ChannelPort, InboundMessage } from '@aziz/core';

import type { HostApprovalGate } from '../approval-gate.js';
import { MAIL_CHANNEL, type MailChannelPort } from '../mail/mail-port.js';
import { APPROVAL_NOTICE_EVENT_TYPE, firstHumanApprover, isPeerUser } from '../peers.js';

/** Block Kit `action_id`s of the approval buttons. */
const APPROVE_ACTION_ID = 'aziz_approve';
const DENY_ACTION_ID = 'aziz_deny';

/** Reaction left on the working thread when an approval was sent by DM. */
const APPROVAL_PENDING_EMOJI = 'hourglass_flowing_sand';

/** What the runtime hands an {@link ApprovalNotifier}. */
export interface ApprovalNotifierDeps {
  readonly config: AgentConfig;
  readonly channel: ChannelPort | null;
  /** The mail adapter (phase 9), or `null` when this agent has no mailbox. */
  readonly mailPort: MailChannelPort | null;
  /** Chat mode's console; the request is shown there when there is no channel. */
  readonly print: (text: string) => void;
  /** Channel/thread of the turn currently running, or `null` between turns. */
  readonly currentContext: () => { channelId: string; threadId: string } | null;
  /** The self-assigned message currently running, for the ⏳ reaction. */
  readonly currentMessageId: () => string | null;
  /** The host's approval gate, `undefined` before `start()` and after `shutdown()`. */
  readonly gate: () => HostApprovalGate | undefined;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}

export class ApprovalNotifier {
  private readonly deps: ApprovalNotifierDeps;

  constructor(deps: ApprovalNotifierDeps) {
    this.deps = deps;
  }

  /** Block Kit message asking the human to approve, or a console line in chat mode. */
  async notify(request: ApprovalRequest): Promise<void> {
    // Show the human WHAT they are approving, not just which rule fired:
    // the main argument (command / file path), truncated, plus the tool
    // description when the model provided one. The input can contain
    // anything the model wrote, so it is fenced in backticks and clipped.
    const clip = (v: unknown, n: number): string => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return s.length > n ? `${s.slice(0, n)}…` : s;
    };
    const input = request.input;
    const detailParts: string[] = [];
    const mainArg = input['command'] ?? input['file_path'] ?? input['path'] ?? input['url'];
    if (mainArg !== undefined) detailParts.push(`\`\`\`${clip(mainArg, 400)}\`\`\``);
    if (typeof input['description'] === 'string') {
      detailParts.push(`_${clip(input['description'], 200)}_`);
    }
    // Threat model H5: the CONTENT of what is being approved — a mail body, a
    // shared-memory note — already bounded and secret-masked by
    // `approvalPreview`. Fenced in a code block so nothing inside it can pass
    // for the host's own wording, and never journaled (see
    // `ApprovalRequest.preview`).
    if (request.preview !== undefined && request.preview !== '') {
      detailParts.push(`Contenu soumis à approbation :\n\`\`\`\n${request.preview}\n\`\`\``);
    }
    const summary =
      `Approbation demandée : \`${request.tool}\` — ${request.reason}` +
      (detailParts.length > 0 ? `\n${detailParts.join('\n')}` : '');
    if (this.deps.channel === null) {
      // No human surface in chat mode: the request is shown, and the gate's
      // timeout will deny it (fail-closed).
      this.deps.print(`[approbation] ${summary} (refus automatique dans ${request.timeoutMs} ms)`);
      return;
    }
    const channelId =
      this.deps.currentContext()?.channelId ?? this.deps.config.slack.channels[0] ?? '';
    // A mail-only agent has no Slack channel to post Block Kit into, and the
    // gate treats a failed notification as a refusal (fail-closed). Without a
    // fallback, `mail.send_policy: ask` — the DEFAULT — would deny every
    // outbound mail an agent ever tried to send, silently and for ever.
    if (channelId === '' || channelId === MAIL_CHANNEL) {
      if (await this.notifyByMail(summary, request)) return;
    }
    if (channelId === '') {
      throw new Error('aucun canal où poster la demande d’approbation');
    }
    // The SAME Block Kit payload wherever it is posted: a DM and a channel
    // message carry identical buttons, so the click comes back through the
    // one `block_actions` path (`handleApprovalClick`), which authorizes on
    // `allow_users` and dedupes on `action_ts:trigger_id` — both independent
    // of WHERE the message lives. Nothing about a DM changes that.
    const blocks = [
      { type: 'section', text: { type: 'mrkdwn', text: summary } },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: APPROVE_ACTION_ID,
            style: 'primary',
            text: { type: 'plain_text', text: 'Approuver' },
            value: request.id,
          },
          {
            type: 'button',
            action_id: DENY_ACTION_ID,
            style: 'danger',
            text: { type: 'plain_text', text: 'Refuser' },
            value: request.id,
          },
        ],
      },
    ];

    // Approvals go to a HUMAN in private (phase 5, volet CTO §4): with several
    // agents in one channel, an approval posted in the working thread is noise
    // for every colleague and an interruption for every human who is not
    // deciding. The thread keeps a ⏳ so the conversation still shows that it
    // is waiting on someone.
    if (await this.notifyByDm(summary, blocks, channelId, request.id)) {
      return;
    }

    await this.deps.channel.post({
      channelId,
      ...(this.deps.currentContext()?.threadId !== undefined
        ? { threadId: this.deps.currentContext()?.threadId }
        : {}),
      text: summary,
      blocks,
      metadata: { event_type: APPROVAL_NOTICE_EVENT_TYPE, event_payload: { id: request.id } },
    });
  }

  /**
   * Deliver an approval request BY MAIL, for a host whose only channel is the
   * mailbox (phase 9). Returns `false` when that is impossible, in which case
   * the caller falls back to Slack — or, failing that, to the gate's
   * fail-closed refusal.
   *
   * Mail carries no buttons, so this notice does not itself resolve anything:
   * it tells the human WHERE to decide (the dashboard, or `aziz approvals`),
   * which is the same surface a Slack click ends up on. The request stays
   * pending until someone answers or it expires.
   *
   * Two deliberate details:
   *
   * - the recipient is the first FULL ADDRESS in `mail.allow_senders`. A
   *   domain-only entry (`@societe.fr`) names no one, so an agent whose
   *   allow-list holds nothing but domains cannot be asked — and therefore
   *   cannot send under `ask`. That is the correct fail-closed outcome, and
   *   the RUNBOOK says so.
   * - it does NOT consume the daily send quota: this is host machinery
   *   talking to its operator, not the agent's correspondence. Counting it
   *   would let a burst of refused approvals exhaust the day's budget.
   */
  private async notifyByMail(summary: string, request: ApprovalRequest): Promise<boolean> {
    const mail = this.deps.config.mail;
    const port = this.deps.mailPort;
    if (mail === undefined || port === null) return false;
    const recipient = mail.allow_senders.find((entry) => !entry.trim().startsWith('@'));
    if (recipient === undefined) {
      await this.deps.journal('approval.notify_no_mail_recipient', {
        id: request.id,
        tool: request.tool,
        reason: 'mail.allow_senders ne contient aucune adresse complète',
      });
      return false;
    }
    try {
      await port.send({
        to: recipient,
        subject: `[AZIZ] Approbation demandée : ${request.tool}`,
        body: [
          summary,
          '',
          `Identifiant : ${request.id}`,
          `Sans réponse, la demande est refusée automatiquement dans ${String(
            Math.round(request.timeoutMs / 60000),
          )} min.`,
          '',
          'Répondre à ce mail ne décide rien. Décidez dans le tableau de bord',
          `(page Approbations) ou en ligne de commande : aziz approvals approve ${request.id}`,
        ].join('\n'),
      });
    } catch (error) {
      await this.deps.journal('approval.notify_mail_failed', {
        id: request.id,
        tool: request.tool,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    await this.deps.journal('approval.notified_by_mail', { id: request.id, tool: request.tool });
    return true;
  }

  /**
   * Try to deliver an approval request as a DM to the first HUMAN in
   * `allow_users`. Returns `false` — with the reason journaled — whenever the
   * caller must fall back to posting in the channel, which is what happened
   * before this existed:
   *
   * - the channel adapter has no DMs (documented narrowing on `openDm`: the
   *   frozen `ChannelPort` contract is not widened for a Slack-shaped
   *   capability);
   * - `allow_users` is empty, or holds nothing but declared peers — sending an
   *   approval to a bot is worse than posting it publicly;
   * - Slack refuses `conversations.open` (scope revoked, user deactivated).
   *
   * The ⏳ reaction is best-effort and never turns a delivered approval into a
   * failed one: the request is already in front of the human at that point.
   */
  private async notifyByDm(
    summary: string,
    blocks: unknown[],
    channelId: string,
    requestId: string,
  ): Promise<boolean> {
    const channel = this.deps.channel;
    if (channel === null) return false;
    const openDm = (channel as { openDm?: unknown }).openDm;
    if (typeof openDm !== 'function') {
      await this.deps.journal('approval.dm.unavailable', {
        reason: 'channel adapter has no openDm',
      });
      return false;
    }
    const human = firstHumanApprover(
      this.deps.config.slack.allow_users,
      this.deps.config.slack.peer_agents,
    );
    if (human === undefined) {
      await this.deps.journal('approval.dm.unavailable', {
        reason: 'no human in slack.allow_users',
      });
      return false;
    }
    try {
      const dmChannel = await (openDm as (userId: string) => Promise<string>).call(channel, human);
      await channel.post({
        channelId: dmChannel,
        text: summary,
        blocks,
        metadata: { event_type: APPROVAL_NOTICE_EVENT_TYPE, event_payload: { id: requestId } },
      });
      await this.deps.journal('approval.dm.sent', { userId: human, channelId: dmChannel });
    } catch (error) {
      await this.deps.journal('approval.dm.failed', {
        userId: human,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    const messageId = this.deps.currentContext()?.threadId ?? this.deps.currentMessageId();
    if (messageId !== null && messageId !== undefined) {
      try {
        await channel.react(channelId, messageId, APPROVAL_PENDING_EMOJI);
      } catch (error) {
        await this.deps.journal('approval.dm.react_failed', {
          channelId,
          messageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return true;
  }

  async handleClick(message: InboundMessage): Promise<void> {
    const action = message.action;
    const gate = this.deps.gate();
    if (action === undefined || gate === undefined) {
      return;
    }
    if (action.actionId !== APPROVE_ACTION_ID && action.actionId !== DENY_ACTION_ID) {
      return;
    }
    // Findings review §8: a PEER must never authorize an approval click, even
    // when its id also sits in `allow_users` (the tolerated legacy overlap,
    // phase 5 volet CTO §1) — an approval is a decision for a HUMAN, and a
    // colleague agent clicking its own (or another agent's) approve/deny
    // button is exactly the kind of automated rubber-stamp the gate exists to
    // prevent. `HostApprovalGate.resolve` journals `approval.unauthorized_click`
    // whenever `authorized` is `false`.
    const authorized =
      this.deps.config.slack.allow_users.includes(message.userId) &&
      !isPeerUser(message.userId, this.deps.config.slack.peer_agents);
    // `slack:` prefix so every audit line names the channel that asserted the
    // identity, exactly like the `dashboard:`/`cli:` principals the socket
    // transport now requires (threat model C2).
    await gate.resolve(
      action.value,
      action.actionId === APPROVE_ACTION_ID,
      `slack:${message.userId}`,
      authorized,
    );
  }
}
