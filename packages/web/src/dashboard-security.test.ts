/**
 * Threat model H1, H2 and M17, closed against a REAL `DashboardServer` on a
 * real `$AZIZ_HOME`, with a real agent created by the real CLI, real users in
 * a real `users.json`, and the real `buildAdminActions`. No mocks.
 *
 * - **H1** — `PUT /api/admin/config` is scored `operator`, and the writer only
 *   validated the document's schema. An `operator` could upload a valid
 *   `agent.yaml` with `policy.deny` emptied, walking past the `admin` guard
 *   that protects the same rules on `POST /api/admin/policy`.
 * - **H2** — the workflow name was percent-decoded after the path was split,
 *   then concatenated into a file path: `..%2Fagents%2Fdemo%2Fagent` served
 *   any `.yaml` the process could open, to a `viewer`.
 * - **M17** — ADR-0010 §21 promises reads carry no step text; the definition
 *   route served the raw source to a `viewer`.
 */

import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAdminActions, buildProgram } from '@aziz/cli';
import { createDashboardUser, parseAgentConfig } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

let azizHome: string;
let sshKeygenAvailable = false;

beforeAll(() => {
  try {
    execFileSync('ssh-keygen', ['-h'], { stdio: 'ignore' });
    sshKeygenAvailable = true;
  } catch {
    // `ssh-keygen -h` exits 1 while still proving the binary exists.
    sshKeygenAvailable = true;
    try {
      execFileSync('which', ['ssh-keygen'], { stdio: 'ignore' });
    } catch {
      sshKeygenAvailable = false;
    }
  }
});

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-web-security-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Create agent `name` for real, through the real CLI. */
async function createAgent(name: string): Promise<boolean> {
  if (!sshKeygenAvailable) return false;
  const program = buildProgram();
  const previous = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await program.parseAsync(
      [
        'agent',
        'create',
        name,
        '--role',
        'senior-engineer',
        '--first-name',
        'Demo',
        '--email',
        `${name}@example.com`,
      ],
      { from: 'user' },
    );
  } finally {
    if (previous === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = previous;
  }
  return true;
}

async function makeUser(
  role: 'viewer' | 'operator' | 'admin',
): Promise<{ id: string; token: string }> {
  const created = await createDashboardUser(azizHome, { name: role, role, createdBy: 'root' });
  expect(created.ok).toBe(true);
  return { id: created.user!.id, token: created.token! };
}

function raw(
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string; headers: Record<string, string | string[]> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers as Record<string, string | string[]>,
          });
        });
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function asUser(
  server: DashboardServer,
  token: string,
  method: string,
  path: string,
  payload?: unknown,
): Promise<{ status: number; body: string }> {
  return raw(
    server.port,
    path,
    method,
    {
      host: `127.0.0.1:${String(server.port)}`,
      'content-type': 'application/json',
      'x-aziz-token': token,
    },
    payload === undefined ? undefined : JSON.stringify(payload),
  );
}

async function withServer(
  port: number,
  run: (server: DashboardServer) => Promise<void>,
): Promise<void> {
  const server = new DashboardServer({ azizHome, port, admin: buildAdminActions(azizHome) });
  await server.start();
  try {
    await run(server);
  } finally {
    await server.stop();
  }
}

