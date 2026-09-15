/**
 * Real tests for `aziz upgrade`.
 *
 * NO MOCKS: a REAL git repository is created in a temp directory (`git init`,
 * two real commits, two real annotated tags), and `runUpgrade` drives real
 * `git` invocations against it -- fetch, checkout, rollback. The one thing
 * injected is the BUILD, and only so the failure path can be provoked
 * deliberately: running a genuine `pnpm install && pnpm build` inside a
 * throw-away clone would take minutes and would prove nothing this test is
 * about (whether a FAILED build rolls the repository back). The successful
 * path uses an injected build too, for the same reason -- what is under test
 * is the ORDER and the recovery, not pnpm.
 *
 * The fleet restart is injected for a third reason: this suite must never
 * SIGTERM a host on the operator's live machine.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pathExists } from '../home.js';
import {
  UpgradeRefusedError,
  isTreeDirty,
  runUpgrade,
  sortVersionTags,
  type UpgradeStep,
} from './upgrade.js';

const execFileAsync = promisify(execFile);

let repo: string;
let azizHome: string;
let outDir: string;

async function git(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd: repo,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'AZIZ Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'AZIZ Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'aziz-upgrade-repo-'));
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-upgrade-home-'));
  outDir = await mkdtemp(join(tmpdir(), 'aziz-upgrade-out-'));
  process.env.AZIZ_HOME = azizHome;

  // A real repository with a real history and two real version tags.
  await git(['init', '--initial-branch', 'main']);
  await writeFile(join(repo, 'VERSION'), '0.1.0\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'v0.1.0']);
  await git(['tag', 'v0.1.0']);
  await writeFile(join(repo, 'VERSION'), '0.2.0\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'v0.2.0']);
  await git(['tag', 'v0.2.0']);

  // A minimal but REAL home: enough for `createBackup` to have something to
  // archive, and for the migration registry to have something to inspect.
  await mkdir(join(azizHome, 'agents'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(azizHome, 'config.json'),
    `${JSON.stringify({ version: 1, createdAt: '2026-01-01T00:00:00.000Z' }, null, 2)}\n`,
    { mode: 0o600 },
  );
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(repo, { recursive: true, force: true });
  await rm(azizHome, { recursive: true, force: true });
  await rm(outDir, { recursive: true, force: true });
});

/** A build that succeeds and leaves a marker, so the test can see WHICH commit was built. */
function recordingBuild(built: string[]): (repoRoot: string) => Promise<void> {
  return async (repoRoot: string) => {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
    built.push(stdout.trim());
  };
}

/** No-op fleet restart: this suite must never signal a host on the real machine. */
function recordingRestart(steps: string[]): (home: string, plan: UpgradeStep[]) => Promise<void> {
  return (_home: string, plan: UpgradeStep[]) => {
    steps.push('restart');
    plan.push({ step: 'redemarrage (test)', detail: 'injecte' });
    return Promise.resolve();
  };
}

describe('tri des tags de version', () => {
  it('classe correctement, y compris a travers une dizaine', () => {
    expect(sortVersionTags(['v0.9.0', 'v0.10.0', 'v0.2.0', '1.0.0'])).toEqual([
      'v0.2.0',
      'v0.9.0',
      'v0.10.0',
      '1.0.0',
    ]);
  });
});

