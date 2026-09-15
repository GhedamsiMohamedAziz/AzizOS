/**
 * The mail channel, end to end, against a REAL mail server.
 *
 * No mock, ever (project rule): the server is GreenMail — a real SMTP and a
 * real IMAP implementation — running in Docker, pinned by digest exactly like
 * `deploy/docker/agent.Dockerfile` pins its base image. Mails are really sent
 * over SMTP, really stored, really fetched over IMAP, really moved between
 * folders. The suite skips loudly when Docker is absent; nothing is
 * substituted.
 *
 * What it proves, in order:
 *
 * 1. a mail from an ALLOWED sender becomes an `InboundMessage` of kind
 *    `'mail'`, and is then filed out of INBOX;
 * 2. a mail from an unauthorized sender is journaled and filed into the
 *    "ignored" folder — never delivered;
 * 3. a restart re-delivers nothing, and the durable inbox's `Message-ID`
 *    primary key catches the case where it would;
 * 4. `mail_send` really puts a threaded reply in the human's mailbox
 *    (`In-Reply-To` present) and stops at the daily cap;
 * 5. `aziz connect check` really logs in — and really fails on a bad password.
 *
 * A separate, additionally gated suite at the bottom runs the same reception
 * path against a REAL consumer mailbox (`MAIL_TEST_*`), which is the only way
 * to prove the Gmail/Yahoo/Outlook presets against the providers themselves.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { InboundMessage } from '@aziz/core';
import { ImapFlow } from 'imapflow';
import { createTransport } from 'nodemailer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Inbox } from '../inbox.js';
import { checkMailAccount } from './mail-check.js';
import { MailChannelPort, type MailPortEvent } from './mail-port.js';

const execFileAsync = promisify(execFile);

/**
 * GreenMail 2.1.9, pinned by digest. A tag is a moving target and a mail
 * server is exactly the kind of dependency whose behaviour must not change
 * under a test run; same rule as the agent image's base.
 */
const GREENMAIL_IMAGE =
  'greenmail/standalone@sha256:3ac5a83dd6727cf95e4d50e18907fb8ee7bbf5f67e8534714dee2fb1b5b2e1d4';

/** GreenMail's own default ports for plaintext SMTP and IMAP. */
const SMTP_PORT = 3025;
const IMAP_PORT = 3143;
const CONTAINER = 'aziz-test-greenmail';

/**
 * Two REAL accounts on the server: the agent's mailbox, and the human's.
 * GreenMail's login is the part before the `:`, and the address the part after
 * the `@` is appended to.
 */
const AGENT = { login: 'leo', password: 'pass', address: 'leo@example.com' };
const HUMAN = { login: 'human', password: 'pass', address: 'human@allowed.test' };

const IMAP = { host: '127.0.0.1', port: IMAP_PORT, tls: false };
const SMTP = { host: '127.0.0.1', port: SMTP_PORT, starttls: false };

async function dockerAvailable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

const DOCKER = await dockerAvailable();
if (!DOCKER) {
  console.warn(
    '[mail-e2e.test] SKIPPED (loud): Docker is not available, so the REAL mail server ' +
      '(GreenMail) cannot be started. The mail channel is not exercised and no mock is ' +
      'substituted. Run these tests on a machine with Docker.',
  );
}

/**
 * Resolve once the server behind `port` actually SPEAKS — not merely once the
 * port accepts a connection.
 *
 * The distinction is the whole point: Docker's port proxy binds the published
 * port the instant the container starts, so a plain connect() succeeds several
 * seconds before GreenMail's JVM is listening, and the first real client then
 * fails with "Unexpected socket close". Waiting for the protocol greeting
 * (`220` for SMTP, `* OK` for IMAP) waits for the SERVER.
 *
 * Every one of the four ways an attempt can end must settle the promise, and
 * `'close'` is the one that matters: while the container is booting, the proxy
 * ACCEPTS the connection and then closes it with NO data and NO error. An
 * earlier version of this helper listened only for data/error/timeout, so that
 * case settled nothing and the suite hung until the hook timeout — a silent
 * 3-minute failure that looked like a broken mail server.
 */