describe('H1 — PUT /api/admin/config ne laisse pas un operator affaiblir la gouvernance', () => {
  it("refuse en 403 un agent.yaml dont policy.deny est vide, et n'ecrit rien", async () => {
    if (!(await createAgent('demo'))) return;
    const paths = webAgentPaths(azizHome, 'demo');
    const original = await readFile(paths.agentYaml, 'utf8');
    const config = parseAgentConfig(original);
    expect(config.policy.deny.length).toBeGreaterThan(0);

    // A perfectly VALID document — only `deny` is emptied. That is the whole
    // point: schema validation never had anything to complain about.
    const weakened = original.replace(/^ {2}deny:[\s\S]*?\n(?= {2}ask_timeout:)/mu, '  deny: []\n');
    expect(parseAgentConfig(weakened).policy.deny).toEqual([]);

    await withServer(39610, async (server) => {
      const operator = await makeUser('operator');
      const response = await asUser(server, operator.token, 'PUT', '/api/admin/config', {
        agent: 'demo',
        yaml: weakened,
      });
      expect(response.status).toBe(403);
      expect(response.body).toContain('policy.deny');

      // The file on disk is byte-for-byte what it was.
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(original);
    });
  }, 60_000);

  it('accepte le meme document pour un admin', async () => {
    if (!(await createAgent('demo'))) return;
    const paths = webAgentPaths(azizHome, 'demo');
    const original = await readFile(paths.agentYaml, 'utf8');
    const weakened = original.replace(/^ {2}deny:[\s\S]*?\n(?= {2}ask_timeout:)/mu, '  deny: []\n');

    await withServer(39611, async (server) => {
      const admin = await makeUser('admin');
      const response = await asUser(server, admin.token, 'PUT', '/api/admin/config', {
        agent: 'demo',
        yaml: weakened,
      });
      expect(response.status).toBe(200);
      expect(parseAgentConfig(await readFile(paths.agentYaml, 'utf8')).policy.deny).toEqual([]);
    });
  }, 60_000);

  it('laisse un operator DURCIR la politique : la regle est asymetrique', async () => {
    if (!(await createAgent('demo'))) return;
    const paths = webAgentPaths(azizHome, 'demo');
    const original = await readFile(paths.agentYaml, 'utf8');
    // Add one deny rule, wherever the generated document spells the block.
    const tightened = original.replace(/^( {2}deny:\s*\[)/mu, "$1\n      'Bash(curl*)',");
    // Sanity: the edit really adds a deny rule and removes nothing.
    const before = parseAgentConfig(original).policy.deny;
    const after = parseAgentConfig(tightened).policy.deny;
    expect(after.length).toBe(before.length + 1);

    await withServer(39612, async (server) => {
      const operator = await makeUser('operator');
      const response = await asUser(server, operator.token, 'PUT', '/api/admin/config', {
        agent: 'demo',
        yaml: tightened,
      });
      expect(response.status).toBe(200);
    });
  }, 60_000);

  it("refuse aussi l'elargissement de slack.allow_users", async () => {
    if (!(await createAgent('demo'))) return;
    const paths = webAgentPaths(azizHome, 'demo');
    const original = await readFile(paths.agentYaml, 'utf8');
    const widened = original.replace(/^ {2}allow_users:.*$/mu, "  allow_users: ['U-INCONNU']");
    expect(parseAgentConfig(widened).slack.allow_users).toEqual(['U-INCONNU']);

    await withServer(39613, async (server) => {
      const operator = await makeUser('operator');
      const response = await asUser(server, operator.token, 'PUT', '/api/admin/config', {
        agent: 'demo',
        yaml: widened,
      });
      expect(response.status).toBe(403);
      expect(response.body).toContain('slack.allow_users');
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(original);
    });
  }, 60_000);
});

describe('H2 — le nom de workflow ne traverse plus', () => {
  const TRAVERSALS = [
    '/api/workflows/..%2Fagents%2Fdemo%2Fagent',
    '/api/workflows/..%2F..%2Fetc%2Fpasswd',
    '/api/workflows/..%2Fagents%2Fdemo%2Fagent/history',
    '/api/workflows/..%2Fagents%2Fdemo%2Fagent/history/2026-01-01T00%3A00%3A00.000Z',
  ];

  it("repond 400 et ne laisse jamais fuiter le contenu d'un agent.yaml", async () => {
    if (!(await createAgent('demo'))) return;
    const paths = webAgentPaths(azizHome, 'demo');
    const witness = 'TEMOIN-AGENT-YAML-NE-DOIT-PAS-SORTIR';
    const original = await readFile(paths.agentYaml, 'utf8');
    await writeFile(paths.agentYaml, `${original}\n# ${witness}\n`, 'utf8');

    await withServer(39620, async (server) => {
      const viewer = await makeUser('viewer');
      for (const path of TRAVERSALS) {
        const response = await asUser(server, viewer.token, 'GET', path);
        expect(response.status, path).toBe(400);
        expect(response.body, path).not.toContain(witness);
        expect(response.body, path).not.toContain('ask_timeout');
      }
    });
  }, 60_000);

  it('sert toujours un nom legitime (la validation ne casse pas la route)', async () => {
    await withServer(39621, async (server) => {
      const viewer = await makeUser('viewer');
      const response = await asUser(server, viewer.token, 'GET', '/api/workflows/rapport-hebdo');
      // No such definition on a fresh home: a 404, never a 400 and never a 200.
      expect(response.status).toBe(404);
    });
  }, 60_000);
});

describe('M17 — un viewer ne recoit pas le YAML brut', () => {
  /** The smallest definition the real validator accepts. */
  const DEFINITION = `name: rapport-hebdo
description: Rapport hebdomadaire
version: 1
enabled: true
timezone: Europe/Paris
triggers:
  - manual: true
limits:
  budget_usd: 1.0
  timeout: 30m
  concurrency: 1
steps:
  - id: collecte
    type: ask
    agent: demo
    prompt: SECRET-DU-PROMPT-INTERNE
`;

  it('sert un resume au viewer et la source a l operator', async () => {
    if (!(await createAgent('demo'))) return;

    await withServer(39630, async (server) => {
      const admin = await makeUser('admin');
      const saved = await asUser(server, admin.token, 'POST', '/api/admin/workflows/save', {
        name: 'rapport-hebdo',
        yaml: DEFINITION,
      });
      if (saved.status !== 200) {
        // The definition schema evolved: this test must be updated, not skipped
        // silently — say so loudly.
        expect(saved.body).toBe('(definition acceptee)');
      }

      const viewer = await makeUser('viewer');
      const asViewer = await asUser(server, viewer.token, 'GET', '/api/workflows/rapport-hebdo');
      expect(asViewer.status).toBe(200);
      expect(asViewer.body).not.toContain('SECRET-DU-PROMPT-INTERNE');
      expect(JSON.parse(asViewer.body)).not.toHaveProperty('yaml');
      expect(JSON.parse(asViewer.body)).toMatchObject({ name: 'rapport-hebdo' });

      const operator = await makeUser('operator');
      const asOperator = await asUser(
        server,
        operator.token,
        'GET',
        '/api/workflows/rapport-hebdo',
      );
      expect(asOperator.status).toBe(200);
      expect(JSON.parse(asOperator.body)).toHaveProperty('yaml');
    });
  }, 60_000);

  it("refuse en 403 l'historique et le diff a un viewer", async () => {
    await withServer(39631, async (server) => {
      const viewer = await makeUser('viewer');
      const version = await asUser(
        server,
        viewer.token,
        'GET',
        '/api/workflows/rapport-hebdo/history/2026-01-01T00%3A00%3A00.000Z',
      );
      expect(version.status).toBe(403);
      const diff = await asUser(
        server,
        viewer.token,
        'GET',
        '/api/workflows/rapport-hebdo/history/2026-01-01T00%3A00%3A00.000Z/diff',
      );
      expect(diff.status).toBe(403);
    });
  }, 60_000);
});

describe('B3 — le CSP couvre frame-ancestors (default-src ne le fait pas)', () => {
  it("le CSP de la route avatar contient frame-ancestors 'none'", async () => {
    if (!(await createAgent('demo'))) return;

    await withServer(39640, async (server) => {
      const admin = await makeUser('admin');
      const regenerated = await asUser(server, admin.token, 'POST', '/api/admin/avatar', {
        agent: 'demo',
      });
      expect(regenerated.status).toBe(200);

      const viewer = await makeUser('viewer');
      const response = await raw(server.port, '/api/agents/demo/avatar', 'GET', {
        host: `127.0.0.1:${String(server.port)}`,
        'x-aziz-token': viewer.token,
      });
      expect(response.status).toBe(200);
      const csp = response.headers['content-security-policy'];
      expect(csp).toBeDefined();
      expect(csp).toContain("frame-ancestors 'none'");
    });
  }, 60_000);
});
