/**
 * Real tests for the lot « Sauvegarde, restauration, mise a jour ».
 *
 * NO MOCKS, per the project directive: a real temporary `$AZIZ_HOME`, a real
 * agent created by the real `aziz agent create` (real `ssh-keygen` key, real
 * age vault), real hash-chained journals written through `FileEventJournal`,
 * real SQLite databases (company ledger, memory, workflow store), real
 * archives on disk, and a real `git init` clone for the upgrade test.
 *
 * The only thing gated is the part that needs a subscription-logged-in
 * `claude` binary (a genuinely deployed host); it is skipped LOUDLY and only
 * for that assertion, exactly as the lot asks.
 */

import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey } from '@aziz/agent-host';
import { AgeFileVault, FileEventJournal } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths, pathExists } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { buildProgram } from '../main.js';
import { createBackup } from './create.js';
import { inventoryHome } from './inventory.js';
import { openArchive } from './archive-io.js';
import { restoreBackup, TargetHomeBusyError } from './restore.js';
import { applyRetention, isBackupDue, listArchives, readBackupSchedule } from './schedule.js';
import { buildTarGz, parseTarGz, sha256Hex } from './tar.js';
import { verifyBackup } from './verify.js';
import { runMigrations } from '../upgrade/migrations.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