describe('aziz upgrade', () => {
  it('refuse un arbre git sale, sans rien sauvegarder', async () => {
    await writeFile(join(repo, 'sale.txt'), 'modification locale\n');
    expect(await isTreeDirty(repo)).toBe(true);

    await expect(
      runUpgrade({ azizHome, repoRoot: repo, backupOutDir: outDir, to: 'v0.2.0' }),
    ).rejects.toBeInstanceOf(UpgradeRefusedError);

    // Nothing was written: the refusal happens before the backup.
    expect(await pathExists(outDir)).toBe(true);
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(outDir)).length).toBe(0);
  });

  it('--dry-run imprime le plan et les migrations sans rien executer', async () => {
    const head = await git(['rev-parse', 'HEAD']);

    const result = await runUpgrade({
      azizHome,
      repoRoot: repo,
      backupOutDir: outDir,
      to: 'v0.1.0',
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.targetTag).toBe('v0.1.0');
    expect(result.plan.map((step) => step.step)).toContain('sauvegarde prealable');
    expect(result.migrations?.outcomes.length).toBeGreaterThan(0);

    // Neither the repository nor the home moved.
    expect(await git(['rev-parse', 'HEAD'])).toBe(head);
    const { readdir } = await import('node:fs/promises');
    expect((await readdir(outDir)).length).toBe(0);
    expect(await pathExists(join(azizHome, 'migrations.json'))).toBe(false);
  });

  it('sauvegarde, bascule sur le tag, migre et redemarre', async () => {
    const built: string[] = [];
    const restarts: string[] = [];
    const targetCommit = await git(['rev-list', '-n', '1', 'v0.1.0']);

    const result = await runUpgrade({
      azizHome,
      repoRoot: repo,
      backupOutDir: outDir,
      to: 'v0.1.0',
      runBuild: recordingBuild(built),
      restart: recordingRestart(restarts),
    });

    expect(result.ok).toBe(true);
    expect(result.backup).toBeDefined();
    expect(await pathExists(result.backup?.archivePath ?? '')).toBe(true);
    // The build really ran on the TARGET commit, once.
    expect(built).toEqual([targetCommit]);
    expect(restarts).toEqual(['restart']);
    // The repository really is on the target tag.
    expect(await git(['rev-parse', 'HEAD'])).toBe(targetCommit);
    // Migrations really were recorded.
    const ledger = JSON.parse(await readFile(join(azizHome, 'migrations.json'), 'utf8')) as {
      applied: unknown[];
    };
    expect(ledger.applied.length).toBeGreaterThan(0);
  });

  it('revient au commit precedent quand le build du tag echoue, et garde la sauvegarde', async () => {
    const fromCommit = await git(['rev-parse', 'HEAD']);
    const targetCommit = await git(['rev-list', '-n', '1', 'v0.1.0']);
    const attempted: string[] = [];
    const restarts: string[] = [];

    const result = await runUpgrade({
      azizHome,
      repoRoot: repo,
      backupOutDir: outDir,
      to: 'v0.1.0',
      // The build fails on the TARGET and succeeds on the rollback -- exactly
      // the shape of a bad release.
      runBuild: async (repoRoot: string) => {
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot });
        const head = stdout.trim();
        attempted.push(head);
        if (head === targetCommit) throw new Error('build casse (provoque par le test)');
      },
      restart: recordingRestart(restarts),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('build casse');
    expect(result.rolledBackTo).toBe(fromCommit);
    // The repository really came back.
    expect(await git(['rev-parse', 'HEAD'])).toBe(fromCommit);
    // Both builds really ran: the failing one, then the rollback rebuild.
    expect(attempted).toEqual([targetCommit, fromCommit]);
    // The fleet was restarted on the OLD build.
    expect(restarts).toEqual(['restart']);
    // And the pre-upgrade backup is still there.
    expect(await pathExists(result.backup?.archivePath ?? '')).toBe(true);
    expect(result.plan.some((step) => step.step === 'rollback')).toBe(true);
  });

  it('choisit le tag le plus recent quand --to est absent', async () => {
    const built: string[] = [];
    const newest = await git(['rev-list', '-n', '1', 'v0.2.0']);

    const result = await runUpgrade({
      azizHome,
      repoRoot: repo,
      backupOutDir: outDir,
      runBuild: recordingBuild(built),
      restart: () => Promise.resolve(),
    });

    expect(result.targetTag).toBe('v0.2.0');
    expect(await git(['rev-parse', 'HEAD'])).toBe(newest);
  });
});
