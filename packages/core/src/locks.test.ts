/**
 * Le module de verrous, éprouvé contre de VRAIS processus.
 *
 * Rien n'est simulé ici : la concurrence est prouvée par deux processus
 * enfants réels qui courent le même verrou, l'orphelin par un enfant réel tué
 * puis un enregistrement réécrit à la main avec une heure de démarrage fausse
 * (ce qu'un pid réattribué produit), et le refus de lien symbolique par un vrai
 * lien vers un vrai fichier leurre dont on vérifie qu'il n'a pas bougé.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  acquireLock,
  LOCK_FORMAT_VERSION,
  LockHeldError,
  processAlive,
  processStartedAt,
  readLock,
  releaseLock,
  withLock,
  writeLock,
  type LockRecord,
} from './locks.js';

let dir: string;
let lockPath: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-locks-'));
  lockPath = join(dir, 'thing.lock');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Lance un vrai enfant node qui reste en vie jusqu'à ce qu'on le tue. */
function spawnSleeper(): { pid: number; kill: () => void; exited: Promise<void> } {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
    stdio: 'ignore',
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  if (child.pid === undefined) throw new Error('impossible de lancer un enfant reel');
  return { pid: child.pid, kill: () => child.kill('SIGKILL'), exited };
}

async function readRecord(path: string): Promise<LockRecord> {
  return JSON.parse(await readFile(path, 'utf8')) as LockRecord;
}

describe('processStartedAt', () => {
  it("rapporte l'heure de demarrage du process courant, coherente avec son uptime", async () => {
    const startedAt = await processStartedAt(process.pid);
    expect(startedAt).not.toBeNull();
    // `process.uptime()` mesure la même chose par un autre chemin (la boucle
    // d'événements, pas le noyau) : les deux doivent tomber à la seconde près,
    // au décalage de démarrage du runtime près.
    const expected = Date.now() - process.uptime() * 1000;
    expect(Math.abs(Date.parse(startedAt as string) - expected)).toBeLessThan(5000);
  });

  it("rapporte l'heure de demarrage d'un enfant reel, et null une fois qu'il est mort", async () => {
    const child = spawnSleeper();
    const before = Date.now();
    const startedAt = await processStartedAt(child.pid);
    expect(startedAt).not.toBeNull();
    expect(Math.abs(Date.parse(startedAt as string) - before)).toBeLessThan(5000);

    child.kill();
    await child.exited;
    expect(await processStartedAt(child.pid)).toBeNull();
  });

  it('rend null pour un pid absurde', async () => {
    expect(await processStartedAt(0)).toBeNull();
    expect(await processStartedAt(-1)).toBeNull();
  });
});

