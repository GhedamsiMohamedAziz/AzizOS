/**
 * `mail_send` end to end through the HOST, against a real mail server.
 *
 * `mail-e2e.test.ts` proves the transport (a mail really leaves, threaded,
 * and really lands). This suite proves the part that decides WHETHER it may
 * leave: `send_policy`, `auto_send_domains`, the persisted daily cap and the
 * journal — exercised the way a `claude` session exercises them, i.e. as real
 * `mail_send` frames on the real Unix socket, answered by the real
 * {@link AgentRuntime}. Nothing is stubbed: same policy engine, same approval
 * gate, same hash-chained journal, same SMTP server.
 *
 * Its own GreenMail container on its own ports: vitest runs test FILES in
 * parallel, and two suites sharing a container name would tear each other's
 * server down mid-assertion.
 *
 * Gated twice — on Docker (the mail server) and on the `claude` binary
 * (`AgentRuntime.start` smoke-tests the CLI's hidden flags). No session is
 * ever opened, so it costs nothing on the subscription.
 */

import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { AuditEvent, FileEventJournal } from '@aziz/core';
import { MAIL_DAILY_SEND_LIMIT } from '@aziz/core';
import { ImapFlow } from 'imapflow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { claudeVersion, makeAgent, operatorClient, testAgentYaml } from '../../test/fixtures.js';
import { HostClient } from '../mcp/socket-client.js';
import { AgentRuntime } from '../runtime.js';
import { MailChannelPort } from './mail-port.js';
import { MailSendQuota } from './send-quota.js';

const execFileAsync = promisify(execFile);

const GREENMAIL_IMAGE =
  'greenmail/standalone@sha256:3ac5a83dd6727cf95e4d50e18907fb8ee7bbf5f67e8534714dee2fb1b5b2e1d4';
const CONTAINER = 'aziz-test-greenmail-runtime';
/** Deliberately NOT GreenMail's defaults: `mail-e2e.test.ts` owns those. */
const SMTP_PORT = 3026;
const IMAP_PORT = 3144;

const AGENT = { login: 'leo', password: 'pass', address: 'leo@example.com' };
/**
 * GreenMail's `-Dgreenmail.users=login:password@domain` makes the address
 * `login@domain` — so this user IS `client@client.test`, and a mail sent to
 * any other local part would land in a mailbox nobody reads.
 */
const CLIENT = { login: 'client', password: 'pass', address: 'client@client.test' };

const IMAP = { host: '127.0.0.1', port: IMAP_PORT, tls: false };
const SMTP = { host: '127.0.0.1', port: SMTP_PORT, starttls: false };

const CLI_VERSION = claudeVersion();

async function dockerAvailable(): Promise<boolean> {
  try {
    await execFileAsync('docker', ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

const DOCKER = await dockerAvailable();
const ENABLED = DOCKER && CLI_VERSION !== null;
if (!ENABLED) {
  console.warn(
    '[mail-runtime-e2e.test] SKIPPED (loud): needs Docker (real mail server) and the ' +
      '`claude` binary (the host start-up smoke test). No mock is substituted for either.',
  );
}

/** See `mail-e2e.test.ts`: wait for the SERVER's greeting, not for Docker's proxy. */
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

/** Subjects currently in the client's mailbox — the proof a mail really left. */
async function clientInboxSubjects(): Promise<string[]> {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: IMAP_PORT,
    secure: false,
    doSTARTTLS: false,
    auth: { user: CLIENT.login, pass: CLIENT.password },
    logger: false,
  });
  client.on('error', () => undefined);
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const messages = await client.fetchAll('1:*', { uid: true, envelope: true });
    return messages.map((message) => message.envelope?.subject ?? '');
  } finally {
    lock.release();
    await client.logout().catch(() => client.close());
  }
}

/**
 * The full source of every mail in the client's inbox, for asserting on a
 * BODY rather than on a subject line. Used to prove that the human really
 * sees what an approval covers (threat model H5) — on the real server, in the
 * real mailbox, not on the request object alone.
 */
