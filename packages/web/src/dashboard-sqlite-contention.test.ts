/**
 * Le dashboard sous un VRAI écrivain concurrent (lot « robustesse » §1).
 *
 * RIEN N'EST SIMULÉ. Un vrai `$AZIZ_HOME`, une vraie `company.sqlite` écrite
 * par la vraie classe `Company`, un vrai `DashboardServer` sur un vrai port, et
 * un VRAI processus enfant `node` — pas un thread, pas un `vi.mock` : la
 * contention SQLite est inter-processus, un faux verrou ne prouverait rien.
 *
 * CE QUE LA MESURE A MONTRÉ, ET CE QU'ELLE A DÉMENTI. L'hypothèse de départ
 * était « les bases ne sont pas en WAL, donc un lecteur attend l'écrivain ».
 * Elle est fausse, deux fois : les bases live SONT en WAL (leurs `-wal`/`-shm`
 * sont sur disque), et un lecteur WAL n'attend PAS une transaction d'écriture
 * — mesuré à 1,1 ms pendant qu'un autre processus tenait une `BEGIN IMMEDIATE`
 * de 4 s. Le premier test ci-dessous fige exactement cette hypothèse, pour que
 * personne n'ait à la re-tester à la main.
 *
 * Ce qui bloque réellement, c'est un verrou EXCLUSIF (réinitialisation du WAL,
 * bascule de `journal_mode`, `locking_mode = EXCLUSIVE`) : mesuré à 3001 ms
 * d'attente pour une lecture ordinaire. Et comme `node:sqlite` est SYNCHRONE,
 * cette attente n'est pas celle d'une requête : c'est la boucle d'événements
 * entière qui s'arrête, `/api/me` compris — qui ne touche aucune base. Avec le
 * `busy_timeout` de 5 s des écrivains, cela donnait les 5,4 s puis 0,08 s
 * observés en production. Le second test tient un tel verrou et vérifie le
 * plafond.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DashboardServer } from './dashboard-server.js';

// Même budget que `packages/cli/src/cli.test.ts` : ce fichier `spawn` de vrais
// processus et tient de vrais verrous de plusieurs secondes.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-web-contention-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

interface Timed {
  status: number;
  ms: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Une vraie requête HTTP, chronométrée de bout en bout. */
function timedGet(server: DashboardServer, path: string): Promise<Timed> {
  const sep = path.includes('?') ? '&' : '?';
  const started = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: '127.0.0.1',
        port: server.port,
        path: `${path}${sep}token=${server.token}`,
        method: 'GET',
        headers: { host: `127.0.0.1:${String(server.port)}` },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            ms: Number(process.hrtime.bigint() - started) / 1e6,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Une vraie `company.sqlite`, écrite par la vraie `Company`. */
async function seedCompany(): Promise<string> {
  const dbPath = join(azizHome, 'company.sqlite');
  const journal = FileEventJournal.create({
    filePath: join(azizHome, 'company-audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  const company = new Company({ dbPath, journal });
  try {
    await company.recordSpend({ name: 'aziz', kind: 'human' }, 'leo', 1.5);
  } finally {
    company.close();
  }
  return dbPath;
}

/**
 * Un VRAI processus enfant qui ouvre `company.sqlite` en écriture et tient un
 * verrou pendant `holdMs`, puis valide et sort. Résout quand l'enfant a
 * confirmé (sur stdout) que le verrou est pris — attendre une durée arbitraire
 * à la place rendrait le test dépendant de la vitesse de démarrage de node.
 */
async function startWriter(
  dbPath: string,
  holdMs: number,
  mode: 'transaction' | 'exclusive',
): Promise<ChildProcess> {
  const scriptPath = join(azizHome, `writer-${mode}.mjs`);
  await writeFile(
    scriptPath,
    [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.argv[2]);',
      "db.exec('PRAGMA busy_timeout = 5000');",
      // `locking_mode = EXCLUSIVE` est ce que SQLite prend lui-même pour
      // réinitialiser un WAL ou changer de `journal_mode` ; le demander
      // explicitement rend le même verrou reproductible à la milliseconde.
      mode === 'exclusive' ? "db.exec('PRAGMA locking_mode = EXCLUSIVE');" : '',
      "db.exec('BEGIN IMMEDIATE');",
      "db.prepare('INSERT INTO spend (agent, ts, usd) VALUES (?, ?, ?)')",
      "  .run('leo', new Date().toISOString(), 0.01);",
      "process.stdout.write('LOCKED\\n');",
      // Attente SYNCHRONE : l'enfant doit garder le verrou, donc il ne doit
      // surtout pas rendre la main à sa propre boucle d'événements.
      'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]));',
      "db.exec('COMMIT');",
      'db.close();',
    ].join('\n'),
    'utf8',
  );

  const child = spawn(process.execPath, [scriptPath, dbPath, String(holdMs)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    let seen = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      seen += chunk.toString('utf8');
      if (seen.includes('LOCKED')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      reject(new Error(`l'ecrivain est sorti avant de prendre le verrou (code ${String(code)})`));
    });
  });
  return child;
}

function stopWriter(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('exit', () => resolve());
    child.kill('SIGKILL');
  });
}

