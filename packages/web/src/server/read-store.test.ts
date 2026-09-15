/**
 * Le `ReadStore` contre une VRAIE `company.sqlite` et un VRAI écrivain
 * concurrent.
 *
 * Rien n'est simulé : la base est écrite par la vraie classe `Company`, le
 * verrou exclusif est tenu par un vrai processus enfant `node` (la contention
 * SQLite est inter-processus — un faux verrou ne prouverait rien), et le worker
 * est un vrai `worker_threads` Worker.
 *
 * `dashboard-sqlite-contention.test.ts` prouve la même chose vue du HTTP ;
 * ce fichier-ci prouve les contrats que le serveur ne montre pas : ce que rend
 * une lecture quand la base n'existe pas, et ce qui arrive quand la file borne
 * les lectures en vol.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DASHBOARD_READ_QUEUE_MAX,
  isReadOverloadError,
  ReadQueueFullError,
  ReadTimeoutError,
  ReadWorkerGoneError,
  WorkerReadStore,
} from './read-store.js';

// Ce fichier `spawn` de vrais processus et tient de vrais verrous de plusieurs
// secondes ; le budget par défaut de vitest décrit une autre suite que celle-ci.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let azizHome: string;
let store: WorkerReadStore | undefined;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-readstore-'));
});

afterEach(async () => {
  await store?.close();
  store = undefined;
  await rm(azizHome, { recursive: true, force: true });
});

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

/** Un vrai enfant qui prend un verrou EXCLUSIF et le garde `holdMs`. */
async function startExclusiveWriter(dbPath: string, holdMs: number): Promise<ChildProcess> {
  const scriptPath = join(azizHome, 'writer.mjs');
  await writeFile(
    scriptPath,
    [
      "import { DatabaseSync } from 'node:sqlite';",
      'const db = new DatabaseSync(process.argv[2]);',
      "db.exec('PRAGMA busy_timeout = 5000');",
      "db.exec('PRAGMA locking_mode = EXCLUSIVE');",
      "db.exec('BEGIN IMMEDIATE');",
      "db.prepare('INSERT INTO spend (agent, ts, usd) VALUES (?, ?, ?)')",
      "  .run('leo', new Date().toISOString(), 0.01);",
      "process.stdout.write('LOCKED\\n');",
      // Attente SYNCHRONE : l'enfant doit GARDER le verrou.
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
    child.once('exit', (code) =>
      reject(new Error(`l'ecrivain est sorti avant de prendre le verrou (${String(code)})`)),
    );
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

describe('WorkerReadStore', () => {
  it("rend « indisponible » -- pas une panne -- quand company.sqlite n'existe pas", async () => {
    store = new WorkerReadStore(azizHome);
    await store.ready();

    expect(await store.spend()).toEqual({ available: false, spend: [] });
    expect(await store.setupStatus()).toEqual({ available: false, firstTaskAssigned: false });
    expect(
      await store.companyOverview({
        openStatuses: ['todo'],
        includeCancelled: false,
        includeDone: false,
        doneLimit: 50,
      }),
    ).toMatchObject({ available: false, goals: [], projects: [], tasks: [] });
  });

  it('lit une vraie base ecrite par la vraie Company', async () => {
    await seedCompany();
    store = new WorkerReadStore(azizHome);
    await store.ready();

    const read = await store.spend();
    expect(read.available).toBe(true);
    expect(read.spend).toHaveLength(1);
    expect(read.spend[0]).toMatchObject({ agent: 'leo', usd: 1.5 });
  });

  it("n'ouvre AUCUN fichier de cote a cote d'une base au repos", async () => {
    // L'invariant que `read-worker.ts` defend : le dashboard ne doit pas
    // planter de `-wal`/`-shm` a cote d'une base dont il n'est pas
    // proprietaire. Une base au repos (l'ecrivain a ferme) n'a pas de `-wal`.
    const dbPath = await seedCompany();
    const { readdir } = await import('node:fs/promises');
    const before = (await readdir(azizHome)).filter((name) => name.startsWith('company.sqlite'));
    store = new WorkerReadStore(azizHome);
    await store.ready();
    await store.spend();
    const after = (await readdir(azizHome)).filter((name) => name.startsWith('company.sqlite'));
    expect(after.sort()).toEqual(before.sort());
    expect(dbPath.endsWith('company.sqlite')).toBe(true);
  });

  it('rend ReadTimeoutError -- et non un gel -- sous un verrou exclusif reel', async () => {
    const dbPath = await seedCompany();
    store = new WorkerReadStore(azizHome);
    await store.ready();
    const writer = await startExclusiveWriter(dbPath, 3_000);
    try {
      const started = Date.now();
      await expect(store.spend()).rejects.toBeInstanceOf(ReadTimeoutError);
      // Le point : la promesse a ete rejetee bien AVANT la fin du verrou. Le
      // worker, lui, attend toujours -- c'est ce qui permet a tout le reste du
      // serveur de continuer.
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      await stopWriter(writer);
    }
  });

  it('borne la file : au-dela du plafond, ReadQueueFullError plutot que la memoire', async () => {
    const dbPath = await seedCompany();
    store = new WorkerReadStore(azizHome);
    await store.ready();
    const writer = await startExclusiveWriter(dbPath, 3_000);
    try {
      // Le worker traite un message a la fois : sous le verrou, toutes ces
      // lectures restent en vol. Une de plus que le plafond doit etre refusee
      // TOUT DE SUITE, sans grossir la file.
      const inFlight = Array.from({ length: DASHBOARD_READ_QUEUE_MAX }, () =>
        store!.spend().catch((error: unknown) => error),
      );
      await expect(store.spend()).rejects.toBeInstanceOf(ReadQueueFullError);

      const settled = await Promise.all(inFlight);
      // Et celles qui etaient deja en vol expirent proprement, chacune la
      // sienne, sans qu'aucune ne reste pendante.
      expect(settled.every((value) => value instanceof ReadTimeoutError)).toBe(true);
    } finally {
      await stopWriter(writer);
    }
  });

  it('un vrai arret du fil perd les lectures en vol, le journalise, et la suivante lit le fil neuf', async () => {
    // Rien n'est simulé ici non plus : `restart()` termine VRAIMENT le fil.
    // C'est un arrêt externe, celui qu'un `worker_threads` subit quand il
    // meurt, et il emprunte exactement le chemin d'une mort accidentelle —
    // `'exit'`, rejet des lectures en vol, `readstore.worker.restarted`,
    // recréation. Il n'existe aucune porte dérobée pour le provoquer : le
    // worker n'accepte que les six lectures nommées, et une requête inconnue y
    // est une réponse d'erreur, pas un crash.
    await seedCompany();
    const restarted: { reason: string; pending: number }[] = [];
    store = new WorkerReadStore(azizHome, {
      onWorkerRestarted: (info) => restarted.push(info),
    });
    await store.ready();
    expect((await store.spend()).available).toBe(true);

    const inFlight = store.spend().catch((error: unknown) => error);
    await store.restart();

    const lost = await inFlight;
    expect(lost).toBeInstanceOf(ReadWorkerGoneError);
    // Une lecture perdue avec son fil est « redemande », pas « panne » : elle
    // sort en 503 comme l'expiration et la file pleine, et non en 500.
    expect(isReadOverloadError(lost)).toBe(true);
    expect(restarted).toHaveLength(1);
    expect(restarted[0]?.pending).toBe(1);

    const after = await store.spend();
    expect(after.available).toBe(true);
    expect(after.spend).toHaveLength(1);
  });

  it('close() est idempotent et rejette ce qui restait en vol', async () => {
    const dbPath = await seedCompany();
    store = new WorkerReadStore(azizHome);
    await store.ready();
    const writer = await startExclusiveWriter(dbPath, 2_000);
    try {
      const pending = store.spend().catch((error: unknown) => error);
      await store.close();
      await store.close();
      expect(await pending).toBeInstanceOf(Error);
      await expect(store.spend()).rejects.toThrow(/ferme/);
    } finally {
      await stopWriter(writer);
    }
  });
});