async function clientInboxSources(): Promise<string[]> {
  const client = new ImapFlow({
    host: '127.0.0.1',
    port: IMAP_PORT,
    secure: false,
    doSTARTTLS: false,
    auth: { user: CLIENT.login, pass: CLIENT.password },
    logger: false,
  });
  client.on('error', () => undefined);
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const messages = await client.fetchAll('1:*', { uid: true, source: true });
    return messages.map((message) => message.source?.toString('utf8') ?? '');
  } finally {
    lock.release();
    await client.logout().catch(() => client.close());
  }
}

function journalTypes(events: AuditEvent[]): string[] {
  return events.map((event) => event.type);
}

/**
 * Wait until `subject` is really in the client's mailbox.
 *
 * SMTP delivery is asynchronous: the host opens the approval (and the gate
 * holds it) BEFORE GreenMail has finished accepting and filing the
 * notification mail. Asserting on the mailbox the instant the approval turns
 * up therefore reads a mailbox that is simply one round-trip behind -- which
 * is how "asks a human ... by mail" failed intermittently. Polling the real
 * IMAP mailbox is the fix; the failure message carries what IS there.
 */
async function waitForClientSubject(subject: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const seen = await clientInboxSubjects();
    if (seen.includes(subject)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `le sujet "${subject}" n'est jamais arrive dans la boite du client apres ` +
          `${String(timeoutMs)} ms ; sujets presents : ${seen.join(' | ')}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * A distinctive, obviously-fake payload planted in a mail body, so the two
 * halves of threat model H5 can be asserted on the SAME text: it must appear
 * on the human's screen and never in the audit file.
 */
const SECRET_IN_BODY = 'phrase-temoin-exfiltration-9f2c';
/** Credential-SHAPED, so `redactSecretMaterial` masks it before any screen. */
const FAKE_TOKEN_IN_BODY = 'ghp_zzzzTEMOINzzzz0123456789abcdefghij';

describe.skipIf(!ENABLED)('mail_send through the host', () => {
  let dir = '';
  let stateDir = '';
  let runtime: AgentRuntime;
  let journal: FileEventJournal;
  let client: HostClient;
  let op: HostClient;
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
      `${String(SMTP_PORT)}:3025`,
      '-p',
      `${String(IMAP_PORT)}:3143`,
      '-e',
      'GREENMAIL_OPTS=-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap ' +
        '-Dgreenmail.hostname=0.0.0.0 ' +
        `-Dgreenmail.users=${AGENT.login}:${AGENT.password}@example.com,` +
        `${CLIENT.login}:${CLIENT.password}@client.test`,
      GREENMAIL_IMAGE,
    ]);
    await waitForGreeting(SMTP_PORT, '220', 120_000);
    await waitForGreeting(IMAP_PORT, '* OK', 120_000);

    // `auto` + one allowlisted recipient domain: the ONLY configuration in
    // which a mail leaves without a human, and the one the demo uses.
    const agent = await makeAgent(
      testAgentYaml({
        auto: [],
        ask: [],
        deny: [],
        ask_timeout: '30m',
        mail: {
          address: AGENT.address,
          imap: IMAP,
          smtp: SMTP,
          // A FULL address, not just the domain: it is also where an approval
          // request is mailed when there is no Slack channel to post into.
          allowSenders: [CLIENT.address, '@client.test'],
          sendPolicy: 'auto',
          autoSendDomains: ['client.test'],
        },
      }),
    );
    dir = agent.dir;
    stateDir = agent.options.stateDir;
    journal = agent.journal;

    port = new MailChannelPort({
      address: AGENT.address,
      displayName: 'Test Bot',
      user: AGENT.login,
      password: AGENT.password,
      imap: IMAP,
      smtp: SMTP,
      allowSenders: ['@client.test'],
      folderProcessed: 'AZIZ/traité',
      folderIgnored: 'AZIZ/ignoré',
      pollIntervalMs: 60_000,
      threadStorePath: join(stateDir, 'mail-threads.json'),
    });

    runtime = new AgentRuntime({ ...agent.options, channel: port, mailPort: port });
    await runtime.start();
    const env = runtime.mcpServerEnv('mail', 'thread-1');
    client = new HostClient({
      socketPath: env['AZIZ_HOST_SOCKET'] ?? '',
      token: env['AZIZ_HOST_TOKEN'] ?? '',
    });
    // `workflow_approval` and `approvals_resolve` are OPERATOR frames (threat
    // model C2): the supervisor sends them, never the model.
    op = await operatorClient(stateDir, { defaultTimeoutMs: 60_000 });
  }, 180_000);

  afterAll(async () => {
    client?.close();
    op?.close();
    await runtime?.shutdown().catch(() => undefined);
    await execFileAsync('docker', ['rm', '-f', CONTAINER]).catch(() => undefined);
    if (dir !== '') await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('sends without an approval to an allowlisted domain, and journals it without the body', async () => {
    const result = await client.send({
      kind: 'mail_send',
      to: CLIENT.address,
      subject: 'Devis demandé',
      body: 'Voici le devis. Détail confidentiel: 4200 EUR.',
    });
    expect(result).toMatchObject({ ok: true });
    expect(await clientInboxSubjects()).toContain('Devis demandé');

    const events = await journal.read();
    expect(journalTypes(events)).toContain('mail.sent');
    expect(journalTypes(events)).toContain('mail.message.out');
    // `auto` on a listed domain means NO human was asked.
    expect(journalTypes(events)).not.toContain('approval.requested');
    const sent = events.find((event) => event.type === 'mail.sent');
    expect(sent?.data['to']).toBe(CLIENT.address);
    expect(sent?.data['subject']).toBe('Devis demandé');
    // The journal is an index, not a copy of the agent's correspondence.
    expect(JSON.stringify(sent?.data)).not.toContain('4200 EUR');
  }, 60_000);

  it('asks a human for a recipient outside auto_send_domains, by mail', async () => {
    // Nothing resolves this approval, so the frame stays open: what is asserted
    // is that the host really opened one — the `approval.requested` a human
    // sees in the dashboard — rather than mailing a stranger on its own.
    //
    // This agent has NO Slack channel, so the request is delivered by mail to
    // the first full address in `allow_senders`. Without that fallback the
    // gate would treat the failed notification as a refusal, and
    // `send_policy: ask` (the default) would deny every mail for ever.
    const pending = client
      .send({
        kind: 'mail_send',
        to: 'inconnu@ailleurs.test',
        subject: 'Hors liste',
        // Threat model H5: a bland subject hiding an exfiltration in the body
        // is exactly the case the old envelope-only approval was blind to.
        body: `Bonjour.\nMot de passe du coffre : ${SECRET_IN_BODY}\nJeton : ${FAKE_TOKEN_IN_BODY}`,
      })
      .catch(() => undefined);

    const deadline = Date.now() + 15_000;
    for (;;) {
      const [request] = await runtime.pendingApprovals();
      if (request !== undefined) {
        expect(request.tool).toBe('mail_send');
        expect(request.input['to']).toBe('inconnu@ailleurs.test');
        // H5 — the human sees the BODY, not just the envelope...
        expect(request.preview).toContain(SECRET_IN_BODY);
        // ...with credential-shaped runs masked before they reach a screen.
        expect(request.preview).not.toContain(FAKE_TOKEN_IN_BODY);
        expect(request.preview).toContain('***');
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `no approval ever became pending; journal: ${journalTypes(await journal.read()).join(',')}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // The human was really asked — by mail, in his own mailbox. Waited for,
    // not sampled: the approval exists before the notification has landed.
    await waitForClientSubject('[AZIZ] Approbation demandée : mail_send');
    // ... and the mail to the stranger was NOT sent. Asserted only once the
    // notification has arrived, so this is a statement about a settled
    // mailbox rather than about one that is still filling up.
    expect(await clientInboxSubjects()).not.toContain('Hors liste');
    // The notice really carried the CONTENT to the human's mailbox — the
    // whole point of H5 — with the credential-shaped run masked.
    const sources = (await clientInboxSources()).join('\n');
    expect(sources).toContain(SECRET_IN_BODY);
    expect(sources).not.toContain(FAKE_TOKEN_IN_BODY);

    const events = await journal.read();
    expect(journalTypes(events)).toContain('approval.notified_by_mail');

    // H5, the other half: the body is on the SCREEN, never in the audit file.
    // What the journal keeps is the envelope plus a sha256 — enough to prove
    // later WHICH text was submitted, never enough to read it back.
    const raw = await readFile(join(stateDir, 'audit.ndjson'), 'utf8');
    expect(raw).not.toContain(SECRET_IN_BODY);
    const requested = events.find((event) => event.type === 'mail.send.requested');
    expect(requested?.data).toMatchObject({
      to: 'inconnu@ailleurs.test',
      subject: 'Hors liste',
    });
    expect(requested?.data['bodySha256']).toMatch(/^[0-9a-f]{64}$/);
    void pending;
  }, 60_000);

  it("délivre le mail d'une étape `notify` de workflow (lot 3)", async () => {
    // A workflow `notify` is not a new channel: it is the engine sending the
    // agent's OWN `mail_send` frame, so the agent's `send_policy`, its quota
    // and its journal all apply. This is that exact frame, with the payload
    // the engine renders, against the real SMTP server.
    const result = await client.send({
      kind: 'mail_send',
      to: CLIENT.address,
      subject: 'Rapport hebdo — semaine 36',
      body: 'Synthèse approuvée, envoyée par le workflow rapport-hebdo.',
    });
    expect(result).toMatchObject({ ok: true });
    expect(await clientInboxSubjects()).toContain('Rapport hebdo — semaine 36');
  }, 60_000);

  it('porte une approbation de workflow jusqu’à un humain, par mail (lot 3)', async () => {
    const approvalId = 'wfr_abc123456789/validation/1';
    // The frame returns as soon as the human has been NOTIFIED: the engine
    // must never hold a supervisor socket open until someone clicks.
    expect(
      await op.send({
        kind: 'workflow_approval',
        approvalId,
        summary: 'Rapport hebdo — semaine 36',
        body: 'Corps du rapport à valider.',
        timeoutMs: 120_000,
      }),
    ).toMatchObject({ ok: true, notified: true });

    // The human really got it, in his own mailbox, on the real server.
    const deadline = Date.now() + 20_000;
    for (;;) {
      const subjects = await clientInboxSubjects();
      if (subjects.includes('[AZIZ] Approbation demandée : workflow_approval')) break;
      if (Date.now() >= deadline) {
        throw new Error(`approval mail never arrived; subjects: ${subjects.join(' | ')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    // A decision through the REAL gate, and the outcome really lands in the
    // file the supervisor polls.
    // The previous test deliberately leaves a `mail_send` approval pending, so
    // pick ours by tool rather than by position.
    const request = (await runtime.pendingApprovals()).find(
      (pending) => pending.tool === 'workflow_approval',
    );
    expect(request).toBeDefined();
    expect(
      await op.send({
        kind: 'approvals_resolve',
        approvalId: request?.id ?? '',
        approved: true,
        by: 'cli:aziz',
      }),
    ).toMatchObject({ ok: true });

    const decisionFile = join(
      stateDir,
      'workflow-approvals',
      `${approvalId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`,
    );
    const settled = Date.now() + 10_000;
    for (;;) {
      const raw = await readFile(decisionFile, 'utf8').catch(() => null);
      if (raw !== null) {
        expect(JSON.parse(raw)).toMatchObject({ approvalId, status: 'approved', by: 'cli:aziz' });
        break;
      }
      if (Date.now() >= settled) throw new Error(`${decisionFile} never appeared`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(journalTypes(await journal.read())).toContain('workflow.approval.decided');
  }, 90_000);

  it('refuses to send once the daily cap is spent, before asking anyone', async () => {
    // Spend the day's budget through the REAL persisted counter the host reads.
    const quota = new MailSendQuota(join(stateDir, 'mail-quota.json'));
    while ((await quota.used()) < MAIL_DAILY_SEND_LIMIT) {
      expect(await quota.consume()).toBe(true);
    }

    await expect(
      client.send({
        kind: 'mail_send',
        to: CLIENT.address,
        subject: 'Au-delà du plafond',
        body: 'Encore un.',
      }),
    ).rejects.toThrow(/limite/i);

    expect(await clientInboxSubjects()).not.toContain('Au-delà du plafond');
    const blocked = (await journal.read()).filter((event) => event.type === 'mail.send.blocked');
    expect(blocked.at(-1)?.data['reason']).toBe('limite quotidienne atteinte');
  }, 60_000);
});
