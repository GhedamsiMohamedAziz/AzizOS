/**
 * Mail channel primitives shared by the host, the CLI and the dashboard
 * (phase 9, canal mail).
 *
 * Nothing here talks to a network: this module holds the two vault key names,
 * the endpoint presets for the three consumer providers AZIZ supports, and the
 * pure address-matching rules that decide who may be heard (`allow_senders`)
 * and who may be written to without a human approval (`auto_send_domains`).
 * The IMAP/SMTP clients live in `@aziz/agent-host`; keeping the rules here is
 * what lets `aziz connect mail`, the host and the dashboard agree on a single
 * definition instead of three divergent ones.
 *
 * ## Why one password
 *
 * Gmail, Yahoo and Outlook.com all authenticate IMAP *and* SMTP with the same
 * per-application password a human generates in the provider's security
 * settings. So the vault holds exactly two entries — {@link MAIL_USER} and
 * {@link MAIL_APP_PASSWORD} — and never an OAuth refresh token: there is no
 * OAuth client to register, nothing expires, and revoking the agent's access
 * is one click in the provider's UI.
 */

import type { AgentMailConfig, MailProvider } from './schema.js';

/** Vault key: the IMAP/SMTP login (usually the full mailbox address). */
export const MAIL_USER = 'MAIL_USER';

/**
 * Vault key: the provider-issued APPLICATION password. Never the account's
 * real password — every supported provider refuses that one on IMAP/SMTP once
 * two-factor authentication is on, which it must be.
 */
export const MAIL_APP_PASSWORD = 'MAIL_APP_PASSWORD';

/**
 * Outbound cap, per agent, per calendar day (UTC), counted on messages the
 * host actually handed to SMTP.
 *
 * Deliberately a constant and not an `agent.yaml` knob: it is a blast-radius
 * limit on a channel that can reach anyone on the internet, and the consumer
 * providers themselves cut off around 500/day. An agent that legitimately
 * needs to send more than fifty mails in a day is doing something a human
 * should look at first.
 */
export const MAIL_DAILY_SEND_LIMIT = 50;

/** One provider's IMAP and SMTP coordinates. */
export interface MailEndpoints {
  imap: { host: string; port: number; tls: boolean };
  smtp: { host: string; port: number; starttls: boolean };
}

/**
 * Documented endpoints for the three consumer providers, as published by each
 * of them (Gmail "Check Gmail through other email platforms", Yahoo "POP and
 * IMAP settings", Microsoft "POP, IMAP, and SMTP settings for Outlook.com").
 * `custom` is absent on purpose: it has no preset, and its `imap`/`smtp` must
 * be spelled out in `agent.yaml`.
 */
export const MAIL_PROVIDER_PRESETS: Readonly<
  Record<Exclude<MailProvider, 'custom'>, MailEndpoints>
> = {
  gmail: {
    imap: { host: 'imap.gmail.com', port: 993, tls: true },
    smtp: { host: 'smtp.gmail.com', port: 587, starttls: true },
  },
  yahoo: {
    imap: { host: 'imap.mail.yahoo.com', port: 993, tls: true },
    smtp: { host: 'smtp.mail.yahoo.com', port: 587, starttls: true },
  },
  outlook: {
    imap: { host: 'outlook.office365.com', port: 993, tls: true },
    smtp: { host: 'smtp-mail.outlook.com', port: 587, starttls: true },
  },
};

/**
 * The endpoints this configuration actually runs against: whatever
 * `agent.yaml` spells out, falling back to the provider preset.
 *
 * @throws {Error} for `provider: custom` without both blocks — there is
 *   nothing to fall back to, and guessing a host is how mail silently goes to
 *   the wrong server.
 */
export function resolveMailEndpoints(mail: AgentMailConfig): MailEndpoints {
  const preset = mail.provider === 'custom' ? undefined : MAIL_PROVIDER_PRESETS[mail.provider];
  const imap = mail.imap ?? preset?.imap;
  const smtp = mail.smtp ?? preset?.smtp;
  if (imap === undefined || smtp === undefined) {
    throw new Error(
      `mail.provider "${mail.provider}" : les blocs imap: et smtp: sont obligatoires ` +
        '(aucun preset disponible pour un fournisseur custom)',
    );
  }
  return { imap, smtp };
}

/**
 * The bare address of a header value, lower-cased: `"Léo <Leo@Example.COM>"`
 * becomes `leo@example.com`. Returns `''` when nothing address-shaped is
 * found, which every caller treats as "not allowed".
 */
export function normalizeAddress(raw: string): string {
  const angled = /<([^>]*)>/.exec(raw);
  const candidate = (angled?.[1] ?? raw).trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+$/.test(candidate) ? candidate : '';
}

/** The domain part of an address, lower-cased, or `''`. */
export function addressDomain(raw: string): string {
  const address = normalizeAddress(raw);
  const at = address.lastIndexOf('@');
  return at === -1 ? '' : address.slice(at + 1);
}

/**
 * Whether `raw` matches one entry of a list holding full addresses
 * (`leo@example.com`) and/or whole domains (`@example.com`).
 *
 * Fail-closed twice over: an EMPTY list matches nobody (an agent whose
 * `allow_senders` was never filled in hears no one, rather than everyone), and
 * an unparseable address matches nothing.
 */
