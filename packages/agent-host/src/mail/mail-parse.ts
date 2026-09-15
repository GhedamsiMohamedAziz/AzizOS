/**
 * Pure translation from what an IMAP server hands back to the normalized
 * {@link InboundMessage} the host queues (phase 9, canal mail).
 *
 * Same split as the Slack adapter: {@link SlackChannelPort} keeps the live
 * connection and `slack-translate.test.ts` exercises `translateSlackEvent`
 * against real recorded payloads. Everything here is likewise free of any
 * network, connection or class state, so it can be tested against real message
 * sources — and it is the half where the interesting decisions live: which
 * body part is "the text", how HTML degrades, how an attachment is listed
 * without ever being opened.
 */

import type { InboundMessage } from '@aziz/core';
import { normalizeAddress } from '@aziz/core';

/** The channel id every mail message carries. Mail has no channels. */
export const MAIL_CHANNEL = 'mail';

/** One attachment, as ANNOUNCED by the message — never as read. */
export interface MailAttachmentInfo {
  filename: string;
  /** Size in bytes as declared in the body structure; `0` when absent. */
  size: number;
  contentType: string;
}

/** A fetched mail, already decoded by the IMAP client. */
export interface FetchedMail {
  /** IMAP UID inside the mailbox it was fetched from. */
  uid: number;
  /** RFC 5322 `Message-ID`, angle brackets included, or `undefined`. */
  messageId: string | undefined;
  /** RFC 5322 `In-Reply-To`, angle brackets included, or `undefined`. */
  inReplyTo: string | undefined;
  /** Raw `From:` value (display name included). */
  from: string;
  subject: string;
  /** Decoded body text (already converted from HTML when that is all there was). */
  text: string;
  attachments: readonly MailAttachmentInfo[];
  /** `Date:` as reported by the server, ISO-8601. */
  date: string;
  /**
   * Every `Authentication-Results` header the receiving provider stamped
   * (threat model H4). One per authenticating hop, in the order the server
   * returned them. Empty when the provider stamps none.
   */
  authenticationResults: readonly string[];
}

/**
 * A very small HTML-to-text reduction: enough that a mail written in a
 * webmail's rich editor is readable, and deliberately nothing more.
 *
 * There is no rendering, no CSS, no entity table beyond the five that would
 * otherwise show as `&amp;` in every quoted sentence: an agent reads mail to
 * understand a request, not to reproduce a layout. `<script>`/`<style>`
 * contents are dropped entirely rather than flattened into the text, since
 * their content is code the model has no business reading as prose.
 */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Longest subject kept (threat model M20). A subject line, never a document. */
export const MAX_MAIL_SUBJECT_CHARS = 512;

/**
 * Longest body kept (threat model M20). Everything past it is dropped, with
 * an explicit marker so the model knows it is reading a truncated message and
 * can say so rather than answering half a request confidently.
 *
 * The cost being bounded is TOKENS: subject, body and attachment names were
 * concatenated with no cap, stored in clear, and then injected into a prompt.
 * A single large mail from an allowed sender was an unbounded bill.
 */
export const MAX_MAIL_TEXT_CHARS = 32_000;

/** Longest attachment FILENAME shown (threat model M2). */
export const MAX_ATTACHMENT_NAME_CHARS = 120;

/**
 * One value coming from a mail, made safe to sit on a prompt LINE (threat
 * model M2).
 *
 * Neutralised, not escaped: `<` and `>` are removed so a value cannot close
 * the `external_content` fence around it, and CR/LF/TAB are flattened so it
 * cannot start a line of its own — which is how a filename becomes what
 * looks like an instruction from the host. Then bounded.
 */
function inlineMailValue(raw: string, maxChars: number): string {
  const flat = raw
    .replace(/[<>]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

/**
 * The text a turn actually reads: the subject, the body, and a LIST of the
 * attachments.
 *
 * Attachments are named and sized, never opened and never downloaded — an
 * attachment is the most obvious way to hand an agent a payload it was not
 * meant to act on, and "there is a file called X" is all the model needs to
 * ask a human for it. The whole string is fenced as `external_content` by the
 * caller before it ever reaches a prompt.
 *
 * Every part is BOUNDED and neutralised (threat models M2, M20): the subject
 * and the attachment names are attacker-written single-line values, and the
 * body is attacker-written bulk.
 */
export function buildMailText(mail: FetchedMail): string {
  const body = mail.text.trim();
  const truncated =
    body.length > MAX_MAIL_TEXT_CHARS
      ? `${body.slice(0, MAX_MAIL_TEXT_CHARS)}\n\n[…message tronqué : ${String(
          body.length,
        )} caractères au total…]`
      : body;
  const parts = [`Sujet : ${inlineMailValue(mail.subject, MAX_MAIL_SUBJECT_CHARS)}`, '', truncated];
  if (mail.attachments.length > 0) {
    parts.push(
      '',
      `Pièces jointes (non ouvertes, listées seulement) : ${mail.attachments
        .map(
          (a) =>
            `${inlineMailValue(a.filename, MAX_ATTACHMENT_NAME_CHARS)} (${inlineMailValue(
              a.contentType,
              MAX_ATTACHMENT_NAME_CHARS,
            )}, ${String(a.size)} octets)`,
        )
        .join(', ')}`,
    );
  }
  return parts.join('\n');
}

/**
 * The dedupe key for a fetched mail: its `Message-ID`, which is the one
 * identifier a sender mints once and every server preserves — so a redelivery,
 * a re-fetch after a crash mid-move, or the same mail seen through two folders
 * all collapse onto one inbox row (`INSERT OR IGNORE`).
 *
 * A message with no `Message-ID` at all (rare, and never from a consumer
 * provider) falls back to `uid@mailbox`, which is stable for as long as the
 * mailbox's UIDVALIDITY is — good enough for a message that already broke the
 * standard, and still idempotent within one mailbox generation.
 */
export function mailDedupeKey(mail: FetchedMail, mailboxAddress: string): string {
  return mail.messageId ?? `uid-${String(mail.uid)}@${mailboxAddress}`;
}

/**
 * Normalize a fetched mail into the host's inbound contract.
 *
 * @param threadId Thread this mail belongs to, resolved by the caller from its
 *   `In-Reply-To` (see `MailThreadStore`); defaults to the message's own key,
 *   which makes a fresh mail the root of its own thread.
 */
export function toInboundMessage(
  mail: FetchedMail,
  mailboxAddress: string,
  threadId?: string,
): InboundMessage {
  const key = mailDedupeKey(mail, mailboxAddress);
  return {
    channelId: MAIL_CHANNEL,
    threadId: threadId ?? key,
    messageId: key,
    userId: normalizeAddress(mail.from),
    text: buildMailText(mail),
    kind: 'mail',
  };
}
