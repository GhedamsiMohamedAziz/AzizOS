/**
 * Real tests: real agent (real age key via `ssh-keygen`), real concurrent
 * `deployLocal` calls, real spawned `agent-host` processes killed for real.
 * No mocks.
 *
 * Covers incident 2026-09-07, course 1: two concurrent deployers (e.g. a
 * human's `aziz deploy` overlapping `aziz watch`'s tick) raced between
 * `deployLocal`'s liveness check and its spawn, both believing the agent had
 * no live host, and each spawned one -- two writers on the same HMAC-chained
 * journal. The fix is a per-agent, cross-process lockdir (`state/deploy.lock`)
 * held for the whole check-spawn-pidfile sequence.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import {
  LOCK_FORMAT_VERSION,
  processStartedAt,
  readLock,
  writeLock,
  type HeldLock,
} from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { buildProgram } from '../main.js';
import {
  acquireDeployLock,
  DeployInProgressError,
  deployLocal,
  openGuarded,
  stopAgentHost,
} from './deploy.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let azizHome: string;
const spawnedPids: number[] = [];

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-deploy-race-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  for (const pid of spawnedPids.splice(0)) {
    if (processAlive(pid)) {
      process.kill(pid, 'SIGKILL');
      await waitFor(() => Promise.resolve(!processAlive(pid)), 5000);
    }
  }
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

async function createAgent(name: string): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not on PATH');
    return false;
  }
  await run([
    'agent',
    'create',
    name,
    '--role',
    'senior-engineer',
    '--first-name',
    'Leo',
    '--email',
    `${name}@example.com`,
  ]);
  return true;
}

describe('deployLocal: concurrent deploy race (course 1)', () => {
  it.skipIf(!claudeAvailable())(
    'two concurrent deploys on the same agent produce exactly one live host',
    async () => {
      if (!(await createAgent('racer'))) return;
      const paths = agentPaths(azizHome, 'racer');

      const results = await Promise.allSettled([
        deployLocal(azizHome, 'racer'),
        deployLocal(azizHome, 'racer'),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // The lockdir serializes both attempts: at most one may actually
      // spawn a host. The other either fails fast on the lock
      // (DeployInProgressError) or, if it acquired the lock only after the
      // first had already finished and released it, fails the ordinary
      // "already alive" liveness guard -- either way it never spawns a
      // second host.
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      const rejection = rejected[0] as PromiseRejectedResult;
      expect(rejection.reason).toBeInstanceOf(Error);
      if (rejection.reason instanceof DeployInProgressError) {
        expect(rejection.reason.message).toMatch(/deploiement.*deja en cours/);
      } else {
        expect((rejection.reason as Error).message).toMatch(/deja un hote actif/);
      }

      const winner = (fulfilled[0] as PromiseFulfilledResult<{ pid: number | undefined }>).value;
      expect(winner.pid).toBeDefined();
      if (winner.pid !== undefined) spawnedPids.push(winner.pid);

      // Exactly one `host.started` in the agent's OWN journal -- not two.
      const startedCount = await waitFor(async () => {
        const raw = await readFile(paths.journal, 'utf8').catch(() => '');
        return (raw.match(/"host\.started"/g) ?? []).length >= 1;
      }, 30_000);
      expect(startedCount).toBe(true);
      const raw = await readFile(paths.journal, 'utf8');
      expect((raw.match(/"host\.started"/g) ?? []).length).toBe(1);

      // The lockdir itself is released once both attempts have settled.
      const lockGone = await stat(paths.deployLock).then(
        () => false,
        () => true,
      );
      expect(lockGone).toBe(true);
    },
    120_000,
  );
});

describe('deployLocal: Slack-less agent runs in idle mode', () => {
  it.skipIf(!claudeAvailable())(
    'a host without Slack tokens stays alive and writes its heartbeat',
    async () => {
      if (!(await createAgent('idler'))) return;
      const paths = agentPaths(azizHome, 'idler');

      const result = await deployLocal(azizHome, 'idler');
      expect(result.pid).toBeDefined();
      if (result.pid === undefined) return;
      spawnedPids.push(result.pid);

      // Without AZIZ_IDLE the stdin loop reads EOF from /dev/null and the
      // host exits within milliseconds; idle mode instead writes the
      // heartbeat immediately and keeps the process alive on its timer.
      const heartbeat = join(paths.stateDir, 'heartbeat');
      const wroteHeartbeat = await waitFor(
        () =>
          stat(heartbeat).then(
            () => true,
            () => false,
          ),
        20_000,
      );
      expect(wroteHeartbeat).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      expect(processAlive(result.pid)).toBe(true);
    },
    60_000,
  );
});

describe('deployLocal: company wiring (AZIZ_HOME reaches the host)', () => {
  it.skipIf(!claudeAvailable())(
    'passes AZIZ_HOME explicitly so the spawned host opens the shared company.sqlite',
    async () => {
      if (!(await createAgent('wired'))) return;

      // The regression this guards against only shows when the deployer's own
      // environment does NOT carry AZIZ_HOME (the incident case: a shell where
      // resolveAzizHome falls back to ~/.aziz but nothing exports the
      // variable). deployLocal must pass it to the child EXPLICITLY.
      delete process.env.AZIZ_HOME;
      const result = await deployLocal(azizHome, 'wired');
      expect(result.pid).toBeDefined();
      if (result.pid !== undefined) spawnedPids.push(result.pid);

      // The host's main() opens Company({dbPath: $AZIZ_HOME/company.sqlite})
      // at startup when AZIZ_HOME is set -- the file appearing IS the proof
      // the variable reached the child.
      const companyDb = join(azizHome, 'company.sqlite');
      const appeared = await waitFor(
        () =>
          stat(companyDb).then(
            () => true,
            () => false,
          ),
        30_000,
      );
      expect(appeared).toBe(true);
    },
    60_000,
  );
});

describe('deployLocal : verrou orphelin', () => {
  // Le verrou n'est plus un répertoire péremptoire à 60 s mais un fichier dont
  // le détenteur est prouvé (pid ET heure de démarrage). Ces deux tests
  // écrivaient donc un `mkdir` + un `utimes` reculé ; ils écrivent maintenant
  // un vrai verrou nommant un vrai détenteur, mort dans un cas, vivant dans
  // l'autre. C'est le même scénario, dit dans les termes qui décident vraiment.

  it.skipIf(!claudeAvailable())(
    'reclame un deploy.lock dont le detenteur est mort, au lieu de se bloquer',
    async () => {
      if (!(await createAgent('orphan'))) return;
      const paths = agentPaths(azizHome, 'orphan');

      const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      await new Promise((resolve) => dead.once('exit', resolve));
      await writeLock(paths.deployLock, dead.pid ?? 999_999);

      const result = await deployLocal(azizHome, 'orphan');
      expect(result.pid).toBeDefined();
      if (result.pid !== undefined) spawnedPids.push(result.pid);

      const started = await waitFor(
        () =>
          stat(paths.hostPid).then(
            () => true,
            () => false,
          ),
        30_000,
      );
      expect(started).toBe(true);
    },
    60_000,
  );

  it('echoue en DeployInProgressError quand le detenteur est vivant', async () => {
    if (!(await createAgent('fresh-lock'))) return;
    const paths = agentPaths(azizHome, 'fresh-lock');

    // Ce process-ci est un détenteur bien vivant.
    const held = await writeLock(paths.deployLock, process.pid);

    await expect(deployLocal(azizHome, 'fresh-lock')).rejects.toThrow(DeployInProgressError);

    await held.release();
  });
});

describe('stopAgentHost : la mort est prouvee par le verrou, pas par le pid', () => {
  it('juge arrete un host.pid dont le startedAt ne correspond pas a son pid vivant', async () => {
    const paths = agentPaths(azizHome, 'reattribue');
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });

    // Un pid REATTRIBUE, sans truquer le systeme : le pid inscrit est celui du
    // process de test -- aussi vivant qu'un pid peut l'etre --, et l'heure de
    // demarrage est fausse. C'est exactement ce qu'un `aziz stop` voit quand
    // l'hote est mort et que son numero a resservi entre-temps.
    //
    // Ce test prouve DEUX choses d'un coup, et la seconde est la plus
    // importante : `stopAgentHost` ne leve pas `HostStillAliveError` sur un
    // hote mort (ce que faisait le dernier `kill(pid, 0)` du depot), et il
    // n'envoie pas de SIGTERM au processus qui porte ce numero -- ici le
    // worker vitest lui-meme, dont la survie jusqu'a l'assertion suivante EST
    // la preuve.
    const startedAt = await processStartedAt(process.pid);
    expect(startedAt).not.toBeNull();
    await writeFile(
      paths.hostPid,
      `${JSON.stringify({
        version: LOCK_FORMAT_VERSION,
        pid: process.pid,
        startedAt: new Date(Date.parse(startedAt as string) - 3600_000).toISOString(),
        token: 'jeton-du-mort',
      })}\n`,
      { mode: 0o600 },
    );

    const result = await stopAgentHost(azizHome, 'reattribue');
    expect(result).toMatchObject({ ok: true, pid: process.pid });
    expect(result.message).toContain('deja arrete');
    expect(processAlive(process.pid)).toBe(true);
  });

  it('ne rend la main qu une fois le detenteur signale vraiment mort', async () => {
    const paths = agentPaths(azizHome, 'vivant');
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });

    const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
      stdio: 'ignore',
    });
    const pid = child.pid;
    expect(pid).toBeDefined();
    spawnedPids.push(pid as number);
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await writeLock(paths.hostPid, pid as number);

    const result = await stopAgentHost(azizHome, 'vivant');
    expect(result).toMatchObject({ ok: true, pid });
    // `stop` a deja attendu : l'enfant est mort AVANT que la promesse ci-dessus
    // se resolve, ce qui est tout le contrat de cette fonction.
    expect(processAlive(pid as number)).toBe(false);
    await exited;
  }, 30_000);
});

describe('acquireDeployLock : reclamation concurrente (M11)', () => {
  it('exactement un des deux reclamants du meme verrou orphelin gagne, et son verrou survit', async () => {
    const paths = agentPaths(azizHome, 'toctou');
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });

    const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((resolve) => dead.once('exit', resolve));
    await writeLock(paths.deployLock, dead.pid ?? 999_999);

    const results = await Promise.allSettled([
      acquireDeployLock(paths, 'toctou'),
      acquireDeployLock(paths, 'toctou'),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(DeployInProgressError);

    // Le verrou frais du gagnant doit toujours être là -- l'ancien défaut avait
    // le `rm` du perdant qui l'effaçait sous ses pieds.
    const winner = (fulfilled[0] as PromiseFulfilledResult<HeldLock>).value;
    expect((await readLock(paths.deployLock))?.record.token).toBe(winner.token);

    await winner.release();
  });
});

describe('acquireDeployLock : permissions du verrou (B2)', () => {
  it('cree deploy.lock en mode 0600', async () => {
    const paths = agentPaths(azizHome, 'perm-check');
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });

    // C'est un FICHIER depuis le passage a `locks.ts`, plus un repertoire :
    // 0600 y dit ce que 0700 disait pour un repertoire.
    const lock = await acquireDeployLock(paths, 'perm-check');
    try {
      const mode = (await stat(paths.deployLock)).mode & 0o777;
      expect(mode).toBe(0o600);
    } finally {
      await lock.release();
    }
  });
});

describe('openGuarded: O_NOFOLLOW refuses to write through a symlink (M15)', () => {
  it('fails with ELOOP and leaves the symlinked-to file untouched', async () => {
    const decoy = join(azizHome, 'decoy.txt');
    await writeFile(decoy, 'original\n');
    const link = join(azizHome, 'host.pid');
    await symlink(decoy, link);

    await expect(openGuarded(link, fsConstants.O_TRUNC, 0o600)).rejects.toMatchObject({
      code: 'ELOOP',
    });

    expect(await readFile(decoy, 'utf8')).toBe('original\n');
  });
});
