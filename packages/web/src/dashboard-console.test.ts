/**
 * The agent Console (lot « Console temps réel »), against a REAL
 * `DashboardServer` on a real `$AZIZ_HOME`, with a real agent created by the
 * real CLI, real files on disk and a real SSE connection opened with
 * `http.request`. No mocks anywhere: what is asserted here is what an
 * operator's browser gets.
 *
 * What each block proves, and why it is worth a test:
 *
 *  - the tail on connect: an operator who opens the tab mid-session must see
 *    what already happened, not an empty pane waiting for the next line;
 *  - `Last-Event-ID`: a reconnect resumes, it does not replay — the failure
 *    mode of getting this wrong is a console that duplicates its whole
 *    scrollback every time a laptop wakes up;
 *  - the 403 for a `viewer`: the console is the only READ on this server that
 *    costs more than `viewer`, so the guard is the feature;
 *  - masking: three real credential shapes are written into a real `host.log`
 *    and must not come back out;
 *  - the connection bound: an SSE stream is a held socket, and the cap is what
 *    keeps a reload loop from accumulating them.
 */

import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAdminActions, buildProgram } from '@aziz/cli';
import { createDashboardUser } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

const AGENT = 'conso';

let azizHome: string;
let sshKeygenAvailable = false;

beforeAll(() => {
  try {
    execFileSync('which', ['ssh-keygen'], { stdio: 'ignore' });
    sshKeygenAvailable = true;
  } catch {
    sshKeygenAvailable = false;
  }
});

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-console-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Create the agent for real, through the real CLI. */
async function createAgent(): Promise<boolean> {
  if (!sshKeygenAvailable) return false;
  const program = buildProgram();
  const previous = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await program.parseAsync(
      [
        'agent',
        'create',
        AGENT,
        '--role',
        'senior-engineer',
        '--first-name',
        'Console',
        '--email',
        `${AGENT}@example.com`,
      ],
      { from: 'user' },
    );
  } finally {
    if (previous === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = previous;
  }
  return true;
}

