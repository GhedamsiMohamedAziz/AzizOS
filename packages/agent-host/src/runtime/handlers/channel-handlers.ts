/**
 * The Slack-shaped outbound acts, behind the channel allowlist.
 *
 * One domain of the host socket protocol (ADR-0019 §3, plan M3 step 8):
 * the methods are the runtime's former handlers, unchanged; the runtime's
 * state arrives through {@link HostRequestHandlersDeps}.
 */

import type { HostRequest } from '../../protocol.js';
import { type HostRequestHandlersDeps } from './shared.js';

/**
 * Outbound allowlist (rev. 2, §9): an agent may only speak in a channel its
 * `agent.yaml` lists, or in the channel of the thread it is currently
 * answering. Anything else is refused and journaled.
 */
export function isReplyChannelAllowed(
  channelId: string,
  allowedChannels: readonly string[],
  currentChannelId: string | null,
): boolean {
  return allowedChannels.includes(channelId) || channelId === currentChannelId;
}

export class ChannelHandlers {
  private readonly deps: HostRequestHandlersDeps;

  constructor(deps: HostRequestHandlersDeps) {
    this.deps = deps;
  }

  /**
   * Outbound reply. Two gates before anything leaves the process: the
   * channel allowlist (rev. 2, §9) and the voice lint.
   */
  async onSlackReply(
    request: Extract<HostRequest, { kind: 'slack_reply' }>,
  ): Promise<{ ok: true }> {
    const context = this.deps.currentContext();
    const allowed = isReplyChannelAllowed(
      request.channelId,
      this.deps.config.slack.channels,
      context?.channelId ?? null,
    );
    if (!allowed) {
      await this.deps.journal('slack.reply.blocked', {
        channelId: request.channelId,
        threadId: request.threadId ?? null,
        textLength: request.text.length,
        reason: "canal hors de l'allowlist agent.yaml et hors du fil courant",
      });
      throw new Error(`canal ${request.channelId} interdit pour cet agent`);
    }

    await this.deps.emitReply(
      request.channelId,
      request.threadId ?? context?.threadId ?? '',
      request.text,
      false,
    );
    return { ok: true };
  }

  /**
   * A reaction is an outbound action in a channel, exactly like a reply, and
   * it carries the same risk of being used as a signal in a channel the agent
   * has no business touching. It therefore goes through the same allowlist as
   * {@link onSlackReply}. (`slack_status` names no channel, so it has nothing
   * to check.)
   */
  async onSlackReact(
    request: Extract<HostRequest, { kind: 'slack_react' }>,
  ): Promise<{ ok: true }> {
    const allowed = isReplyChannelAllowed(
      request.channelId,
      this.deps.config.slack.channels,
      this.deps.currentContext()?.channelId ?? null,
    );
    if (!allowed) {
      await this.deps.journal('slack.react.blocked', {
        channelId: request.channelId,
        messageId: request.messageId,
        emoji: request.emoji,
        reason: "canal hors de l'allowlist agent.yaml et hors du fil courant",
      });
      throw new Error(`canal ${request.channelId} interdit pour cet agent`);
    }

    await this.deps.channel?.react(request.channelId, request.messageId, request.emoji);
    await this.deps.journal('slack.react', {
      channelId: request.channelId,
      messageId: request.messageId,
      emoji: request.emoji,
    });
    return { ok: true };
  }

  async onSlackStatus(
    request: Extract<HostRequest, { kind: 'slack_status' }>,
  ): Promise<{ ok: true }> {
    if (this.deps.channel !== null) {
      await this.deps.channel.setStatus(request.text, request.emoji);
    }
    await this.deps.journal('slack.status', {
      textLength: request.text.length,
      emoji: request.emoji ?? null,
    });
    return { ok: true };
  }
}