describe('acquireLock / releaseLock', () => {
  it('ecrit le format JSON version 1, avec pid, heure de demarrage et jeton', async () => {
    const lock = await acquireLock(lockPath);
    const record = await readRecord(lockPath);
    expect(record.version).toBe(LOCK_FORMAT_VERSION);
    expect(record.pid).toBe(process.pid);
    expect(record.token).toBe(lock.token);
    expect(record.startedAt).toBe(await processStartedAt(process.pid));

    const state = await readLock(lockPath);
    expect(state?.alive).toBe(true);
    expect(state?.legacy).toBe(false);
  });

  it('refuse un second preneur tant que le premier est vivant', async () => {
    await acquireLock(lockPath);
    await expect(acquireLock(lockPath)).rejects.toThrow(LockHeldError);
    await expect(acquireLock(lockPath)).rejects.toMatchObject({ pid: process.pid });
  });

  it("reclame le verrou d'un detenteur mort", async () => {
    const child = spawnSleeper();
    await writeLock(lockPath, child.pid);
    await expect(acquireLock(lockPath)).rejects.toThrow(LockHeldError);

    child.kill();
    await child.exited;

    const lock = await acquireLock(lockPath);
    expect((await readRecord(lockPath)).pid).toBe(process.pid);
    expect(await lock.release()).toBeUndefined();
  });

  it("reclame le verrou d'un pid REATTRIBUE (meme pid, autre heure de demarrage)", async () => {
    // Le trou que `kill(pid, 0)` seul laissait ouvert : le pid existe, mais ce
    // n'est plus le même processus. Reproduit en écrivant l'heure de démarrage
    // d'un enfant mort sous le pid — bien vivant — du process de test.
    const child = spawnSleeper();
    const deadStartedAt = await processStartedAt(child.pid);
    child.kill();
    await child.exited;

    expect(processAlive(process.pid)).toBe(true);
    await writeFile(
      lockPath,
      `${JSON.stringify({
        version: LOCK_FORMAT_VERSION,
        pid: process.pid,
        startedAt: new Date(Date.parse(deadStartedAt as string) - 3600_000).toISOString(),
        token: 'jeton-du-mort',
      })}\n`,
      { mode: 0o600 },
    );

    const state = await readLock(lockPath);
    expect(state?.alive).toBe(false);

    const lock = await acquireLock(lockPath);
    expect((await readRecord(lockPath)).token).toBe(lock.token);
  });

  it("n'efface rien quand le jeton ne correspond pas", async () => {
    const lock = await acquireLock(lockPath);
    expect(await releaseLock(lockPath, 'un-jeton-etranger')).toBe(false);
    expect(await readLock(lockPath)).not.toBeNull();
    expect(await releaseLock(lockPath, lock.token)).toBe(true);
    expect(await readLock(lockPath)).toBeNull();
  });

  it('echoue en ELOOP sur un lien symbolique et laisse le leurre intact (M15)', async () => {
    const decoy = join(dir, 'decoy.txt');
    await writeFile(decoy, 'intact\n', 'utf8');
    await symlink(decoy, lockPath);

    await expect(acquireLock(lockPath)).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(writeLock(lockPath, process.pid)).rejects.toMatchObject({ code: 'ELOOP' });
    expect(await readFile(decoy, 'utf8')).toBe('intact\n');
  });

  it('withLock relache le verrou meme quand le corps echoue', async () => {
    await expect(withLock(lockPath, () => Promise.reject(new Error('boum')))).rejects.toThrow(
      'boum',
    );
    expect(await readLock(lockPath)).toBeNull();
    // Et le verrou est reprenable tout de suite.
    await withLock(lockPath, () => Promise.resolve('ok'));
  });
});

describe('balayage des temporaires', () => {
  /**
   * Le nom qu'un temporaire porte : `<verrou>.<new|orphan>.<pid>-<secondes
   * epoch du démarrage>.<uuid>`. Il est écrit à la main ici, comme
   * l'enregistrement du verrou l'est plus haut : ces deux formats SONT le
   * contrat, et un test qui les reconstruirait par le code testé ne prouverait
   * rien de leur stabilité.
   */
  function temporaryName(kind: 'new' | 'orphan', pid: number, startedAt: string | null): string {
    const started = startedAt === null ? 'x' : String(Math.round(Date.parse(startedAt) / 1000));
    return `${lockPath}.${kind}.${String(pid)}-${started}.${randomUUID()}`;
  }

  it("efface les temporaires de SON verrou dont le fabricant est mort, et garde ceux d'un vivant", async () => {
    // Un vrai enfant, sa vraie heure de démarrage, puis sa vraie mort.
    const child = spawnSleeper();
    const deadStartedAt = await processStartedAt(child.pid);
    child.kill();
    await child.exited;
    const liveStartedAt = await processStartedAt(process.pid);

    const staleNew = temporaryName('new', child.pid, deadStartedAt);
    const staleOrphan = temporaryName('orphan', child.pid, deadStartedAt);
    const liveNew = temporaryName('new', process.pid, liveStartedAt);
    // Le temporaire d'un AUTRE verrou du même répertoire : jamais balayé, même
    // si son fabricant est mort — un temporaire appartient à son verrou.
    const neighbour = join(dir, `autre.lock.new.${String(child.pid)}-0.${randomUUID()}`);
    for (const path of [staleNew, staleOrphan, liveNew, neighbour]) {
      await writeFile(path, 'debris\n', { mode: 0o600 });
    }

    const lock = await acquireLock(lockPath);
    try {
      expect(existsSync(staleNew)).toBe(false);
      expect(existsSync(staleOrphan)).toBe(false);
      expect(existsSync(liveNew)).toBe(true);
      expect(existsSync(neighbour)).toBe(true);
    } finally {
      await lock.release();
      await rm(liveNew, { force: true });
    }
  });

  it("efface le temporaire d'un pid REATTRIBUE : le pid vit, l'heure de demarrage ne correspond pas", async () => {
    // La même preuve que pour le verrou lui-même, et c'est le point : un
    // temporaire jugé sur son seul pid ne serait jamais balayé une fois son
    // numéro resservi.
    const liveStartedAt = await processStartedAt(process.pid);
    expect(liveStartedAt).not.toBeNull();
    const reassigned = temporaryName(
      'new',
      process.pid,
      new Date(Date.parse(liveStartedAt as string) - 3600_000).toISOString(),
    );
    await writeFile(reassigned, 'debris\n', { mode: 0o600 });

    const lock = await acquireLock(lockPath);
    try {
      expect(existsSync(reassigned)).toBe(false);
    } finally {
      await lock.release();
    }
  });
});