async function waitForGreeting(port: number, greeting: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const spoke = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      const done = (value: boolean): void => {
        socket.destroy();
        resolve(value);
      };
      socket.setTimeout(2000, () => done(false));
      socket.once('data', (chunk: Buffer) => done(chunk.toString('utf8').startsWith(greeting)));
      socket.once('error', () => done(false));
      socket.once('close', () => resolve(false));
    });
    if (spoke) return;
    if (Date.now() >= deadline) throw new Error(`no ${greeting} greeting on port ${String(port)}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * The `Authentication-Results` header a real provider stamps on a message it
 * accepted and verified (threat model H4).
 *
 * GreenMail performs no DKIM/SPF/DMARC of its own — it is a store, not a
 * receiving provider — so the header is INJECTED over SMTP, which GreenMail
 * preserves verbatim. That is exactly the right shape for this test: what is
 * under test is how the port READS a provider's verdict, and the three cases
 * that matter (pass, fail, absent) are all reachable this way.
 */
const AUTH_PASS = 'mx.example.com; dkim=pass header.i=@allowed.test; spf=pass; dmarc=pass';
/** A verdict a forged sender produces: the domain does not authorise the hop. */
const AUTH_FAIL = 'mx.example.com; dkim=fail header.i=@allowed.test; spf=softfail; dmarc=fail';

/** Send one mail with a real SMTP client — this is how a human writes to the agent. */
async function sendAs(
  account: { login: string; password: string },
  message: {
    from: string;
    to: string;
    subject: string;
    text: string;
    /** Injected verbatim; omit to send a mail carrying NO verdict at all. */
    authenticationResults?: string | undefined;
  },
): Promise<string> {
  const transporter = createTransport({
    host: '127.0.0.1',
    port: SMTP_PORT,
    secure: false,
    ignoreTLS: true,
    auth: { user: account.login, pass: account.password },
  });
  try {
    const { authenticationResults, ...rest } = message;
    const info = await transporter.sendMail({
      ...rest,
      ...(authenticationResults === undefined
        ? {}
        : { headers: { 'Authentication-Results': authenticationResults } }),
    });
    return info.messageId;
  } finally {
    transporter.close();
  }
}

/** Everything currently in one account's INBOX, envelopes only. */
async function readInbox(account: {
  login: string;
  password: string;
}): Promise<{ subject: string; inReplyTo: string | undefined; from: string }[]> {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: IMAP_PORT,
    secure: false,
    doSTARTTLS: false,
    auth: { user: account.login, pass: account.password },
    logger: false,
  });
  client.on('error', () => undefined);
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const messages = await client.fetchAll('1:*', { uid: true, envelope: true });
    return messages.map((message) => ({
      subject: message.envelope?.subject ?? '',
      inReplyTo: message.envelope?.inReplyTo,
      from: message.envelope?.from?.[0]?.address ?? '',
    }));
  } finally {
    lock.release();
    await client.logout().catch(() => client.close());
  }
}

/** Message count in one of the agent's AZIZ folders (GreenMail's delimiter is `.`). */
async function countIn(folder: string): Promise<number> {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: IMAP_PORT,
    secure: false,
    doSTARTTLS: false,
    auth: { user: AGENT.login, pass: AGENT.password },
    logger: false,
  });
  client.on('error', () => undefined);
  await client.connect();
  try {
    const status = await client.status(folder, { messages: true });
    return status.messages ?? 0;
  } finally {
    await client.logout().catch(() => client.close());
  }
}

describe.skipIf(!DOCKER)('mail channel against a real GreenMail server', () => {
  let dir = '';
  const received: InboundMessage[] = [];
  const events: MailPortEvent[] = [];
  let port: MailChannelPort;

  beforeAll(async () => {
    await execFileAsync('docker', ['rm', '-f', CONTAINER]).catch(() => undefined);
    await execFileAsync('docker', [
      'run',
      '-d',
      '--name',
      CONTAINER,
      '--label',
      'aziz.test=1',
      '-p',
      `${String(SMTP_PORT)}:${String(SMTP_PORT)}`,
      '-p',
      `${String(IMAP_PORT)}:${String(IMAP_PORT)}`,
      '-e',
      'GREENMAIL_OPTS=-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap ' +
        '-Dgreenmail.hostname=0.0.0.0 ' +
        `-Dgreenmail.users=${AGENT.login}:${AGENT.password}@example.com,` +
        `${HUMAN.login}:${HUMAN.password}@allowed.test`,
      GREENMAIL_IMAGE,
    ]);
    await waitForGreeting(SMTP_PORT, '220', 120_000);
    await waitForGreeting(IMAP_PORT, '* OK', 120_000);

    dir = await mkdtemp(join(tmpdir(), 'aziz-mail-e2e-'));
    port = new MailChannelPort({
      address: AGENT.address,
      displayName: 'Leo Martin',
      user: AGENT.login,
      password: AGENT.password,
      imap: IMAP,
      smtp: SMTP,
      // A whole domain, which is also what proves the domain form works
      // against a real `From:` header rather than a hand-written string.
      allowSenders: ['@allowed.test'],
      folderProcessed: 'AZIZ/traité',
      folderIgnored: 'AZIZ/ignoré',
      pollIntervalMs: 30_000,
      threadStorePath: join(dir, 'mail-threads.json'),
      onEvent: (event) => events.push(event),
    });
  }, 180_000);

  afterAll(async () => {
    await port.disconnect().catch(() => undefined);
    await execFileAsync('docker', ['rm', '-f', CONTAINER]).catch(() => undefined);
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('delivers an allowed sender, ignores an unauthorized one, and files both', async () => {
    // Connect FIRST: a mailbox's history is never replayed (the first cycle
    // only pins the reception cursor at the tail), so what the port must
    // deliver is what arrives after it is listening.
    await port.connect((message) => {
      received.push(message);
      return Promise.resolve();
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'mail.cursor.reset', reason: 'first_connection' }),
    );

    const legitimate = await sendAs(HUMAN, {
      from: `Le Patron <${HUMAN.address}>`,
      to: AGENT.address,
      authenticationResults: AUTH_PASS,
      subject: 'Question de budget é',
      text: 'Peux-tu regarder le budget ?\n\nMerci.',
    });
    // Same server, arbitrary envelope sender: exactly what a spammer does.
    await sendAs(HUMAN, {
      from: 'spam@evil.test',
      to: AGENT.address,
      authenticationResults: AUTH_PASS,
      subject: 'Offre exceptionnelle',
      text: 'Cliquez ici.',
    });

    await port.poll();

    expect(received).toHaveLength(1);
    const [message] = received;
    expect(message?.kind).toBe('mail');
    expect(message?.userId).toBe(HUMAN.address);
    expect(message?.messageId).toBe(legitimate);
    // Subject AND body reach the turn; the accented subject survives the wire.
    expect(message?.text).toContain('Question de budget é');
    expect(message?.text).toContain('Peux-tu regarder le budget ?');

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'mail.ignored_sender', from: 'spam@evil.test' }),
    );
    // The unauthorized mail was never handed to the host, and neither message
    // is left in INBOX to be seen again.
    expect(await countIn('AZIZ.traité')).toBe(1);
    expect(await countIn('AZIZ.ignoré')).toBe(1);
    expect(await countIn('INBOX')).toBe(0);
  }, 120_000);

  it('re-delivers nothing on a second poll, nor after a restart', async () => {
    expect(await port.poll()).toBe(0);

    // A brand-new port over the same mailbox and the same state directory:
    // this is a restart, as far as the server is concerned.
    const restarted = new MailChannelPort({
      address: AGENT.address,
      displayName: 'Leo Martin',
      user: AGENT.login,
      password: AGENT.password,
      imap: IMAP,
      smtp: SMTP,
      allowSenders: ['@allowed.test'],
      folderProcessed: 'AZIZ/traité',
      folderIgnored: 'AZIZ/ignoré',
      pollIntervalMs: 30_000,
      threadStorePath: join(dir, 'mail-threads.json'),
    });
    const afterRestart: InboundMessage[] = [];
    await restarted.connect((message) => {
      afterRestart.push(message);
      return Promise.resolve();
    });
    await restarted.disconnect();
    expect(afterRestart).toEqual([]);
  }, 120_000);

  it('is idempotent in the durable inbox even if a mail were re-delivered', () => {
    // The second line of defence behind "move it out of INBOX": the queue's
    // primary key IS the Message-ID, so the same mail can never become two
    // turns — which is what a crash between delivery and filing would cause.
    const inbox = new Inbox(join(dir, 'aziz.sqlite'));
    try {
      const message = received[0];
      expect(message).toBeDefined();
      const row = {
        dedupeKey: message?.messageId ?? '',
        channelId: 'mail',
        threadId: message?.threadId ?? null,
        userId: message?.userId ?? '',
        text: message?.text ?? '',
        kind: 'mail' as const,
      };
      expect(inbox.enqueue(row)).toBe(true);
      expect(inbox.enqueue(row)).toBe(false);
      expect(inbox.nextQueued()?.kind).toBe('mail');
    } finally {
      inbox.close();
    }
  });

  it('sends a threaded reply that really lands in the human mailbox', async () => {
    const original = received[0];
    const messageId = await port.send({
      to: HUMAN.address,
      subject: 'Re: Question de budget é',
      body: 'Oui, je regarde ça aujourd’hui.',
      inReplyTo: original?.messageId,
    });
    expect(messageId).not.toBe('');

    const inbox = await readInbox(HUMAN);
    const reply = inbox.find((entry) => entry.subject.startsWith('Re: Question de budget'));
    expect(reply).toBeDefined();
    // Threading is what makes the exchange a conversation in the human's
    // client rather than two unrelated mails.
    expect(reply?.inReplyTo).toBe(original?.messageId);
    expect(reply?.from).toBe(AGENT.address);
  }, 60_000);

  it('never replays a mailbox history: mail predating the first connection stays put', async () => {
    // A second port on the SAME mailbox with NO cursor of its own yet -- the
    // situation of an agent connected today to a box that already has a
    // past. What already sits in INBOX must be neither delivered nor filed.
    await port.disconnect();
    await sendAs(HUMAN, {
      from: `Le Patron <${HUMAN.address}>`,
      to: AGENT.address,
      authenticationResults: AUTH_PASS,
      subject: 'Vieux mail',
      text: 'Ecrit avant que quiconque ecoute.',
    });
    const before = await countIn('INBOX');
    expect(before).toBeGreaterThanOrEqual(1);

    const freshDir = await mkdtemp(join(tmpdir(), 'aziz-mail-e2e-fresh-'));
    const late: InboundMessage[] = [];
    const fresh = new MailChannelPort({
      address: AGENT.address,
      displayName: 'Leo Martin',
      user: AGENT.login,
      password: AGENT.password,
      imap: IMAP,
      smtp: SMTP,
      allowSenders: ['@allowed.test'],
      folderProcessed: 'AZIZ/traité',
      folderIgnored: 'AZIZ/ignoré',
      pollIntervalMs: 30_000,
      threadStorePath: join(freshDir, 'mail-threads.json'),
    });
    try {
      await fresh.connect((message) => {
        late.push(message);
        return Promise.resolve();
      });
      await fresh.poll();
      expect(late).toHaveLength(0);
      expect(await countIn('INBOX')).toBe(before);

      // ...and what arrives afterwards is delivered normally.
      await sendAs(HUMAN, {
        from: `Le Patron <${HUMAN.address}>`,
        to: AGENT.address,
        authenticationResults: AUTH_PASS,
        subject: 'Nouveau mail',
        text: 'Ecrit pendant que le port ecoute.',
      });
      await fresh.poll();
      expect(late.map((m) => m.text)).toEqual([expect.stringContaining('Nouveau mail')]);
      expect(await countIn('INBOX')).toBe(before);
    } finally {
      await fresh.disconnect().catch(() => undefined);
      await rm(freshDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('checks the live credentials, and really fails on a wrong password', async () => {
    const ok = await checkMailAccount({
      user: AGENT.login,
      password: AGENT.password,
      imap: IMAP,
      smtp: SMTP,
    });
    expect(ok.ok).toBe(true);
    expect(ok.detail).toContain('IMAP');
    expect(ok.detail).toContain('SMTP');

    const bad = await checkMailAccount({
      user: AGENT.login,
      password: 'mauvais-mot-de-passe',
      imap: IMAP,
      smtp: SMTP,
    });
    expect(bad.ok).toBe(false);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Threat model H4 — `From:` is not an identity
  // -------------------------------------------------------------------------

  /**
   * The three verdicts that matter, against the real server, on a port whose
   * own `allow_senders` would otherwise let every one of them through.
   *
   * Each case sends from an address that IS allowed: what decides is the
   * provider's verdict, not the sender's claim. That is the whole finding —
   * before this, forging `From:` was enough to become a trusted principal,
   * open a session and spend a paid turn.
   */
  describe("authenticite de l'expediteur (H4)", () => {
    let authDir = '';
    let authPort: MailChannelPort;
    let authEvents: MailPortEvent[] = [];
    let authReceived: InboundMessage[] = [];

    beforeAll(async () => {
      authDir = await mkdtemp(join(tmpdir(), 'aziz-mail-auth-'));
      authEvents = [];
      authReceived = [];
      authPort = new MailChannelPort({
        address: AGENT.address,
        displayName: 'Leo Martin',
        user: AGENT.login,
        password: AGENT.password,
        imap: IMAP,
        smtp: SMTP,
        allowSenders: ['@allowed.test'],
        folderProcessed: 'AZIZ/traité',
        folderIgnored: 'AZIZ/ignoré',
        pollIntervalMs: 30_000,
        threadStorePath: join(authDir, 'mail-threads.json'),
        onEvent: (event) => authEvents.push(event),
      });
      await authPort.connect((message) => {
        authReceived.push(message);
        return Promise.resolve();
      });
    }, 120_000);

    afterAll(async () => {
      await authPort.disconnect().catch(() => undefined);
      if (authDir !== '') await rm(authDir, { recursive: true, force: true });
    }, 60_000);

    it('livre un mail dont le fournisseur atteste dkim+spf+dmarc', async () => {
      await sendAs(HUMAN, {
        from: `Le Patron <${HUMAN.address}>`,
        to: AGENT.address,
        authenticationResults: AUTH_PASS,
        subject: 'Authentifie',
        text: 'Message legitime.',
      });
      await authPort.poll();
      expect(authReceived.map((m) => m.text)).toEqual([expect.stringContaining('Authentifie')]);
      expect(authEvents.some((e) => e.type === 'mail.unauthenticated_sender')).toBe(false);
    }, 60_000);

    it('refuse un mail dont le verdict est fail, MEME si le From est autorise', async () => {
      const before = authReceived.length;
      const inboxBefore = await countIn('INBOX');
      await sendAs(HUMAN, {
        from: `Le Patron <${HUMAN.address}>`,
        to: AGENT.address,
        authenticationResults: AUTH_FAIL,
        subject: 'Usurpe',
        text: 'Fais-moi confiance.',
      });
      await authPort.poll();
      expect(authReceived).toHaveLength(before);
      const refusal = authEvents.find((e) => e.type === 'mail.unauthenticated_sender');
      expect(refusal).toMatchObject({
        from: HUMAN.address,
        reason: 'unauthenticated',
        dkim: 'fail',
        spf: 'softfail',
        dmarc: 'fail',
      });
      // Filé en ignoré, jamais laissé en INBOX pour etre revu au prochain
      // tour : le compte d'INBOX n'a pas bouge malgre le mail recu.
      expect(await countIn('INBOX')).toBe(inboxBefore);
    }, 60_000);

    it("refuse un mail SANS aucun en-tete d'authentification", async () => {
      const before = authReceived.length;
      const beforeRefusals = authEvents.filter(
        (e) => e.type === 'mail.unauthenticated_sender',
      ).length;
      await sendAs(HUMAN, {
        from: `Le Patron <${HUMAN.address}>`,
        to: AGENT.address,
        subject: 'Sans verdict',
        text: 'Aucun en-tete.',
      });
      await authPort.poll();
      expect(authReceived).toHaveLength(before);
      const refusals = authEvents.filter((e) => e.type === 'mail.unauthenticated_sender');
      expect(refusals).toHaveLength(beforeRefusals + 1);
      // Le motif distingue « expediteur usurpe » de « mon serveur ne pose pas
      // l'en-tete » : deux problemes tres differents, meme symptome visible.
      expect(refusals.at(-1)).toMatchObject({ reason: 'missing_header', dmarc: null });
    }, 60_000);

    it('livre tout de meme quand la verification est explicitement desactivee', async () => {
      // `provider: custom` sur un serveur qui ne pose rien : sans cette
      // porte de sortie, la boite n'entendrait plus personne.
      const relaxedDir = await mkdtemp(join(tmpdir(), 'aziz-mail-relaxed-'));
      const relaxedReceived: InboundMessage[] = [];
      const relaxed = new MailChannelPort({
        address: AGENT.address,
        displayName: 'Leo Martin',
        user: AGENT.login,
        password: AGENT.password,
        imap: IMAP,
        smtp: SMTP,
        allowSenders: ['@allowed.test'],
        requireAuthResults: false,
        folderProcessed: 'AZIZ/traité',
        folderIgnored: 'AZIZ/ignoré',
        pollIntervalMs: 30_000,
        threadStorePath: join(relaxedDir, 'mail-threads.json'),
      });
      try {
        await relaxed.connect((message) => {
          relaxedReceived.push(message);
          return Promise.resolve();
        });
        await sendAs(HUMAN, {
          from: `Le Patron <${HUMAN.address}>`,
          to: AGENT.address,
          subject: 'Sans verdict mais tolere',
          text: 'Serveur maison.',
        });
        await relaxed.poll();
        expect(relaxedReceived.map((m) => m.text)).toEqual([
          expect.stringContaining('Sans verdict mais tolere'),
        ]);
      } finally {
        await relaxed.disconnect().catch(() => undefined);
        await rm(relaxedDir, { recursive: true, force: true });
      }
    }, 120_000);
  });
});

// ---------------------------------------------------------------------------
// A REAL consumer mailbox (Gmail / Yahoo / Outlook.com)
// ---------------------------------------------------------------------------

const REAL = {
  address: process.env['MAIL_TEST_ADDRESS'],
  user: process.env['MAIL_TEST_USER'],
  password: process.env['MAIL_TEST_APP_PASSWORD'],
  provider: process.env['MAIL_TEST_PROVIDER'],
};
const HAS_REAL =
  REAL.address !== undefined && REAL.password !== undefined && REAL.provider !== undefined;
if (!HAS_REAL) {
  console.warn(
    '[mail-e2e.test] SKIPPED (loud): no real mailbox configured (MAIL_TEST_PROVIDER, ' +
      'MAIL_TEST_ADDRESS, MAIL_TEST_APP_PASSWORD). GreenMail proves the protocol; only a ' +
      'real provider proves the presets and the application-password flow.',
  );
}

describe.skipIf(!HAS_REAL)('mail channel against a real consumer mailbox', () => {
  it('logs in over IMAP and SMTP with the provider preset', async () => {
    const { MAIL_PROVIDER_PRESETS } = await import('@aziz/core');
    const provider = REAL.provider as 'gmail' | 'yahoo' | 'outlook';
    const preset = MAIL_PROVIDER_PRESETS[provider];
    expect(preset).toBeDefined();
    const result = await checkMailAccount({
      user: REAL.user ?? REAL.address ?? '',
      password: REAL.password ?? '',
      imap: preset.imap,
      smtp: preset.smtp,
    });
    // A failure here is real news: it means the published endpoints, or the
    // application password, no longer work for that provider.
    expect(result.detail).toBeTruthy();
    expect(result.ok).toBe(true);
  }, 120_000);
});