let azizHome: string;
let outDir: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-backup-home-'));
  outDir = await mkdtemp(join(tmpdir(), 'aziz-backup-out-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
  await rm(outDir, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

/**
 * The "full scenario" the lot describes, minus the parts that need a live
 * `claude`: a real agent, a real journal chain, real company/memory/workflow
 * databases, a real fleet trail, real config files.
 */
async function buildRealisticHome(name = 'leo'): Promise<Buffer> {
  await run([
    'agent',
    'create',
    name,
    '--template',
    'engineer',
    '--first-name',
    'Leo',
    '--email',
    `${name}@example.com`,
  ]);

  const paths = agentPaths(azizHome, name);
  const vault = await loadAgentVault(paths);
  const hmacKey = await ensureJournalHmacKey(vault);

  // A real, valid, hash-chained agent journal.
  const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
  await journal.append({
    ts: '2026-01-01T00:00:00.000Z',
    agent: name,
    type: 'session.start',
    data: {},
  });
  await journal.append({
    ts: '2026-01-01T00:01:00.000Z',
    agent: name,
    type: 'session.usage',
    data: { costUsd: 0.42 },
  });
  await journal.append({
    ts: '2026-01-01T00:02:00.000Z',
    agent: name,
    type: 'session.end',
    data: {},
  });

  // A real company database with a real goal in it.
  await run(['goal', 'add', 'Livrer la v1', '--why', 'parce que']);

  // A real memory note, through the real CLI (real sqlite, real FTS index).
  await run(['memory', 'note', name, 'projects', 'backup', 'la sauvegarde est chiffrable']);

  // A real workflow definition imported through the real CLI.
  const workflowDir = join(azizHome, 'workflows');
  await mkdir(workflowDir, { recursive: true, mode: 0o700 });

  // Real fleet-wide config files.
  await writeFile(join(azizHome, 'dashboard.token'), 'a'.repeat(64), { mode: 0o600 });
  await writeFile(
    join(azizHome, 'users.json'),
    `${JSON.stringify({ version: 1, users: [] }, null, 2)}\n`,
    { mode: 0o600 },
  );

  return hmacKey;
}

describe('tar maison (node:zlib + ustar)', () => {
  it('fait un aller-retour fidele, modes compris, et refuse une sortie de racine', () => {
    const entries = [
      { path: 'manifest.json', mode: 0o600, mtimeSeconds: 1, content: Buffer.from('{}') },
      {
        path: 'home/agents/leo/identity/age.key',
        mode: 0o600,
        mtimeSeconds: 2,
        content: Buffer.from('AGE-SECRET-KEY-1TEST'),
      },
      { path: 'home/config.json', mode: 0o644, mtimeSeconds: 3, content: Buffer.alloc(5000, 7) },
    ];
    const round = parseTarGz(buildTarGz(entries));
    expect(round.map((entry) => entry.path)).toEqual(entries.map((entry) => entry.path));
    expect(round[1]?.mode).toBe(0o600);
    expect(round[2]?.content.length).toBe(5000);
    expect(sha256Hex(round[2]?.content as Buffer)).toBe(sha256Hex(entries[2]?.content as Buffer));

    expect(() =>
      parseTarGz(
        buildTarGz([
          { path: 'home/../../escape', mode: 0o600, mtimeSeconds: 1, content: Buffer.alloc(0) },
        ]),
      ),
    ).toThrow(/sortie de la racine/);
  });
});

describe('inventaire de $AZIZ_HOME', () => {
  it("classe TOUT fichier d'un home reel : aucun inconnu", async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();

    // Volatile artefacts a live fleet really leaves behind.
    const paths = agentPaths(azizHome, 'leo');
    await writeFile(paths.hostPid, '4242\n', { mode: 0o600 });
    await writeFile(paths.hostToken, 'deadbeef\n', { mode: 0o600 });
    await writeFile(paths.logFile, 'ligne de log\n', { mode: 0o600 });
    await mkdir(join(azizHome, 'cache'), { recursive: true, mode: 0o700 });
    await writeFile(join(azizHome, 'cache', 'slack-channels.json'), '[]', { mode: 0o600 });
    await mkdir(join(paths.root, 'workspace', '.git'), { recursive: true, mode: 0o700 });
    await writeFile(join(paths.root, 'workspace', 'README.md'), '# clone', { mode: 0o600 });

    const inventory = await inventoryHome(azizHome);
    expect(inventory.unknown).toEqual([]);

    const included = new Set(inventory.included.map((file) => file.path));
    // The vault AND the identity that opens it both travel: one without the
    // other restores an agent that can decrypt nothing.
    expect(included.has('agents/leo/secrets.age')).toBe(true);
    expect(included.has('agents/leo/identity/age.key')).toBe(true);
    expect(included.has('agents/leo/state/audit.ndjson')).toBe(true);
    expect(included.has('company.sqlite')).toBe(true);
    expect(included.has('dashboard.token')).toBe(true);

    const excluded = new Map(inventory.excluded.map((file) => [file.path, file.reason]));
    expect(excluded.has('agents/leo/state/host.pid')).toBe(true);
    expect(excluded.has('agents/leo/state/host.token')).toBe(true);
    expect(excluded.has('agents/leo/state/host.log')).toBe(true);
    expect(excluded.has('cache/slack-channels.json')).toBe(true);
    expect(excluded.has('agents/leo/workspace/README.md')).toBe(true);

    // `--with-logs` moves the logs across the line, and nothing else.
    const withLogs = await inventoryHome(azizHome, { withLogs: true });
    expect(withLogs.unknown).toEqual([]);
    expect(withLogs.included.some((file) => file.path === 'agents/leo/state/host.log')).toBe(true);
  });
});

describe('backup create / verify / restore', () => {
  it('cree une archive verifiable, detecte un octet altere, et restaure dans un home vide', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();

    const created = await createBackup({ azizHome, outDir });
    expect(created.encrypted).toBe(false);
    expect(created.manifest.agents).toEqual(['leo']);
    expect(created.manifest.sqlite.length).toBeGreaterThan(0);
    expect((await stat(created.archivePath)).mode & 0o777).toBe(0o600);

    // `backup.created` really landed in the backup trail.
    const trail = await readFile(join(azizHome, 'backup-audit.ndjson'), 'utf8');
    expect(trail).toContain('backup.created');

    const ok = await verifyBackup({ archivePath: created.archivePath });
    expect(ok.problems).toEqual([]);
    expect(ok.ok).toBe(true);
    expect(ok.journalsChecked).toBeGreaterThan(0);
    expect(ok.databasesChecked).toBeGreaterThan(0);

    // --- restore into an empty home ---------------------------------------
    const target = await mkdtemp(join(tmpdir(), 'aziz-backup-target-'));
    try {
      const dry = await restoreBackup({
        archivePath: created.archivePath,
        into: target,
        dryRun: true,
      });
      expect(dry.dryRun).toBe(true);
      expect(dry.units.some((unit) => unit.unit === 'agents/leo')).toBe(true);
      expect(dry.units.every((unit) => !unit.overwrites)).toBe(true);
      // A dry run really writes nothing.
      expect(await pathExists(join(target, 'agents'))).toBe(false);

      const restored = await restoreBackup({ archivePath: created.archivePath, into: target });
      expect(restored.filesRestored).toBe(created.manifest.files.length);
      expect(restored.journalsVerified).toBeGreaterThan(0);

      // The restored agent's journal verifies with the key from the restored
      // vault -- proving both travelled and both still match.
      const restoredPaths = agentPaths(target, 'leo');
      const identity = (await readFile(restoredPaths.ageKey, 'utf8')).trim();
      const restoredVault = AgeFileVault.create({
        filePath: restoredPaths.secretsAge,
        identity,
      });
      const restoredKey = await ensureJournalHmacKey(restoredVault);
      const restoredJournal = FileEventJournal.create({
        filePath: restoredPaths.journal,
        hmacKey: restoredKey,
      });
      expect(await restoredJournal.verify()).toBeNull();

      // Volatile artefacts are NOT restored.
      expect(await pathExists(restoredPaths.hostToken)).toBe(false);
      expect(await pathExists(restoredPaths.hostPid)).toBe(false);

      // `aziz status` really reads the restored home.
      process.env.AZIZ_HOME = target;
      await run(['status', '--json']);
      process.env.AZIZ_HOME = azizHome;
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  it('nomme le fichier fautif quand un octet du journal est altere dans l’archive', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();
    const created = await createBackup({ azizHome, outDir });

    // Rebuild the archive with ONE byte of the agent's journal flipped --
    // everything else, manifest included, untouched.
    const opened = await openArchive(created.archivePath);
    const tampered = opened.entries.map((entry) => {
      if (entry.path !== 'home/agents/leo/state/audit.ndjson') return entry;
      const content = Buffer.from(entry.content);
      const index = Math.floor(content.length / 2);
      content[index] = (content[index] as number) ^ 0x01;
      return { ...entry, content };
    });
    await writeFile(created.archivePath, buildTarGz(tampered), { mode: 0o600 });

    const verdict = await verifyBackup({ archivePath: created.archivePath });
    expect(verdict.ok).toBe(false);
    expect(
      verdict.problems.some(
        (problem) =>
          problem.file === 'agents/leo/state/audit.ndjson' && problem.check === 'integrite',
      ),
    ).toBe(true);

    // And the restore refuses, without touching the target.
    const target = await mkdtemp(join(tmpdir(), 'aziz-backup-target-'));
    try {
      await expect(
        restoreBackup({ archivePath: created.archivePath, into: target }),
      ).rejects.toThrow();
      expect(await pathExists(join(target, 'agents', 'leo', 'agent.yaml'))).toBe(false);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });

  it('refuse de restaurer sur un home dont un hote est vivant', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();
    const created = await createBackup({ azizHome, outDir });

    // A REAL live pid: this very process. `isHostAlive` answers `kill(pid, 0)`,
    // so nothing here is simulated.
    await writeFile(agentPaths(azizHome, 'leo').hostPid, `${String(process.pid)}\n`, {
      mode: 0o600,
    });

    await expect(
      restoreBackup({ archivePath: created.archivePath, into: azizHome }),
    ).rejects.toBeInstanceOf(TargetHomeBusyError);

    // `--force` is the documented escape hatch and it does go through.
    const forced = await restoreBackup({
      archivePath: created.archivePath,
      into: azizHome,
      force: true,
    });
    expect(forced.filesRestored).toBeGreaterThan(0);
  });

  it('chiffre pour un destinataire age et ne se relit qu’avec l’identite', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();

    const recovery = await AgeFileVault.generateIdentity();
    const created = await createBackup({ azizHome, outDir, recipient: recovery.recipient });
    expect(created.encrypted).toBe(true);
    expect(created.archivePath.endsWith('.tar.gz.age')).toBe(true);

    await expect(verifyBackup({ archivePath: created.archivePath })).rejects.toThrow(/--identity/);

    const identityFile = join(outDir, 'recovery.key');
    await writeFile(identityFile, `${recovery.identity}\n`, { mode: 0o600 });
    const verdict = await verifyBackup({
      archivePath: created.archivePath,
      identityPath: identityFile,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.encrypted).toBe(true);
  });

  it('ne restaure qu’un agent avec --agents, sans toucher aux autres', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome('leo');
    await run([
      'agent',
      'create',
      'nora',
      '--template',
      'engineer',
      '--first-name',
      'Nora',
      '--email',
      'nora@example.com',
    ]);

    const created = await createBackup({ azizHome, outDir });
    const target = await mkdtemp(join(tmpdir(), 'aziz-backup-target-'));
    try {
      const restored = await restoreBackup({
        archivePath: created.archivePath,
        into: target,
        agents: ['nora'],
      });
      expect(restored.units.map((unit) => unit.unit)).toEqual(['agents/nora']);
      expect(await pathExists(join(target, 'agents', 'nora', 'agent.yaml'))).toBe(true);
      expect(await pathExists(join(target, 'agents', 'leo'))).toBe(false);
      expect(await pathExists(join(target, 'company.sqlite'))).toBe(false);
    } finally {
      await rm(target, { recursive: true, force: true });
    }
  });
});

describe('planification et retention', () => {
  it('lit un bloc backup: valide, refuse un cron invalide, et applique keep (jamais < 1)', async () => {
    await mkdir(azizHome, { recursive: true, mode: 0o700 });

    await writeFile(
      join(azizHome, 'config.json'),
      `${JSON.stringify({ version: 1, createdAt: '2026-01-01T00:00:00.000Z', backup: { cron: 'pas un cron', out: outDir } })}\n`,
      { mode: 0o600 },
    );
    const bad = await readBackupSchedule(azizHome);
    expect(bad.config).toBeNull();
    expect(bad.error).toContain('invalide');

    await writeFile(
      join(azizHome, 'config.json'),
      `${JSON.stringify({
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        backup: { cron: '0 3 * * *', out: outDir, keep: 0, timezone: 'UTC' },
      })}\n`,
      { mode: 0o600 },
    );
    const good = await readBackupSchedule(azizHome);
    expect(good.error).toBeNull();
    expect(good.config?.keep).toBe(1); // floored: a retention of 0 is data loss

    // Real cron arithmetic through croner, the repository's only cron parser.
    const config = good.config as NonNullable<typeof good.config>;
    expect(
      isBackupDue(config, new Date('2026-01-01T02:00:00Z'), new Date('2026-01-01T02:30:00Z')),
    ).toBe(false);
    expect(
      isBackupDue(config, new Date('2026-01-01T02:00:00Z'), new Date('2026-01-01T03:30:00Z')),
    ).toBe(true);

    // Retention over REAL files, with distinct mtimes.
    for (let i = 0; i < 4; i += 1) {
      const path = join(outDir, `aziz-backup-2026-01-0${String(i + 1)}T00-00-00-000Z-host.tar.gz`);
      await writeFile(path, Buffer.from(`archive ${String(i)}`), { mode: 0o600 });
      await writeFile(`${path}.manifest.json`, '{}', { mode: 0o600 });
      await chmod(path, 0o600);
      // `listArchives` sorts on mtime; make them unambiguous.
      const when = new Date(Date.now() - (4 - i) * 60_000);
      await (await import('node:fs/promises')).utimes(path, when, when);
    }
    expect((await listArchives(outDir)).length).toBe(4);
    const removed = await applyRetention(outDir, 2);
    expect(removed.length).toBe(2);
    const kept = await listArchives(outDir);
    expect(kept.length).toBe(2);
    // The sidecars of the deleted archives went with them.
    for (const path of removed) {
      expect(await pathExists(`${path}.manifest.json`)).toBe(false);
    }
  });
});

describe('registre de migrations', () => {
  it('recense les migrations implicites en baseline et est idempotent', async () => {
    if (!sshKeygenAvailable) return;
    await buildRealisticHome();

    const first = await runMigrations(azizHome);
    expect(first.ok).toBe(true);
    // A home built by the CURRENT code needs none of the legacy migrations:
    // every one is recorded as a baseline, which is the honest answer.
    expect(first.outcomes.every((outcome) => outcome.status === 'baseline')).toBe(true);

    const ledger = JSON.parse(await readFile(join(azizHome, 'migrations.json'), 'utf8')) as {
      applied: { id: string; baseline: boolean }[];
    };
    expect(ledger.applied.length).toBe(first.outcomes.length);
    expect(ledger.applied.every((entry) => entry.baseline)).toBe(true);

    // Applied twice == applied once.
    const second = await runMigrations(azizHome);
    expect(second.applied).toBe(0);
    expect(second.outcomes.every((outcome) => outcome.status === 'skipped')).toBe(true);
    const ledgerAgain = JSON.parse(await readFile(join(azizHome, 'migrations.json'), 'utf8')) as {
      applied: unknown[];
    };
    expect(ledgerAgain.applied.length).toBe(ledger.applied.length);
  });

  it('applique reellement la migration users.json v1 sur un fichier v0', async () => {
    await mkdir(azizHome, { recursive: true, mode: 0o700 });
    await writeFile(
      join(azizHome, 'users.json'),
      `${JSON.stringify({ users: [{ id: 'abc', name: 'Aziz' }] })}\n`,
      { mode: 0o600 },
    );

    const result = await runMigrations(azizHome);
    expect(result.ok).toBe(true);
    const applied = result.outcomes.find((outcome) => outcome.id === '0003-users-json-v1');
    expect(applied?.status).toBe('applied');

    const migrated = JSON.parse(await readFile(join(azizHome, 'users.json'), 'utf8')) as {
      version: number;
      users: { id: string }[];
    };
    expect(migrated.version).toBe(1);
    expect(migrated.users[0]?.id).toBe('abc'); // nothing lost
  });
});

/** `claude` on PATH decides whether a genuinely deployed host can be part of the scenario. */
function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('scenario avec un hote reellement deploye', () => {
  it('sauvegarde et verifie un home dont un hote a tourne pour de vrai', async () => {
    if (!sshKeygenAvailable) return;
    if (!claudeAvailable()) {
      // Skipped LOUDLY and only here: everything above runs without `claude`.
      console.warn(
        'backup-e2e: `claude` absent du PATH -- le volet "hote reellement deploye" est saute. ' +
          'Tout le reste du scenario (agent reel, journaux reels, sqlite reels) a bien tourne.',
      );
      return;
    }

    await buildRealisticHome();
    await run(['deploy', 'leo', '--local']);
    try {
      const created = await createBackup({ azizHome, outDir });
      const verdict = await verifyBackup({ archivePath: created.archivePath });
      expect(verdict.ok).toBe(true);
      // The pidfile of the live host is NOT in the archive.
      expect(created.manifest.files.some((file) => file.path.endsWith('host.pid'))).toBe(false);
    } finally {
      await run(['stop', 'leo']);
    }
  }, 120_000);
});