describe('lecture du format herite (entier nu)', () => {
  it('lit un entier nu comme { pid, startedAt: null } et le signale', async () => {
    await writeFile(lockPath, `${String(process.pid)}\n`, { mode: 0o600 });
    const state = await readLock(lockPath);
    expect(state).toMatchObject({
      alive: true,
      legacy: true,
      record: { pid: process.pid, startedAt: null, token: '' },
    });
  });

  it('un entier nu dont le pid est mort est un orphelin, reclame comme les autres', async () => {
    const child = spawnSleeper();
    child.kill();
    await child.exited;
    await writeFile(lockPath, `${String(child.pid)}\n`, { mode: 0o600 });
    expect((await readLock(lockPath))?.alive).toBe(false);

    await acquireLock(lockPath);
    const record = await readRecord(lockPath);
    expect(record.pid).toBe(process.pid);
    expect(record.startedAt).not.toBeNull();
  });

  it("n'ecrit jamais l'ancien format, meme apres l'avoir lu", async () => {
    await writeFile(lockPath, `${String(process.pid)}\n`, { mode: 0o600 });
    await releaseLock(lockPath, ''); // jeton vide : jamais proprietaire
    expect(await readLock(lockPath)).not.toBeNull();
    await rm(lockPath, { force: true });
    await acquireLock(lockPath);
    expect((await readFile(lockPath, 'utf8')).trim().startsWith('{')).toBe(true);
  });

  it('un contenu illisible est traite comme un orphelin, pas comme un detenteur', async () => {
    await writeFile(lockPath, 'ni entier ni json\n', { mode: 0o600 });
    expect(await readLock(lockPath)).toBeNull();
    const lock = await acquireLock(lockPath);
    expect((await readRecord(lockPath)).token).toBe(lock.token);
  });
});

