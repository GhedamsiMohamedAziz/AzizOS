/**
 * A REAL login against the mailbox, for `aziz connect check <agent> mail` and
 * the dashboard's "Vérifier" button (phase 9).
 *
 * Both protocols are exercised, because both can fail on their own: a Gmail
 * application password that was revoked fails IMAP, an Outlook.com tenant with
 * SMTP AUTH disabled by policy fails only SMTP, and an operator told "mail:
 * OK" while half of it is dead learns nothing. No mock, no dry run, no
 * "credentials look plausible": this connects, authenticates, and logs out.
 *
 * The password is read by the caller out of the vault and passed in; it is
 * never returned, logged or journaled here — only `{ok, detail}` leaves.
 */

import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';

/** Everything needed to dial the mailbox, credentials included. */
export interface MailCheckInput {
  user: string;
  password: string;
  imap: { host: string; port: number; tls: boolean };
  smtp: { host: string; port: number; starttls: boolean };
}

/** What a live check learned. `detail` is human-facing and secret-free. */
export interface MailCheckResult {
  ok: boolean;
  detail: string;
}

/** Same bound as the GitHub/Slack pings in the CLI: a check must not hang a dashboard request. */
const CHECK_TIMEOUT_MS = 15_000;

/**
 * A message an operator can act on.
 *
 * `imapflow` reports a rejected login as `Command failed`, which says nothing;
 * the server's own answer (`responseText` / `response`, e.g. Google's
 * "Username and Password not accepted") is the part that tells a human whether
 * the application password is wrong, revoked, or refused by a policy. Both are
 * kept, in that order.
 */
function reason(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const details = error as { responseText?: unknown; response?: unknown };
  const server =
    typeof details.responseText === 'string'
      ? details.responseText
      : typeof details.response === 'string'
        ? details.response
        : undefined;
  // `nodemailer` already folds the server's answer into its message, so
  // appending it again would print the same 535 line twice.
  if (server === undefined || server === '' || error.message.includes(server)) return error.message;
  return `${error.message} — ${server}`;
}

/** Reject after {@link CHECK_TIMEOUT_MS}, so a black-holed port cannot hang the caller. */
async function withTimeout<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`${label} : délai dépassé (${String(CHECK_TIMEOUT_MS / 1000)} s)`)),
          CHECK_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Real IMAP login (connect, authenticate, logout). */
async function checkImap(input: MailCheckInput): Promise<MailCheckResult> {
  const client = new ImapFlow({
    host: input.imap.host,
    port: input.imap.port,
    secure: input.imap.tls,
    ...(input.imap.tls ? {} : { doSTARTTLS: false }),
    auth: { user: input.user, pass: input.password },
    logger: false,
  });
  // An ImapFlow instance is an EventEmitter: without this, a socket error
  // after the race has already rejected would crash the process.
  client.on('error', () => undefined);
  try {
    await withTimeout(client.connect(), 'IMAP');
    await client.logout().catch(() => client.close());
    return { ok: true, detail: `IMAP ${input.imap.host}:${String(input.imap.port)} OK` };
  } catch (error) {
    client.close();
    return { ok: false, detail: `IMAP ${input.imap.host} : ${reason(error)}` };
  }
}

/** Real SMTP handshake + AUTH (`nodemailer`'s `verify()`). */
async function checkSmtp(input: MailCheckInput): Promise<MailCheckResult> {
  const transporter = createTransport({
    host: input.smtp.host,
    port: input.smtp.port,
    secure: input.smtp.port === 465,
    ...(input.smtp.starttls ? { requireTLS: true } : { ignoreTLS: true }),
    auth: { user: input.user, pass: input.password },
  });
  try {
    await withTimeout(transporter.verify(), 'SMTP');
    return { ok: true, detail: `SMTP ${input.smtp.host}:${String(input.smtp.port)} OK` };
  } catch (error) {
    return { ok: false, detail: `SMTP ${input.smtp.host} : ${reason(error)}` };
  } finally {
    transporter.close();
  }
}

/**
 * Check both protocols and report one verdict.
 *
 * `ok` is the AND of the two: a mailbox that can be read but not written to is
 * not a working channel for an agent whose whole job is to answer.
 */
export async function checkMailAccount(input: MailCheckInput): Promise<MailCheckResult> {
  const imap = await checkImap(input);
  const smtp = await checkSmtp(input);
  return { ok: imap.ok && smtp.ok, detail: `${imap.detail} ; ${smtp.detail}` };
}
