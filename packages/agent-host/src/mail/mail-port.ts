/**
 * Mail channel adapter (phase 9), built exactly like the Slack one.
 *
 * `MailChannelPort` implements the frozen {@link ChannelPort} contract
 * (`packages/core/src/interfaces.ts`) on top of a real IMAP connection
 * (`imapflow`) for reception and a real SMTP connection (`nodemailer`) for
 * sending. The wire-level translation from a fetched message to a normalized
 * {@link InboundMessage} is factored out into `mail-parse.ts`, a pure module
 * with no dependency on a socket or on class state, so it can be exercised
 * against real message sources.
 *
 * ## Why these two dependencies
 *
 * IMAP is not a protocol to re-implement casually: literals, modified UTF-7
 * mailbox names, MIME structures, transfer encodings and charsets are all
 * places where a home-grown client silently corrupts a human's message.
 * `imapflow` (MIT) and `nodemailer` (MIT-0) are pinned in `stack.lock.json`,
 * ship no install script, and are the two libraries the whole Node ecosystem
 * already audits. They also give IDLE for free: `imapflow` idles on an open
 * mailbox and emits `exists`, so this port reacts within seconds where the
 * provider supports it and falls back to the `poll_interval` timer where it
 * does not.
 *
 * ## What this port refuses to do
 *
 * - It never opens an attachment. {@link buildMailText} lists names, types and
 *   sizes, and that is all a turn ever sees.
 * - It never acts on a sender outside `allow_senders`: such a mail is
 *   journaled through {@link MailChannelPortOptions.onEvent} and filed into
 *   the "ignored" folder, unread and unprocessed.
 * - It never deletes anything. A processed mail is MOVED to
 *   `folder_processed`, which is also what makes restart-dedupe cheap: a mail
 *   still in INBOX has not been fully handled, and the inbox's `Message-ID`
 *   primary key catches the rest.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ImapFlow, type MessageStructureObject } from 'imapflow';
import { createTransport, type Transporter } from 'nodemailer';

import type { ChannelPort, InboundMessage, OutboundMessage } from '@aziz/core';
import {
  mailAuthRefusal,
  matchesAddressList,
  normalizeAddress,
  parseAuthenticationResults,
} from '@aziz/core';

import {
  buildMailText,
  MAIL_CHANNEL,
  mailDedupeKey,
  htmlToText,
  toInboundMessage,
  type FetchedMail,
  type MailAttachmentInfo,
} from './mail-parse.js';
import { MailThreadStore } from './mail-threads.js';

/** Something the port learned that only the HOST can journal. */
export type MailPortEvent =
  | { type: 'mail.ignored_sender'; from: string; subject: string; messageId: string }
  | { type: 'mail.received'; from: string; subject: string; messageId: string }
  | { type: 'mail.poll_failed'; error: string }
  | { type: 'mail.cursor.reset'; uidValidity: number; lastUid: number; reason: string }
  | { type: 'mail.notice_dropped'; threadId: string; reason: string }
  /**
   * The provider's own verdict says this mail is not who it claims to be
   * (threat model H4), or it carried no verdict at all. Journaled with the
   * three method results so an operator can tell "a forged sender" from "my
   * server does not stamp the header" — two very different problems with the
   * same visible symptom.
   */
  | {
      type: 'mail.unauthenticated_sender';
      from: string;
      subject: string;
      messageId: string;
      reason: 'missing_header' | 'unauthenticated';
      dkim: string | null;
      spf: string | null;
      dmarc: string | null;
    };