describe('concurrence entre processus reels', () => {
  /**
   * Deux enfants node réels prennent le même verrou en même temps, vingt fois
   * de suite. Un seul doit gagner à chaque itération — c'est la seule preuve
   * qui vaille pour une exclusion mutuelle INTER-PROCESSUS, qu'aucun test
   * mono-processus ne peut produire (une promesse concurrente dans le même
   * processus ne franchit jamais le `O_EXCL` du noyau de la même façon).
   *
   * Les enfants chargent le module COMPILÉ (`dist/locks.js`) : un process node
   * nu n'a pas le transpileur de vitest. Le paquet est donc bâti d'abord, pour
   * que la course porte sur le code de cette branche et non sur un `dist`
   * périmé.
   *
   * La barrière de départ est stdin : chaque enfant s'arme, dit `pret` sur
   * stdout, puis attend un octet. Le parent n'écrit les deux octets que
   * lorsque les deux sont armés, ce qui met les deux publications dans la même
   * poignée de microsecondes — sans attente active.
   *
   * Le gagnant ne sort PAS tout de suite : il annonce son verdict et attend un
   * second octet. C'est nécessaire, et instructif — la première version du test
   * le faisait sortir aussitôt, et les deux enfants gagnaient : un détenteur
   * mort rend son verrou orphelin, donc le perdant le réclamait à bon droit. Le
   * verrou n'est une exclusion mutuelle que TANT QUE son détenteur vit, ce qui
   * est exactement le contrat de ce module.
   */
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const compiledLocks = join(repoRoot, 'packages', 'core', 'dist', 'locks.js');

  beforeAll(() => {
    execFileSync('pnpm', ['--filter', '@aziz/core', 'build'], { cwd: repoRoot, stdio: 'inherit' });
    if (!existsSync(compiledLocks)) {
      throw new Error(`build attendu en ${compiledLocks}`);
    }
  }, 180_000);

  it('exactement un des deux preneurs concurrents gagne, sur 20 iterations', async () => {
    const script = join(dir, 'racer.mjs');
    await writeFile(
      script,
      [
        `import { acquireLock, LockHeldError } from ${JSON.stringify(pathToFileURL(compiledLocks).href)};`,
        'const lockPath = process.argv[2];',
        'const nextByte = () => new Promise((resolve) => process.stdin.once("data", resolve));',
        'process.stdout.write("pret\\n");',
        'await nextByte();',
        'let verdict;',
        'try {',
        '  await acquireLock(lockPath);',
        '  verdict = "gagne";',
        '} catch (error) {',
        '  verdict = error instanceof LockHeldError ? "tenu" : "erreur:" + String(error);',
        '}',
        'process.stdout.write(verdict + "\\n");',
        'await nextByte();',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );

    /** La prochaine ligne complète de `stdout`, une par une. */
    function lineReader(child: ReturnType<typeof spawn>): () => Promise<string> {
      const lines: string[] = [];
      const waiters: ((line: string) => void)[] = [];
      let buffer = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const waiter = waiters.shift();
          if (waiter === undefined) lines.push(line);
          else waiter(line);
        }
      });
      return () => {
        const ready = lines.shift();
        if (ready !== undefined) return Promise.resolve(ready);
        return new Promise<string>((resolve) => waiters.push(resolve));
      };
    }

    for (let iteration = 0; iteration < 20; iteration += 1) {
      const target = join(dir, `race-${String(iteration)}.lock`);
      const children = [0, 1].map(() =>
        spawn(process.execPath, [script, target], { stdio: ['pipe', 'pipe', 'inherit'] }),
      );
      const nextLine = children.map((child) => lineReader(child));
      const exited = children.map(
        (child) => new Promise<void>((resolve) => child.once('exit', () => resolve())),
      );

      expect(await Promise.all(nextLine.map((next) => next()))).toEqual(['pret', 'pret']);
      for (const child of children) child.stdin?.write('\n');

      const verdicts = await Promise.all(nextLine.map((next) => next()));
      for (const child of children) child.stdin?.write('\n');
      await Promise.all(exited);

      expect(verdicts.slice().sort(), `iteration ${String(iteration)}`).toEqual(['gagne', 'tenu']);
    }
  }, 180_000);
});

describe('writeLock', () => {
  it("declare le verrou d'un AUTRE pid, avec l'heure de demarrage de ce pid", async () => {
    const child = spawnSleeper();
    const lock = await writeLock(lockPath, child.pid);
    const record = await readRecord(lockPath);
    expect(record.pid).toBe(child.pid);
    expect(record.startedAt).toBe(await processStartedAt(child.pid));
    expect(record.token).toBe(lock.token);
    expect((await readLock(lockPath))?.alive).toBe(true);

    child.kill();
    await child.exited;
    expect((await readLock(lockPath))?.alive).toBe(false);
  });

  it("remplace un verrou existant, et l'ancien jeton ne peut plus rien effacer", async () => {
    const first = await writeLock(lockPath, process.pid);
    const second = await writeLock(lockPath, process.pid);
    expect(await releaseLock(lockPath, first.token)).toBe(false);
    expect(await releaseLock(lockPath, second.token)).toBe(true);
  });
});