export function matchesAddressList(raw: string, entries: readonly string[]): boolean {
  const address = normalizeAddress(raw);
  if (address === '') return false;
  const domain = addressDomain(address);
  return entries.some((entry) => {
    const normalized = entry.trim().toLowerCase();
    if (normalized.startsWith('@')) return domain === normalized.slice(1);
    return address === normalized;
  });
}

/**
 * `send_policy` applied to one recipient: `true` when the mail may leave
 * without a human approval.
 *
 * `auto` is NOT "send anything to anyone" — it is "send without asking to the
 * domains the operator listed". A recipient outside `auto_send_domains` falls
 * back to `ask`, and so does every recipient under `send_policy: ask`.
 *
 * Entries are domains, written with or without the leading `@`
 * (`example.com` and `@example.com` are the same rule); an empty list under
 * `send_policy: auto` therefore still asks for every recipient.
 */
export function mailSendNeedsApproval(mail: AgentMailConfig, recipient: string): boolean {
  if (mail.send_policy !== 'auto') return true;
  const domain = addressDomain(recipient);
  if (domain === '') return true;
  return !mail.auto_send_domains.some((entry) => {
    const normalized = entry.trim().toLowerCase().replace(/^@/, '');
    return normalized !== '' && normalized === domain;
  });
}

// ---------------------------------------------------------------------------
// Inbound authenticity (threat model H4)
// ---------------------------------------------------------------------------

/**
 * What the receiving provider concluded about a message's authenticity.
 *
 * `null` for a method the header did not mention at all — which is NOT the
 * same as `fail`, and the difference decides the outcome: a provider that
 * stamps no header cannot be treated as having failed a check it never ran.
 */
export interface MailAuthVerdict {
  dkim: string | null;
  spf: string | null;
  dmarc: string | null;
  /** `true` when at least one `Authentication-Results` header was present. */
  present: boolean;
}

/**
 * Parse one or more `Authentication-Results` headers.
 *
 * The header is a list of `method=result` pairs with optional properties
 * (`dkim=pass header.i=@example.com`), possibly folded over several lines and
 * possibly repeated (one per hop). Parsing is deliberately permissive about
 * everything EXCEPT the result word: an unrecognised property is skipped, a
 * malformed hop contributes nothing, and only `method=result` is read.
 *
 * When several headers report the same method — a mail relayed through two
 * authenticating hops — the STRONGEST verdict wins. That is the correct
 * reading: the header a forger controls is the one their own hop wrote, and a
 * `pass` from any hop still had to be earned somewhere. The header the
 * provider stamped last is also the one closest to us, and providers strip
 * the ones an untrusted sender inserted for their own domain.
 */
export function parseAuthenticationResults(headers: readonly string[]): MailAuthVerdict {
  const verdict: MailAuthVerdict = { dkim: null, spf: null, dmarc: null, present: false };
  const rank = (value: string | null): number =>
    value === 'pass' ? 3 : value === 'neutral' || value === 'none' ? 2 : value === null ? 0 : 1;
  for (const raw of headers) {
    if (raw.trim() === '') continue;
    verdict.present = true;
    // Unfold: RFC 5322 continuation lines start with whitespace.
    const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
    for (const match of unfolded.matchAll(/\b(dkim|spf|dmarc)\s*=\s*([A-Za-z]+)/gi)) {
      const method = (match[1] ?? '').toLowerCase() as 'dkim' | 'spf' | 'dmarc';
      const result = (match[2] ?? '').toLowerCase();
      if (rank(result) > rank(verdict[method])) verdict[method] = result;
    }
  }
  return verdict;
}

/** Why an inbound mail was refused delivery, or `null` when it may be delivered. */
export type MailAuthRefusal = 'missing_header' | 'unauthenticated';

/**
 * Decide whether a mail may be delivered, given the provider's verdict.
 *
 * The rule is DMARC-first: `dmarc=pass` alone is sufficient, because DMARC is
 * precisely the check that ties an authenticated identity back to the `From:`
 * domain — which is the header `allow_senders` compares against. Failing
 * that, `dkim=pass` AND `spf=pass` together are accepted: both were verified
 * by the provider, and requiring both closes the gap where one alone can pass
 * for a domain other than the one in `From:`.
 *
 * An ABSENT header is refused (`missing_header`) rather than waved through.
 * That is what makes the check worth anything: a forger's cheapest move
 * against a "verify it if it is there" rule is to make sure it is not there.
 * It is also why `require_auth_results` exists as a setting — a self-hosted
 * server that stamps nothing would otherwise hear no one, so `custom`
 * defaults to `false` and says so loudly at `connect check`.
 */
export function mailAuthRefusal(verdict: MailAuthVerdict): MailAuthRefusal | null {
  if (!verdict.present) return 'missing_header';
  if (verdict.dmarc === 'pass') return null;
  if (verdict.dkim === 'pass' && verdict.spf === 'pass') return null;
  return 'unauthenticated';
}

/**
 * Whether this agent enforces {@link mailAuthRefusal}.
 *
 * An explicit `require_auth_results` always wins. Otherwise: `true` for the
 * three consumer providers, which all stamp `Authentication-Results` on every
 * message they accept, and `false` for `custom`, where the header may simply
 * not exist and a `true` default would turn a working mailbox silent.
 */
export function resolveRequireAuthResults(mail: AgentMailConfig): boolean {
  return mail.require_auth_results ?? mail.provider !== 'custom';
}
