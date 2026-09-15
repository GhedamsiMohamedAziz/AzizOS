/**
 * « Décrire un workflow » (lot « Prompt → Workflow »), pour de vrai.
 *
 * NOTHING IS SIMULATED. Each test builds a temporary `$AZIZ_HOME`, creates a
 * REAL agent through the real `buildAdminActions().createAgent` (the same
 * function `POST /api/admin/agents` calls), boots a REAL `DashboardServer` on
 * a real port with the real admin actions, and — where an agent has to be
 * asked something — starts a REAL agent host with the real `deployLocal`, so
 * the `workflow_ask` frame travels over the real Unix socket and the answer is
 * really written to `state/workflow-replies/`.
 *
 * THE ONE THING PLAYED BY THE TEST IS THE AGENT'S TURN, and only its turn: the
 * answer is sent as a `workflow_reply` frame on the agent's REAL socket, byte
 * for byte what `mcp__aziz__workflow_reply` sends, so the host's own handler,
 * its file write and its journal all run. The engine, the registry, the
 * validator, the route, the role check and the audit are the real ones.
 *
 * The block that needs a real agent HOST is `skipIf`-gated on the `claude`
 * binary (a host refuses to boot without it — it is its execution backend),
 * and the one that needs a real agent TURN is gated again, loudly. Everything
 * that needs neither — the briefing's content, the role check, the stopped
 * host — runs everywhere.
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDashboardUser } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildAdminActions, buildDraftPrompt, describeFleet, readQuotedExamples } from '@aziz/cli';

import { webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';
import { sendHostFrame } from './host-socket-client.js';
import type { AdminWorkflowDraftResult } from './admin-actions.js';

const AGENT = 'leo';

/** Installed `claude` version, or `null` — same helper as every host suite. */
function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** Creating a real agent mints a real SSH key. */
function sshKeygenAvailable(): boolean {
  try {
    execFileSync('ssh-keygen', ['-A'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const CLI_VERSION = claudeVersion();
const SSH_KEYGEN = sshKeygenAvailable();

if (!SSH_KEYGEN) {
  console.warn(
    '[dashboard-workflows-draft.test] SKIPPED (loud) : `ssh-keygen` est absent du PATH, donc ' +
      'aucun agent reel ne peut etre cree ici -- toute la suite est sautee. Aucun mock ne ' +
      'remplace quoi que ce soit.',
  );
} else if (CLI_VERSION === null) {
  console.warn(
    '[dashboard-workflows-draft.test] SKIPPED (loud) : le binaire `claude` est absent du PATH, ' +
      "donc aucun hote d'agent ne peut demarrer ici -- le bloc « redaction contre un vrai hote » " +
      "est saute. Le briefing, le role et l'hote arrete tournent quand meme.",
  );
}

let azizHome: string;

beforeEach(async () => {
  // Short prefix: the agent's real host binds a UNIX socket at
  // `<azizHome>/agents/leo/state/host.sock`, and macOS caps `sun_path` at 104
  // bytes -- `mkdtemp` under `os.tmpdir()` already eats most of that budget.
  azizHome = await mkdtemp(join(tmpdir(), 'azdr-'));
});

afterEach(async () => {
  if (CLI_VERSION !== null && SSH_KEYGEN) {
    await buildAdminActions(azizHome)
      .stopAgent(AGENT)
      .catch(() => undefined);
  }
  await rm(azizHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Plumbing: real HTTP against a real server.
// ---------------------------------------------------------------------------

function raw(
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function post(
  server: DashboardServer,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: string }> {
  return raw(
    server.port,
    `${path}?token=${server.token}`,
    'POST',
    { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
    JSON.stringify(payload),
  );
}

function asUser(
  server: DashboardServer,
  token: string,
  path: string,
  payload: unknown,
): Promise<{ status: number; body: string }> {
  return raw(
    server.port,
    path,
    'POST',
    {
      host: `127.0.0.1:${String(server.port)}`,
      'content-type': 'application/json',
      'x-aziz-token': token,
    },
    JSON.stringify(payload),
  );
}

async function startServer(port: number): Promise<DashboardServer> {
  const server = new DashboardServer({ azizHome, port, admin: buildAdminActions(azizHome) });
  await server.start();
  return server;
}

/** The real agent every test in this file talks about. */
async function createAgent(): Promise<void> {
  const created = await buildAdminActions(azizHome).createAgent({
    name: AGENT,
    role: 'senior-engineer',
    firstName: 'Leo',
    email: `${AGENT}@example.com`,
  });
  expect(created.ok, created.messages.join(' ; ')).toBe(true);
}

/**
 * Start the REAL host and wait until its socket AND its session token exist.
 * `deployLocal` returns as soon as the process is alive; a test that asked a
 * question before the runtime finished opening its databases would prove
 * nothing but a race.
 */
async function startHost(): Promise<void> {
  await buildAdminActions(azizHome).deployAgent(AGENT);
  const paths = webAgentPaths(azizHome, AGENT);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      // `approvals_list` is an OPERATOR frame since ADR-0014: the model token
      // would be refused (`socket.forbidden`) for as long as the host lives.
      const token = (await readFile(paths.operatorToken, 'utf8')).trim();
      if (token.length > 0) {
        // The token appears before the socket is listening, so the readiness
        // signal is a real ROUND TRIP, not a file: a question dispatched
        // between the two would fail with « hôte arrêté » and prove nothing.
        await sendHostFrame(paths.socket, { kind: 'approvals_list', token }, AGENT, 5_000);
        return;
      }
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`l'hote de "${AGENT}" n'a pas ouvert son socket en 30 s`);
}

/** The correlation ids this host has been asked to draft under, oldest first. */
async function askedCorrelationIds(): Promise<string[]> {
  const raw = await readFile(webAgentPaths(azizHome, AGENT).journal, 'utf8').catch(() => '');
  const ids: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const event = parsed as { type?: unknown; data?: { correlationId?: unknown } };
    const id = event.data?.correlationId;
    if (
      event.type === 'workflow.ask.received' &&
      typeof id === 'string' &&
      id.startsWith('draft')
    ) {
      ids.push(id);
    }
  }
  return ids;
}

/** Wait until the host has journaled at least `count` drafting questions. */
async function waitForAsk(count: number, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ids = await askedCorrelationIds();
    if (ids.length >= count) return ids[count - 1] ?? '';
    if (Date.now() >= deadline) {
      throw new Error(`l'hote n'a pas recu ${String(count)} question(s) de redaction`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Answer as the agent's MCP server does: one real `workflow_reply` frame. */
async function replyAsAgent(
  correlationId: string,
  response: Record<string, unknown>,
): Promise<void> {
  const paths = webAgentPaths(azizHome, AGENT);
  const token = (await readFile(paths.hostToken, 'utf8')).trim();
  await sendHostFrame(
    paths.socket,
    { kind: 'workflow_reply', correlationId, response, token },
    AGENT,
    10_000,
  );
}

const VALID_YAML = `name: cout-du-vendredi
description: Cout verifie de la semaine, envoye apres validation
version: 1
enabled: false
timezone: Africa/Tunis
triggers:
  - cron: '0 17 * * 5'
  - manual: true
limits:
  budget_usd: 1.5
steps:
  - id: cout
    type: command
    agent: ${AGENT}
    run: aziz cost --json
  - id: validation
    type: approval
    needs: [cout]
    to: admin
    summary: Cout de la semaine
`;

// ---------------------------------------------------------------------------
// Le briefing : ce que l'agent reçoit vraiment
// ---------------------------------------------------------------------------

describe.skipIf(!SSH_KEYGEN)('le prompt de rédaction', () => {
  it('porte le contrat, le schéma réel, la flotte réelle et la demande fencée', async () => {
    await createAgent();

    const agents = await describeFleet(azizHome);
    expect(agents.map((entry) => entry.name)).toEqual([AGENT]);
    expect(agents[0]?.role).toBe('senior-engineer');

    const examples = await readQuotedExamples();
    const prompt = buildDraftPrompt({
      correlationId: 'draft.abc-123',
      request: 'Chaque vendredi à 17 h, leo calcule le coût et je valide.',
      agents,
      examples,
    });

    // Le contrat de réponse, avec l'identifiant de corrélation exact.
    expect(prompt).toContain('mcp__aziz__workflow_reply');
    expect(prompt).toContain('correlationId = "draft.abc-123"');
    expect(prompt).toContain('- yaml : string (obligatoire)');
    expect(prompt).toContain('- explanation : string (obligatoire)');
    expect(prompt).toContain('- questions : array<string>');

    // Le schéma, tiré des vraies constantes de `@aziz/workflows`.
    expect(prompt).toContain('aziz cost');
    expect(prompt).toContain('aziz journal verify');
    expect(prompt).toContain('pr.merged');
    expect(prompt).toContain('mail.received');
    expect(prompt).toContain('type: fan_out');
    expect(prompt).toContain('vars.<cle>');
    expect(prompt).toContain('not empty');

    // La flotte réelle, lue sur le disque de CE $AZIZ_HOME.
    expect(prompt).toContain(`- ${AGENT} — rôle « senior-engineer »`);
    expect(prompt).toContain('aucun canal connecté');

    // Les exemples du dépôt, en entier.
    expect(prompt).toContain('rapport-hebdo.yaml');
    expect(prompt).toContain('triage-mail.yaml');

    // La demande, encadrée et annoncée comme du contenu externe.
    expect(prompt).toContain('<demande>');
    expect(prompt).toContain('Chaque vendredi à 17 h, leo calcule le coût et je valide.');
    expect(prompt).toContain('</demande>');
    expect(prompt.indexOf('<demande>')).toBeGreaterThan(
      prompt.indexOf('mcp__aziz__workflow_reply'),
    );

    // Et il tient sous le plafond du transport (32 Kio côté `host-server.ts`).
    expect(Buffer.byteLength(prompt, 'utf8')).toBeLessThan(32 * 1024);
  }, 60_000);

  it('renvoie les erreurs françaises du VRAI validateur dans la reprise', async () => {
    await createAgent();
    const prompt = buildDraftPrompt({
      correlationId: 'draft.abc-123.2',
      request: 'Un workflow quelconque.',
      agents: await describeFleet(azizHome),
      examples: [],
      previousYaml: 'name: demo\n',
      previousIssues: ['limits : champ obligatoire manquant'],
    });
    expect(prompt).toContain('TA VERSION PRÉCÉDENTE');
    expect(prompt).toContain('- limits : champ obligatoire manquant');
    expect(prompt).toContain('renvoie le');
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Rôles et indisponibilités : aucun hôte nécessaire
// ---------------------------------------------------------------------------

describe.skipIf(!SSH_KEYGEN)('POST /api/admin/workflows/draft — refus', () => {
  it('refuse un viewer (403) sans jamais interroger un agent', async () => {
    await createAgent();
    const server = await startServer(39990);
    try {
      const created = await createDashboardUser(azizHome, {
        name: 'draft-viewer',
        role: 'viewer',
        createdBy: 'root',
      });
      expect(created.ok).toBe(true);
      const response = await asUser(server, created.token ?? '', '/api/admin/workflows/draft', {
        prompt: 'Un rapport chaque vendredi.',
      });
      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({ error: 'droits insuffisants' });
      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8').catch(() => '');
      expect(audit).toContain('admin.forbidden.refused');
      expect(audit).not.toContain('admin.workflows.draft');
    } finally {
      await server.stop();
    }
  }, 60_000);

  it("repond 503 explicite quand l'hote de l'agent est arrete", async () => {
    await createAgent();
    const server = await startServer(39991);
    try {
      const response = await post(server, '/api/admin/workflows/draft', {
        prompt: 'Chaque lundi, un point sur les PR.',
        agent: AGENT,
      });
      expect(response.status).toBe(503);
      const body = JSON.parse(response.body) as AdminWorkflowDraftResult;
      expect(body.ok).toBe(false);
      expect(body.reason).toBe('indisponible');
      expect(body.error).toContain('arrêté');
      // L'audit garde la LONGUEUR de la demande, jamais la demande.
      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.workflows.draft');
      expect(audit).toMatch(/"promptLength":\d+/);
      expect(audit).not.toContain('un point sur les PR');
    } finally {
      await server.stop();
    }
  }, 60_000);

  it('refuse une demande vide sans interroger personne', async () => {
    await createAgent();
    const server = await startServer(39992);
    try {
      const response = await post(server, '/api/admin/workflows/draft', { prompt: '   ' });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toMatchObject({ error: 'prompt requis' });
    } finally {
      await server.stop();
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Le flux complet, contre un VRAI hôte
// ---------------------------------------------------------------------------

describe.skipIf(!SSH_KEYGEN || CLI_VERSION === null)(
  'POST /api/admin/workflows/draft — contre un vrai hôte',
  () => {
    it('rend le YAML, l’explication et les questions quand la définition valide', async () => {
      await createAgent();
      await startHost();
      const server = await startServer(39993);
      try {
        const pending = post(server, '/api/admin/workflows/draft', {
          prompt: 'Chaque vendredi à 17 h, leo calcule le coût et un admin valide.',
        });
        const correlationId = await waitForAsk(1);
        expect(correlationId.startsWith('draft.')).toBe(true);
        await replyAsAgent(correlationId, {
          yaml: VALID_YAML,
          explanation: 'Le vendredi à 17 h, le coût est calculé puis soumis à un admin.',
          questions: ['À quelle adresse envoyer le rapport ?'],
        });

        const response = await pending;
        expect(response.status).toBe(200);
        const body = JSON.parse(response.body) as AdminWorkflowDraftResult;
        expect(body.ok).toBe(true);
        expect(body.agent).toBe(AGENT);
        expect(body.retried).toBe(false);
        expect(body.yaml).toContain('name: cout-du-vendredi');
        expect(body.explanation).toContain('vendredi');
        expect(body.questions).toEqual(['À quelle adresse envoyer le rapport ?']);
        expect(body.validation?.ok).toBe(true);
        expect(body.validation?.parsed?.steps.map((step) => step.id)).toEqual([
          'cout',
          'validation',
        ]);

        // Rien n'a été installé : décrire n'est pas enregistrer.
        const listed = await buildAdminActions(azizHome).listWorkflows?.();
        expect(listed ?? []).toHaveLength(0);

        const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
        expect(audit).toContain('admin.workflows.draft');
        expect(audit).toContain('"valid":true');
      } finally {
        await server.stop();
      }
    }, 180_000);

    it('redemande UNE fois avec les erreurs françaises, puis rend le document fautif', async () => {
      await createAgent();
      await startHost();
      const server = await startServer(39994);
      try {
        const pending = post(server, '/api/admin/workflows/draft', {
          prompt: 'Un workflow qui ne validera pas du premier coup.',
        });
        const first = await waitForAsk(1);
        await replyAsAgent(first, {
          yaml: 'name: casse\ndescription: rien\nversion: 1\n',
          explanation: 'Une définition incomplète.',
          questions: [],
        });

        // La reprise est une SECONDE question, sous un nouvel identifiant.
        const second = await waitForAsk(2);
        expect(second).not.toBe(first);
        expect(second).toBe(`${first}.2`);

        await replyAsAgent(second, {
          yaml: 'name: casse\ndescription: toujours rien\nversion: 1\n',
          explanation: 'Toujours incomplète.',
          questions: [],
        });

        const response = await pending;
        expect(response.status).toBe(200);
        const body = JSON.parse(response.body) as AdminWorkflowDraftResult;
        expect(body.ok).toBe(true);
        expect(body.retried).toBe(true);
        expect(body.validation?.ok).toBe(false);
        const messages = (body.validation?.issues ?? []).map(
          (issue) => `${issue.path} : ${issue.message}`,
        );
        expect(messages.join('\n')).toContain('champ obligatoire manquant');
        expect(messages.some((message) => message.startsWith('timezone'))).toBe(true);
        expect(messages.some((message) => message.startsWith('limits'))).toBe(true);
      } finally {
        await server.stop();
      }
    }, 180_000);

    it.skipIf(CLI_VERSION === null)(
      "un VRAI tour d'agent rédige une définition valide",
      async () => {
        await createAgent();
        await startHost();
        const server = await startServer(39995);
        try {
          const response = await post(server, '/api/admin/workflows/draft', {
            prompt: `Chaque lundi à 9 h, ${AGENT} liste les PR ouvertes et me fait une synthèse.`,
          });
          expect(response.status).toBe(200);
          const body = JSON.parse(response.body) as AdminWorkflowDraftResult;
          expect(body.ok).toBe(true);
          expect(body.agent).toBe(AGENT);
          expect(typeof body.yaml).toBe('string');
          expect((body.yaml ?? '').length).toBeGreaterThan(0);
          expect(
            body.validation?.ok,
            (body.validation?.issues ?? []).map((i) => i.message).join(' ; '),
          ).toBe(true);
          expect(body.validation?.parsed?.timezone.length).toBeGreaterThan(0);
          expect((body.validation?.parsed?.steps ?? []).length).toBeGreaterThan(0);
        } finally {
          await server.stop();
        }
      },
      900_000,
    );
  },
);