export interface MailChannelPortOptions {
  /** The mailbox's own address; the `From:` of everything it sends. */
  address: string;
  /** Display name used in the `From:` header and as the outgoing signature. */
  displayName: string;
  /** IMAP/SMTP login (usually the address itself). */
  user: string;
  /** Provider-issued application password, used for BOTH IMAP and SMTP. */
  password: string;
  imap: { host: string; port: number; tls: boolean };
  smtp: { host: string; port: number; starttls: boolean };
  /** Addresses (`a@b.c`) and/or domains (`@b.c`) allowed to give orders. */
  allowSenders: readonly string[];
  /**
   * Enforce the provider's `Authentication-Results` verdict before delivering
   * (threat model H4). `false` skips the check entirely — the pre-H4
   * behaviour, correct only for a server that stamps no such header.
   * Resolved from `agent.yaml` by `resolveRequireAuthResults`.
   */
  requireAuthResults?: boolean | undefined;
  /** Where a handled mail is filed, e.g. `AZIZ/traité`. */
  folderProcessed: string;
  /** Where a mail from an unauthorized sender is filed, e.g. `AZIZ/ignoré`. */
  folderIgnored: string;
  /** Fallback polling period, in ms, when the server offers no usable IDLE. */
  pollIntervalMs: number;
  /** Persisted `Message-ID` -> thread map (agent state dir). */
  threadStorePath: string;
  /**
   * Persisted reception cursor (`{ uidValidity, lastUid }`), next to the
   * thread store by default. See {@link MAX_MAILS_PER_POLL} for why a
   * mailbox is never read from its first message.
   */
  cursorPath?: string | undefined;
  onEvent?: ((event: MailPortEvent) => void) | undefined;
}

/** What `mail_send` needs to put a message on the wire. */
export interface MailSendRequest {
  to: string;
  subject: string;
  body: string;
  /** `Message-ID` this mail answers, threading it for the recipient's client. */
  inReplyTo?: string | undefined;
}

/**
 * A configured folder (`AZIZ/traité`) rendered with the SERVER's own hierarchy
 * delimiter.
 *
 * Load-bearing, and found the hard way against a real server: `agent.yaml`
 * writes folders with `/` because that is what Gmail uses, but GreenMail — and
 * plenty of Dovecot deployments — separate levels with `.`. Handing such a
 * server the literal string `AZIZ/traité` names a mailbox that does not exist,
 * and `UID MOVE` then fails silently (it answers `false`, it does not throw):
 * every mail stayed in INBOX and was re-delivered on every poll, for ever.
 * The delimiter is therefore read from the server's own `LIST` reply.
 */
function mailboxPath(folder: string, delimiter: string): string {
  return folder
    .split('/')
    .filter((segment) => segment.length > 0)
    .join(delimiter);
}

/**
 * Split the raw header block imapflow returns for `headers: [...]` into one
 * string per `Authentication-Results` header (threat model H4).
 *
 * The block is raw RFC 5322: several headers of the same name may be present
 * (one per authenticating hop) and each may be FOLDED across lines beginning
 * with whitespace. Splitting on "a line that starts a new header" is what
 * keeps a folded continuation attached to its own header instead of becoming
 * a header of its own.
 */
export function splitAuthenticationResults(raw: Buffer | undefined): string[] {
  if (raw === undefined || raw.length === 0) return [];
  const out: string[] = [];
  let current: string | null = null;
  for (const line of raw.toString('utf8').split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (current !== null) current += `\n${line}`;
      continue;
    }
    if (current !== null) {
      out.push(current);
      current = null;
    }
    const match = /^authentication-results\s*:(.*)$/i.exec(line);
    if (match !== null) current = match[1] ?? '';
  }
  if (current !== null) out.push(current);
  return out;
}

/** `true` for a body node that announces itself as a file rather than as the message's prose. */
function isAttachmentNode(node: MessageStructureObject): boolean {
  if (node.disposition?.toLowerCase() === 'attachment') return true;
  return (
    node.dispositionParameters?.['filename'] !== undefined ||
    node.parameters?.['name'] !== undefined
  );
}

/**
 * Every attachment ANNOUNCED by a body structure, depth-first. Nothing is
 * fetched: the name, type and size all come from the structure the server
 * already sent.
 */
export function collectAttachments(node: MessageStructureObject | undefined): MailAttachmentInfo[] {
  if (node === undefined) return [];
  const found: MailAttachmentInfo[] = [];
  const walk = (current: MessageStructureObject): void => {
    if (current.childNodes !== undefined) {
      for (const child of current.childNodes) walk(child);
      return;
    }
    if (!isAttachmentNode(current)) return;
    found.push({
      filename:
        current.dispositionParameters?.['filename'] ?? current.parameters?.['name'] ?? '(sans nom)',
      size: current.size ?? 0,
      contentType: current.type,
    });
  };
  walk(node);
  return found;
}