async function makeUser(role: 'viewer' | 'operator'): Promise<string> {
  const created = await createDashboardUser(azizHome, { name: role, role, createdBy: 'root' });
  expect(created.ok).toBe(true);
  return created.token!;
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

function get(
  port: number,
  path: string,
  token: string,
): Promise<{ status: number; body: string; headers: NodeJS.Dict<string | string[]> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { host: `127.0.0.1:${String(port)}`, 'x-aziz-token': token },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** A live SSE connection, kept open, accumulating whatever the server pushes. */
interface Stream {
  status: number;
  contentType: string;
  /** Everything received so far. */
  text: () => string;
  /** The `id:` of the last event seen, i.e. what a browser would resend. */
  lastId: () => string | undefined;
  close: () => void;
  /** Resolve once `predicate` holds over the accumulated text, or throw. */
  waitFor: (predicate: (text: string) => boolean, label: string) => Promise<void>;
}

function openStream(
  port: number,
  path: string,
  token: string,
  lastEventId?: string,
): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      host: `127.0.0.1:${String(port)}`,
      'x-aziz-token': token,
      accept: 'text/event-stream',
    };
    if (lastEventId !== undefined) headers['last-event-id'] = lastEventId;

    const req = request(
      { hostname: '127.0.0.1', port, path, method: 'GET', headers, agent: false },
      (res: IncomingMessage) => {
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
        });
        res.on('error', () => undefined);
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          text: () => buffer,
          lastId: () => {
            const ids = [...buffer.matchAll(/^id: (.*)$/gm)].map((m) => m[1] ?? '');
            return ids[ids.length - 1];
          },
          close: () => {
            req.destroy();
            res.destroy();
          },
          waitFor: async (predicate, label) => {
            const deadline = Date.now() + 15_000;
            for (;;) {
              if (predicate(buffer)) return;
              if (Date.now() >= deadline) {
                throw new Error(`timeout en attendant ${label}. Reçu :\n${buffer}`);
              }
              await new Promise((r) => setTimeout(r, 100));
            }
          },
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Append lines to the agent's real `state/host.log`. */
async function appendHostLog(lines: string[]): Promise<void> {
  const paths = webAgentPaths(azizHome, AGENT);
  await mkdir(paths.stateDir, { recursive: true });
  await appendFile(join(paths.stateDir, 'host.log'), `${lines.join('\n')}\n`);
}

describe('console de l’agent', () => {
  it('sert le tail au raccordement puis les lignes ajoutées ensuite', async () => {
    if (!(await createAgent())) return;
    await appendHostLog(['ligne-historique-1', 'ligne-historique-2']);
    const token = await makeUser('operator');

    await withServer(47811, async (server) => {
      const stream = await openStream(
        server.port,
        `/api/agents/${AGENT}/console/stream?source=host`,
        token,
      );
      expect(stream.status).toBe(200);
      expect(stream.contentType).toContain('text/event-stream');

      // Le tail : ce qui était déjà sur le disque avant la connexion.
      await stream.waitFor((t) => t.includes('ligne-historique-2'), 'le tail au raccordement');
      expect(stream.text()).toContain('ligne-historique-1');

      // Et le direct : ce qui est écrit pendant que la connexion est ouverte.
      await appendHostLog(['ligne-en-direct']);
      await stream.waitFor((t) => t.includes('ligne-en-direct'), 'la ligne en direct');

      stream.close();
    });
  }, 40_000);

  it('reprend sur Last-Event-ID sans rejouer ce qui a déjà été envoyé', async () => {
    if (!(await createAgent())) return;
    await appendHostLog(['avant-coupure']);
    const token = await makeUser('operator');

    await withServer(47812, async (server) => {
      const first = await openStream(
        server.port,
        `/api/agents/${AGENT}/console/stream?source=host`,
        token,
      );
      await first.waitFor((t) => t.includes('avant-coupure'), 'la ligne initiale');
      const resumeId = first.lastId();
      expect(resumeId).toBeDefined();
      first.close();

      // Écrite pendant que personne n'écoute : c'est ce que la reprise doit
      // rattraper, et c'est la seule chose qu'elle doit envoyer.
      await appendHostLog(['pendant-coupure']);

      const second = await openStream(
        server.port,
        `/api/agents/${AGENT}/console/stream?source=host`,
        token,
        resumeId,
      );
      await second.waitFor((t) => t.includes('pendant-coupure'), 'la reprise');
      expect(second.text()).not.toContain('avant-coupure');
      second.close();
    });
  }, 40_000);

  it('refuse la console à un viewer (403) sur les trois routes', async () => {
    if (!(await createAgent())) return;
    const token = await makeUser('viewer');

    await withServer(47813, async (server) => {
      for (const path of [
        `/api/agents/${AGENT}/console`,
        `/api/agents/${AGENT}/console/stream`,
        `/api/agents/${AGENT}/console/export`,
      ]) {
        const res = await get(server.port, path, token);
        expect(res.status, `${path} doit être refusé à un viewer`).toBe(403);
      }
    });
  }, 40_000);

  it('masque une ligne de host.log contenant du matériel secret', async () => {
    if (!(await createAgent())) return;
    // Trois formes réelles de justificatif, écrites dans un vrai host.log.
    await appendHostLog([
      'token anthropic: sk-ant-oat01-AAAABBBBCCCCDDDDEEEEFFFF',
      'github: ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'slack: xoxb-1234567890-abcdefg',
      'ligne-anodine-visible',
    ]);
    const token = await makeUser('operator');

    await withServer(47814, async (server) => {
      const res = await get(
        server.port,
        `/api/agents/${AGENT}/console?source=host&limit=50`,
        token,
      );
      expect(res.status).toBe(200);
      // Aucun des trois justificatifs ne sort, sous aucune forme.
      expect(res.body).not.toContain('sk-ant-oat01-');
      expect(res.body).not.toContain('ghp_');
      expect(res.body).not.toContain('xoxb-');
      expect(res.body).toContain('matériel secret');
      // Et la ligne anodine, elle, passe : le masquage est par ligne.
      expect(res.body).toContain('ligne-anodine-visible');

      // L'export applique exactement le même filtre.
      const exported = await get(
        server.port,
        `/api/agents/${AGENT}/console/export?source=host`,
        token,
      );
      expect(exported.status).toBe(200);
      expect(exported.headers['content-type']).toContain('text/plain');
      expect(exported.body).not.toContain('ghp_');
      expect(exported.body).toContain('ligne-anodine-visible');
    });
  }, 40_000);

  it('lit les lignes de session écrites dans state/console/<id>.ndjson', async () => {
    if (!(await createAgent())) return;
    const paths = webAgentPaths(azizHome, AGENT);
    const consoleDir = join(paths.stateDir, 'console');
    await mkdir(consoleDir, { recursive: true });
    const sessionId = '11111111-2222-3333-4444-555555555555';
    await writeFile(
      join(consoleDir, `${sessionId}.ndjson`),
      [
        JSON.stringify({
          ts: new Date().toISOString(),
          kind: 'tool_use',
          tool: 'Bash',
          text: 'command=git status',
        }),
        JSON.stringify({ ts: new Date().toISOString(), kind: 'text', text: 'bonjour-console' }),
      ].join('\n') + '\n',
    );
    const token = await makeUser('operator');

    await withServer(47815, async (server) => {
      const res = await get(
        server.port,
        `/api/agents/${AGENT}/console?source=session&limit=50`,
        token,
      );
      expect(res.status).toBe(200);
      const page = JSON.parse(res.body) as {
        entries: { source: string; kind: string; tool?: string; sessionId?: string }[];
      };
      expect(page.entries.map((e) => e.kind)).toContain('tool_use');
      expect(page.entries.map((e) => e.kind)).toContain('text');
      expect(page.entries[0]?.source).toBe('session');
      expect(page.entries[0]?.sessionId).toBe(sessionId);
      expect(res.body).toContain('bonjour-console');
    });
  }, 40_000);

  it('borne le nombre de consoles ouvertes simultanément', async () => {
    if (!(await createAgent())) return;
    await appendHostLog(['presence']);
    // Dix principals distincts : la borne globale est ce qui est testé, pas la
    // règle « une connexion par principal », qui évincerait les précédentes.
    const tokens: string[] = [];
    for (let i = 0; i < 11; i++) {
      const created = await createDashboardUser(azizHome, {
        name: `op${String(i)}`,
        role: 'operator',
        createdBy: 'root',
      });
      expect(created.ok).toBe(true);
      tokens.push(created.token!);
    }

    await withServer(47816, async (server) => {
      const streams: Stream[] = [];
      try {
        for (let i = 0; i < 10; i++) {
          const stream = await openStream(
            server.port,
            `/api/agents/${AGENT}/console/stream?source=host`,
            tokens[i]!,
          );
          expect(stream.status).toBe(200);
          streams.push(stream);
        }
        // La onzième est refusée, et le dit.
        const refused = await get(
          server.port,
          `/api/agents/${AGENT}/console/stream?source=host`,
          tokens[10]!,
        );
        expect(refused.status).toBe(503);
        expect(refused.body).toContain('trop de consoles ouvertes');
      } finally {
        for (const stream of streams) stream.close();
      }
    });
  }, 60_000);

  it('ne coupe pas une ligne en deux quand la rafale dépasse la fenêtre de lecture', async () => {
    if (!(await createAgent())) return;
    // Une ligne avant le raccordement : le curseur du flux doit être posé sur
    // un host.log qui existe, sinon la rafale ci-dessous serait servie par le
    // chemin « tail au raccordement » et ne testerait pas la fenêtre glissante.
    await appendHostLog(['amorce']);
    const token = await makeUser('operator');

    await withServer(47818, async (server) => {
      const stream = await openStream(
        server.port,
        `/api/agents/${AGENT}/console/stream?source=host`,
        token,
      );
      expect(stream.status).toBe(200);
      await stream.waitFor((t) => t.includes('amorce'), 'le raccordement');

      // Plus d'un tour de fenêtre (256 Ko) écrit d'un coup entre deux
      // sondages : la fenêtre suivante s'ouvre AU MILIEU d'une ligne. Le
      // fragment de tête ne doit jamais être servi comme une ligne entière.
      const filler = Array.from(
        { length: 400 },
        (_, i) => `remplissage-${String(i)}-${'y'.repeat(900)}`,
      );
      await appendHostLog([...filler, 'derniere-ligne-entiere']);

      await stream.waitFor((t) => t.includes('derniere-ligne-entiere'), 'la dernière ligne');

      // CHAQUE ligne servie doit être une ligne entière du fichier. Filtrer
      // sur « celles qui contiennent remplissage- » ne prouverait rien : un
      // fragment coupé au milieu du bourrage est fait de « y » et ne contient
      // justement pas le marqueur. C'est donc l'inverse qui est vérifié —
      // aucune ligne servie n'est en dehors des trois formes attendues.
      const payloads = [...stream.text().matchAll(/^data: (.*)$/gm)].map((m) => m[1] ?? '');
      expect(payloads.length).toBeGreaterThan(0);
      for (const payload of payloads) {
        const entry = JSON.parse(payload) as { text: string };
        const whole =
          entry.text.startsWith('remplissage-') ||
          entry.text === 'amorce' ||
          entry.text === 'derniere-ligne-entiere';
        expect(whole, `ligne coupée en deux : ${JSON.stringify(entry.text.slice(0, 60))}`).toBe(
          true,
        );
      }
      stream.close();
    });
  }, 60_000);

  it('répond 404 sur un agent inconnu et 400 sur un nom invalide', async () => {
    if (!(await createAgent())) return;
    const token = await makeUser('operator');
    await withServer(47817, async (server) => {
      expect((await get(server.port, '/api/agents/absent/console', token)).status).toBe(404);
      expect((await get(server.port, '/api/agents/..%2Fetc/console', token)).status).toBe(400);
    });
  }, 40_000);
});