describe('lot robustesse §1 — le dashboard face a un vrai ecrivain concurrent', () => {
  it('en WAL, une transaction d’ecriture longue ne ralentit PAS les lectures (l’hypothese « il manque WAL » est fausse)', async () => {
    const dbPath = await seedCompany();
    const server = new DashboardServer({ azizHome, port: 39980 });
    await server.start();
    const writer = await startWriter(dbPath, 3_000, 'transaction');
    try {
      const me = await timedGet(server, '/api/me');
      const costs = await timedGet(server, '/api/costs');

      expect(me.status).toBe(200);
      // Une transaction d'ecriture en WAL ne prend aucun verrou qui gene un
      // lecteur : la lecture passe, et elle voit les lignes deja validees.
      expect(costs.status).toBe(200);
      expect(me.ms).toBeLessThan(300);
      expect(costs.ms).toBeLessThan(1_000);
    } finally {
      await stopWriter(writer);
      await server.stop();
    }
  });

  it('sous verrou EXCLUSIF, /api/me ET /api/costs repondent sous 300 ms : le worker attend, le serveur non', async () => {
    const dbPath = await seedCompany();
    const server = new DashboardServer({ azizHome, port: 39981 });
    await server.start();
    // 3 s, c'est-a-dire douze fois ce qu'une lecture s'autorise d'attendre
    // (250 ms) : le point a prouver est que le serveur rend la main BIEN avant
    // la fin du verrou, et qu'il continue de servir pendant ce temps.
    const writer = await startWriter(dbPath, 3_000, 'exclusive');
    try {
      // Les deux EN MEME TEMPS, et c'est ce qui a change. Les mesurer l'une
      // apres l'autre ne prouvait rien : `/api/me` etait rapide parce que
      // `/api/costs` avait deja fini de geler la boucle. Ici `/api/me` est
      // servie PENDANT que la lecture de `/api/costs` est en vol -- ce qui
      // n'etait tout simplement pas possible quand `node:sqlite` bloquait le
      // seul fil du serveur.
      const [costs, me] = await Promise.all([
        timedGet(server, '/api/costs'),
        timedGet(server, '/api/me'),
      ]);

      // Le plafond, qui est TOUT le sujet : avec les 5 s de `busy_timeout`
      // d'un ecrivain, cette meme requete gelait le serveur 5 s ; avec les
      // 250 ms de l'ancien lecteur, elle le gelait 250 ms.
      expect(me.status).toBe(200);
      expect(me.ms).toBeLessThan(300);
      expect(costs.ms).toBeLessThan(300);
      expect([200, 503]).toContain(costs.status);
      if (costs.status === 503) {
        expect(costs.headers['retry-after']).toBeDefined();
        const body = JSON.parse(costs.body) as { retryAfterMs?: number };
        expect(typeof body.retryAfterMs).toBe('number');
        expect(body.retryAfterMs).toBeGreaterThan(0);
      }
    } finally {
      await stopWriter(writer);
      await server.stop();
    }
  });

  it('une fois le verrou rendu, /api/costs sert de nouveau les vraies donnees', async () => {
    // Le corollaire du test precedent : le 503 dit « occupee, redemande », et
    // il faut donc qu'un « redemande » aboutisse. Sans ce cas, un ReadStore qui
    // repondrait 503 pour toujours passerait le test ci-dessus.
    const dbPath = await seedCompany();
    const server = new DashboardServer({ azizHome, port: 39982 });
    await server.start();
    const writer = await startWriter(dbPath, 1_000, 'exclusive');
    try {
      await timedGet(server, '/api/costs');
      await stopWriter(writer);

      // Le verrou est rendu ; la lecture suivante doit passer. Boucle bornee
      // sur un VRAI signal (un 200), jamais un delai devine : l'ecrivain vient
      // d'etre tue, et SQLite peut avoir un journal a reprendre.
      const deadline = Date.now() + 10_000;
      let last = await timedGet(server, '/api/costs');
      while (last.status !== 200 && Date.now() < deadline) {
        last = await timedGet(server, '/api/costs');
      }
      expect(last.status).toBe(200);
      const body = JSON.parse(last.body) as { available: boolean; grandTotalUsd: number };
      expect(body.available).toBe(true);
      expect(body.grandTotalUsd).toBeGreaterThan(0);
    } finally {
      await stopWriter(writer);
      await server.stop();
    }
  });
});