/**
 * The body part to read as "the message": the first `text/plain` that is not
 * an attachment, and failing that the first `text/html` (which
 * {@link htmlToText} then flattens).
 *
 * Returns `'1'` for a message with no MIME structure at all — in IMAP, part 1
 * of a non-multipart message IS its body.
 */
export function pickTextPart(
  node: MessageStructureObject | undefined,
): { part: string; html: boolean } | undefined {
  if (node === undefined) return { part: '1', html: false };
  let htmlFallback: string | undefined;
  const walk = (current: MessageStructureObject): string | undefined => {
    if (current.childNodes !== undefined) {
      for (const child of current.childNodes) {
        const found = walk(child);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (isAttachmentNode(current)) return undefined;
    const type = current.type.toLowerCase();
    if (type === 'text/plain') return current.part ?? '1';
    if (type === 'text/html' && htmlFallback === undefined) htmlFallback = current.part ?? '1';
    return undefined;
  };
  const plain = walk(node);
  if (plain !== undefined) return { part: plain, html: false };
  if (htmlFallback !== undefined) return { part: htmlFallback, html: true };
  return undefined;
}

/** Decode a body part's bytes with the charset the server announced. */
export function decodeBody(buffer: Buffer, charset: string | undefined): string {
  const normalized = (charset ?? 'utf-8').toLowerCase();
  const text = /^(iso-8859-1|latin1|windows-1252)$/.test(normalized)
    ? buffer.toString('latin1')
    : buffer.toString('utf8');
  // Mail is CRLF on the wire; a prompt is not. Normalizing here keeps every
  // downstream consumer (the fence, the journal, the model) from seeing a
  // stray `\r` in the middle of every line.
  return text.replace(/\r\n/g, '\n');
}

/** {@link ChannelPort} implementation backed by real IMAP + SMTP connections. */
/**
 * Upper bound on mails handled in one reception cycle. Each one costs a body
 * download and, for an allowed sender, a whole agent turn: a cycle is a
 * bounded unit of work, never "whatever accumulated".
 */
export const MAX_MAILS_PER_POLL = 50;

/**
 * Where reception starts: `lastUid` is the highest INBOX UID already looked
 * at, valid only under `uidValidity` (a server that renumbers its mailbox
 * changes it, and every UID before that is meaningless).
 *
 * A mailbox connected today must NOT be replayed from its first message
 * (incident 2026-09-09: a personal Gmail INBOX made the host fetch its whole
 * history at boot -- `1:*` with bodies -- and `host.started` never came;
 * worse, every one of those mails would have been filed into the "ignored"
 * folder). The first connection therefore pins the cursor at the tail, and
 * only what arrives afterwards is ever read -- exactly what the workflow
 * event bus does with journal cursors.
 */
export interface MailCursor {
  uidValidity: number;
  lastUid: number;
}

/** An ISO timestamp from whatever the IMAP envelope carried as `date`. */
function toIsoDate(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return new Date().toISOString();
}

async function readMailCursor(path: string): Promise<MailCursor | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as MailCursor).uidValidity === 'number' &&
      typeof (parsed as MailCursor).lastUid === 'number'
    ) {
      return parsed as MailCursor;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeMailCursor(path: string, cursor: MailCursor): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(cursor)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export class MailChannelPort implements ChannelPort {
  private readonly options: MailChannelPortOptions;
  private readonly threads: MailThreadStore;
  /**
   * Where the port's own findings go. Set at construction, and replaceable
   * through {@link setEventSink} because the port is built by `host-config`
   * (which has no journal) and journaled by the runtime (which is built
   * after it) — exactly the split the Slack port makes with `onDuplicate`.
   */
  private onEvent: ((event: MailPortEvent) => void) | undefined;

  private client: ImapFlow | null = null;
  private transporter: Transporter | null = null;
  private handler: ((message: InboundMessage) => Promise<void>) | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private closed = false;
  /**
   * The two AZIZ folders as the CURRENT server spells them (see
   * {@link mailboxPath}), learned at connection time.
   */
  private folderPaths: { processed: string; ignored: string } | null = null;
  private readonly cursorPath: string;
  private cursor: MailCursor | null = null;
  /** Subject of each known thread, so a reply can carry `Re: <subject>`. */
  private readonly threadSubjects = new Map<string, { subject: string; from: string }>();

  constructor(options: MailChannelPortOptions) {
    this.options = options;
    this.onEvent = options.onEvent;
    this.threads = new MailThreadStore(options.threadStorePath);
    this.cursorPath =
      options.cursorPath ?? join(dirname(options.threadStorePath), 'mail-cursor.json');
  }

  /** Redirect the port's events to the host's journal (see {@link onEvent}). */
  setEventSink(sink: (event: MailPortEvent) => void): void {
    this.onEvent = sink;
  }

  /** The mailbox address this port speaks as. */
  get address(): string {
    return this.options.address;
  }

  async connect(handler: (message: InboundMessage) => Promise<void>): Promise<void> {
    this.handler = handler;
    this.closed = false;
    await this.ensureClient();
    // Fallback clock. IDLE (see `exists` in `ensureClient`) is what makes the
    // channel feel live where the provider supports it; this timer is what
    // makes it CORRECT everywhere else, and what recovers a connection the
    // provider dropped while a long turn was running.
    this.timer = setInterval(() => {
      void this.poll();
    }, this.options.pollIntervalMs);
    this.timer.unref();
    await this.poll();
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.handler = null;
    const client = this.client;
    this.client = null;
    if (client !== null) {
      await client.logout().catch(() => {
        client.close();
      });
    }
    this.transporter?.close();
    this.transporter = null;
  }

  /**
   * A message the HOST wrote into a mail thread (a saturation notice, a budget
   * warning): delivered as a reply to whoever wrote that thread.
   *
   * A thread this port has no memory of has no recipient — there is no
   * "channel" to post into — so the notice is dropped and journaled rather
   * than mailed to a guess.
   */
  async post(message: OutboundMessage): Promise<string> {
    const threadId = message.threadId ?? '';
    const known = this.threadSubjects.get(threadId);
    if (known === undefined) {
      this.onEvent?.({
        type: 'mail.notice_dropped',
        threadId,
        reason: 'fil mail inconnu de cet hôte (redémarrage ?) : aucun destinataire',
      });
      return '';
    }
    return this.send({
      to: known.from,
      subject: known.subject.toLowerCase().startsWith('re:')
        ? known.subject
        : `Re: ${known.subject}`,
      body: message.text,
      inReplyTo: threadId,
    });
  }

  /** Mail has no reactions. Deliberately a no-op rather than an error. */
  async react(): Promise<void> {
    return Promise.resolve();
  }

  /** Mail has no presence. Deliberately a no-op rather than an error. */
  async setStatus(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Send one mail and return its `Message-ID`.
   *
   * POLICY IS NOT ENFORCED HERE: `send_policy`, `auto_send_domains` and the
   * daily cap are the HOST's decision (`AgentRuntime.onMailSend`), exactly as
   * the channel allowlist is for `slack_reply`. This method is the transport.
   */
  async send(request: MailSendRequest): Promise<string> {
    const transporter = this.ensureTransporter();
    const signature = `\n\n-- \n${this.options.displayName}`;
    const info = (await transporter.sendMail({
      from: { name: this.options.displayName, address: this.options.address },
      to: request.to,
      subject: request.subject,
      text: `${request.body.trimEnd()}${signature}\n`,
      ...(request.inReplyTo !== undefined && request.inReplyTo !== ''
        ? { inReplyTo: request.inReplyTo, references: request.inReplyTo }
        : {}),
    })) as { messageId?: string };
    const messageId = info.messageId ?? '';
    // Our own id joins the thread map, or the human's reply (whose
    // `In-Reply-To` names THIS id, not the original one) would open a brand
    // new thread and a brand new session with no memory of the exchange.
    if (messageId !== '' && request.inReplyTo !== undefined && request.inReplyTo !== '') {
      const threadId = (await this.threads.threadOf(request.inReplyTo)) ?? request.inReplyTo;
      await this.threads.bind(messageId, threadId);
      const known = this.threadSubjects.get(request.inReplyTo);
      if (known !== undefined) this.threadSubjects.set(messageId, known);
    }
    return messageId;
  }

  /**
   * One full reception cycle, exposed for the gated GreenMail suite: fetch
   * what arrived in INBOX since the cursor (at most {@link MAX_MAILS_PER_POLL}),
   * hand each to the host, then file it. The very first cycle on a mailbox
   * only pins the cursor at the tail and delivers nothing.
   *
   * @returns How many mails were handed to the host (an ignored sender counts
   *   as zero: it was filed, never delivered).
   */
  async poll(): Promise<number> {
    if (this.polling || this.closed) return 0;
    this.polling = true;
    try {
      return await this.pollOnce();
    } catch (error) {
      this.onEvent?.({
        type: 'mail.poll_failed',
        error: error instanceof Error ? error.message : String(error),
      });
      // A failed cycle must not poison the connection for the next one: drop
      // it and let `ensureClient` dial again on the following tick.
      this.client?.close();
      this.client = null;
      return 0;
    } finally {
      this.polling = false;
    }
  }

  private async pollOnce(): Promise<number> {
    const handler = this.handler;
    if (handler === null) return 0;
    const client = await this.ensureClient();

    // Phase 1 — read. The mailbox lock is held for the fetch only: handing a
    // message to the host runs a whole turn, which must never sit on top of
    // an open IMAP mailbox (it would block IDLE and, past the socket
    // timeout, kill the connection anyway).
    const lock = await client.getMailboxLock('INBOX');
    const fetched: FetchedMail[] = [];
    let highestSeen = 0;
    try {
      const mailbox = client.mailbox;
      const uidValidity = typeof mailbox === 'object' ? Number(mailbox.uidValidity) : 0;
      const uidNext = typeof mailbox === 'object' ? Number(mailbox.uidNext) : 1;
      let cursor = this.cursor ?? (await readMailCursor(this.cursorPath));
      if (cursor === null || cursor.uidValidity !== uidValidity) {
        // First connection, or the server renumbered: start at the tail.
        cursor = { uidValidity, lastUid: Math.max(0, uidNext - 1) };
        await writeMailCursor(this.cursorPath, cursor);
        this.onEvent?.({
          type: 'mail.cursor.reset',
          uidValidity,
          lastUid: cursor.lastUid,
          reason: this.cursor === null ? 'first_connection' : 'uidvalidity_changed',
        });
        this.cursor = cursor;
        return 0;
      }
      this.cursor = cursor;
      // `n:*` on a mailbox whose highest UID is below `n` still returns that
      // highest message (RFC 3501 quirk), hence the explicit filter below.
      const messages = await client.fetchAll(
        `${String(cursor.lastUid + 1)}:*`,
        // `Authentication-Results` is fetched with the envelope, in the SAME
        // round-trip: it is the provider's verdict on this message (threat
        // model H4), and reading it later would mean a second fetch on a
        // mailbox lock we deliberately hold for as short a time as possible.
        {
          uid: true,
          envelope: true,
          bodyStructure: true,
          headers: ['authentication-results'],
        },
        { uid: true },
      );
      const fresh = messages
        .filter((message) => message.uid > cursor.lastUid)
        .sort((a, b) => a.uid - b.uid)
        .slice(0, MAX_MAILS_PER_POLL);
      for (const message of fresh) {
        fetched.push(await this.readMessage(client, message));
        highestSeen = Math.max(highestSeen, message.uid);
      }
    } finally {
      lock.release();
    }

    // Phase 2 — deliver, then file. In this order on purpose: the host's
    // `handleInbound` durably enqueues the message (dedupe key = Message-ID)
    // before doing anything with it, so a crash between the two leaves the
    // mail in INBOX and the next poll simply re-delivers it — where the
    // inbox's `INSERT OR IGNORE` recognizes it and no second turn runs.
    let delivered = 0;
    for (const mail of fetched) {
      if (this.closed) break;
      const key = mailDedupeKey(mail, this.options.address);

      // AUTHENTICITY BEFORE IDENTITY (threat model H4). `From:` is a
      // declarative header any SMTP sender can write, so checking it against
      // `allow_senders` first would mean deciding who someone is before
      // deciding whether they are anyone at all. The provider's verdict
      // arrives over an authenticated IMAP connection and is not the
      // sender's to write.
      if (this.options.requireAuthResults !== false) {
        const verdict = parseAuthenticationResults(mail.authenticationResults);
        const refusal = mailAuthRefusal(verdict);
        if (refusal !== null) {
          this.onEvent?.({
            type: 'mail.unauthenticated_sender',
            from: normalizeAddress(mail.from),
            subject: mail.subject,
            messageId: key,
            reason: refusal,
            dkim: verdict.dkim,
            spf: verdict.spf,
            dmarc: verdict.dmarc,
          });
          await this.fileMessage(mail.uid, 'ignored');
          await this.advanceCursor(mail.uid);
          continue;
        }
      }

      const allowed = matchesAddressList(mail.from, this.options.allowSenders);
      if (!allowed) {
        this.onEvent?.({
          type: 'mail.ignored_sender',
          from: normalizeAddress(mail.from),
          subject: mail.subject,
          messageId: key,
        });
        await this.fileMessage(mail.uid, 'ignored');
        await this.advanceCursor(mail.uid);
        continue;
      }

      const threadId = (await this.threads.threadOf(mail.inReplyTo)) ?? key;
      await this.threads.bind(key, threadId);
      this.threadSubjects.set(threadId, { subject: mail.subject, from: mail.from });
      this.threadSubjects.set(key, { subject: mail.subject, from: mail.from });
      this.onEvent?.({
        type: 'mail.received',
        from: normalizeAddress(mail.from),
        subject: mail.subject,
        messageId: key,
      });
      await handler(toInboundMessage(mail, this.options.address, threadId));
      delivered += 1;
      await this.fileMessage(mail.uid, 'processed');
      await this.advanceCursor(mail.uid);
    }
    if (highestSeen > 0) await this.advanceCursor(highestSeen);
    return delivered;
  }

  /** Persist that every INBOX UID up to `uid` has been looked at. Monotonic. */
  private async advanceCursor(uid: number): Promise<void> {
    const cursor = this.cursor;
    if (cursor === null || uid <= cursor.lastUid) return;
    const next = { uidValidity: cursor.uidValidity, lastUid: uid };
    this.cursor = next;
    await writeMailCursor(this.cursorPath, next);
  }

  /** Read one fetched message's envelope, structure and text body. */
  private async readMessage(
    client: ImapFlow,
    message: {
      uid: number;
      envelope?:
        | {
            subject?: string | undefined;
            messageId?: string | undefined;
            inReplyTo?: string | undefined;
            date?: Date | string | undefined;
            from?: { name?: string | undefined; address?: string | undefined }[] | undefined;
          }
        | undefined;
      bodyStructure?: MessageStructureObject | undefined;
      headers?: Buffer | undefined;
    },
  ): Promise<FetchedMail> {
    const envelope = message.envelope;
    const sender = envelope?.from?.[0];
    const picked = pickTextPart(message.bodyStructure);
    let text = '';
    if (picked !== undefined) {
      try {
        const download = await client.download(String(message.uid), picked.part, { uid: true });
        const chunks: Buffer[] = [];
        for await (const chunk of download.content) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
        }
        const decoded = decodeBody(Buffer.concat(chunks), download.meta.charset);
        text = picked.html ? htmlToText(decoded) : decoded;
      } catch {
        // A body we cannot read is an empty body, never a failed poll: the
        // subject and the sender are already enough for the agent to answer
        // "je n'ai pas pu lire ce message".
        text = '';
      }
    }
    return {
      uid: message.uid,
      messageId: envelope?.messageId,
      inReplyTo: envelope?.inReplyTo,
      from: sender?.address ?? '',
      subject: envelope?.subject ?? '(sans objet)',
      text,
      attachments: collectAttachments(message.bodyStructure),
      // imapflow hands back a `Date` for a parseable header and a plain string
      // (or nothing) otherwise -- a real mailbox holds both (incident
      // 2026-09-09: one malformed `Date:` header failed every poll).
      date: toIsoDate(envelope?.date),
      authenticationResults: splitAuthenticationResults(message.headers),
    };
  }

  /**
   * Move one message out of INBOX. Never deletes.
   *
   * A move that the server refuses (`false`, not a throw) is reported rather
   * than swallowed: a mail left in INBOX WILL be handed to the host again on
   * the next poll, and the only thing then standing between the agent and a
   * duplicate turn is the inbox's `Message-ID` primary key. That is a
   * correctness backstop, not a plan.
   */
  private async fileMessage(uid: number, target: 'processed' | 'ignored'): Promise<void> {
    const client = await this.ensureClient();
    const folder = (await this.ensureFolders(client))[target];
    const lock = await client.getMailboxLock('INBOX');
    try {
      const moved = await client.messageMove(String(uid), folder, { uid: true });
      if (moved === false) {
        this.onEvent?.({
          type: 'mail.poll_failed',
          error: `le serveur a refusé de déplacer le message ${String(uid)} vers ${folder}`,
        });
      }
    } finally {
      lock.release();
    }
  }

  /**
   * Create (idempotently) the two AZIZ folders and remember the paths the
   * server actually uses. `LIST ""  ""` is what reports the hierarchy
   * delimiter; INBOX's own entry carries it on every server.
   */
  private async ensureFolders(client: ImapFlow): Promise<{ processed: string; ignored: string }> {
    const known = this.folderPaths;
    if (known !== null) return known;
    const boxes = await client.list();
    const delimiter =
      boxes.find((box) => box.path.toUpperCase() === 'INBOX')?.delimiter ??
      boxes[0]?.delimiter ??
      '/';
    const resolved = {
      processed: mailboxPath(this.options.folderProcessed, delimiter),
      ignored: mailboxPath(this.options.folderIgnored, delimiter),
    };
    for (const path of [resolved.processed, resolved.ignored]) {
      // Already there is the normal case; `imapflow` throws ALREADYEXISTS.
      await client.mailboxCreate(path).catch(() => undefined);
    }
    this.folderPaths = resolved;
    return resolved;
  }

  /**
   * A connected, authenticated IMAP client with both AZIZ folders present.
   *
   * Reconnects transparently: a provider that dropped the socket while a long
   * turn ran must not cost the agent its mailbox until the next restart.
   */
  private async ensureClient(): Promise<ImapFlow> {
    const existing = this.client;
    if (existing !== null && existing.usable) return existing;

    const client = new ImapFlow({
      host: this.options.imap.host,
      port: this.options.imap.port,
      secure: this.options.imap.tls,
      // A plaintext test server (GreenMail) offers no STARTTLS; a real
      // provider is always dialled with implicit TLS on 993. Being explicit
      // keeps `imapflow` from trying to upgrade a connection that cannot be.
      ...(this.options.imap.tls ? {} : { doSTARTTLS: false }),
      auth: { user: this.options.user, pass: this.options.password },
      logger: false,
    });
    // An IMAP client is an EventEmitter: an unhandled 'error' would take the
    // whole host down on a dropped socket. The next poll rebuilds it.
    client.on('error', () => {
      this.client = null;
    });
    client.on('exists', () => {
      void this.poll();
    });
    await client.connect();
    // A reconnection may land on a different server (a provider behind a load
    // balancer), so the resolved paths are recomputed rather than trusted.
    this.folderPaths = null;
    await this.ensureFolders(client);
    this.client = client;
    return client;
  }

  private ensureTransporter(): Transporter {
    if (this.transporter !== null) return this.transporter;
    this.transporter = createTransport({
      host: this.options.smtp.host,
      port: this.options.smtp.port,
      // 465 is implicit TLS; 587 (and a plaintext test server) is not.
      secure: this.options.smtp.port === 465,
      ...(this.options.smtp.starttls ? { requireTLS: true } : { ignoreTLS: true }),
      auth: { user: this.options.user, pass: this.options.password },
    });
    return this.transporter;
  }
}

export { MAIL_CHANNEL, buildMailText };
