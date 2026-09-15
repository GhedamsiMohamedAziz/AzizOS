/**
 * `aziz audit tail|search|verify` and `aziz memory note`, against a REAL
 * `admin-audit.ndjson` written by a REAL `FileEventJournal` and a REAL
 * `memory.sqlite` written by the REAL backend, in a temp `$AZIZ_HOME`.
 *
 * `aziz audit verify` is the one command in this file whose EXIT CODE is part
 * of its contract (a cron or a CI step acts on it), so the broken-chain case
 * asserts `process.exitCode`, not just the printed line.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { FileEventJournal } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths } from './home.js';
import { buildProgram } from './main.js';

let azizHome: string;
let hmacKey: Buffer;
let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await promisify(execFile)('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-audit-cli-'));
  hmacKey = randomBytes(32);
  process.exitCode = undefined;
});

afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  await rm(azizHome, { recursive: true, force: true });
});

/** Run the real `aziz` program against the temp home, capturing stdout. */
async function run(argv: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  });
  const previous = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await buildProgram().parseAsync(argv, { from: 'user' });
  } finally {
    if (previous === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = previous;
    spy.mockRestore();
  }
  return lines.join('\n');
}

/** Write the admin HMAC key exactly where the dashboard would have. */
async function writeHmacKey(): Promise<void> {
  await writeFile(join(azizHome, 'admin-hmac.key'), `${hmacKey.toString('hex')}\n`, {
    mode: 0o600,
  });
}

/** Append real admin entries to `admin-audit.ndjson`. */
async function seedTrail(): Promise<void> {
  const journal = FileEventJournal.create({
    filePath: join(azizHome, 'admin-audit.ndjson'),
    hmacKey,
  });
  await journal.append({
    ts: '2026-09-01T09:00:00.000Z',
    agent: 'dashboard-admin',
    type: 'admin.deploy',
    data: { agent: 'leo', pid: 1234 },
  });
  await journal.append({
    ts: '2026-09-02T09:00:00.000Z',
    agent: 'dashboard-admin',
    type: 'admin.stop.refused',
    data: { agent: 'mia', reason: 'hote arrete ou introuvable' },
  });
  await journal.append({
    ts: '2026-09-03T09:00:00.000Z',
    agent: 'dashboard-admin',
    type: 'admin.persona.updated',
    data: { agent: 'leo', fields: ['persona'] },
  });
}

describe('aziz audit tail', () => {
  it('prints the entries newest first, with the accepted/refused verdict', async () => {
    await writeHmacKey();
    await seedTrail();

    const output = await run(['audit', 'tail']);
    const lines = output.split('\n').filter((line) => line.length > 0);
    expect(lines[0]).toContain('persona.updated');
    expect(lines[1]).toContain('REFUSE');
    expect(lines[1]).toContain('hote arrete ou introuvable');
    expect(lines[2]).toContain('deploy');
  });

  it('honours --n, --agent, --action and --since', async () => {
    await writeHmacKey();
    await seedTrail();

    expect((await run(['audit', 'tail', '--n', '1'])).split('\n')).toHaveLength(1);

    const forMia = await run(['audit', 'tail', '--agent', 'mia']);
    expect(forMia).toContain('mia');
    expect(forMia).not.toContain('[leo]');

    const deploys = await run(['audit', 'tail', '--action', 'deploy']);
    expect(deploys.split('\n')).toHaveLength(1);

    const recent = await run(['audit', 'tail', '--since', '2026-09-02T00:00:00.000Z']);
    expect(recent.split('\n')).toHaveLength(2);
  });

  it('emits machine-readable JSON with --json', async () => {
    await writeHmacKey();
    await seedTrail();
    const parsed = JSON.parse(await run(['audit', 'tail', '--json'])) as Array<{
      action: string;
      refused: boolean;
      agent: string;
    }>;
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toMatchObject({ action: 'persona.updated', refused: false, agent: 'leo' });
  });

  it('says so plainly when there is no trail at all', async () => {
    expect(await run(['audit', 'tail'])).toContain("Aucune entree d'audit");
  });
});

describe('aziz audit search', () => {
  it('matches on the action, the agent and the refusal reason', async () => {
    await writeHmacKey();
    await seedTrail();

    expect(await run(['audit', 'search', 'persona'])).toContain('persona.updated');
    expect(await run(['audit', 'search', 'HOTE ARRETE'])).toContain('mia');
    expect(await run(['audit', 'search', 'introuvable-nulle-part'])).toContain('Aucun resultat');
  });

  it('combines the query with the filters', async () => {
    await writeHmacKey();
    await seedTrail();
    expect(await run(['audit', 'search', 'a', '--agent', 'mia'])).toContain('mia');
    expect(await run(['audit', 'search', 'a', '--agent', 'mia'])).not.toContain('persona.updated');
  });
});

describe('aziz audit verify', () => {
  it('reports ok on an intact chain, and leaves the exit code alone', async () => {
    await writeHmacKey();
    await seedTrail();
    const output = await run(['audit', 'verify']);
    expect(output).toContain('ok --');
    expect(output).toContain('3 entree(s)');
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 and names the seq when a row was edited on disk', async () => {
    await writeHmacKey();
    await seedTrail();
    const path = join(azizHome, 'admin-audit.ndjson');
    const rows = (await readFile(path, 'utf8')).split('\n').filter((line) => line.length > 0);
    const tampered = JSON.parse(rows[1]!) as { data: Record<string, unknown> };
    tampered.data['reason'] = 'rien a signaler';
    rows[1] = JSON.stringify(tampered);
    await writeFile(path, `${rows.join('\n')}\n`);

    const output = await run(['audit', 'verify']);
    expect(output).toContain('broken');
    expect(output).toContain('seq 2');
    expect(process.exitCode).toBe(1);
  });

  it('reports "empty" rather than "ok" when nothing was ever journaled', async () => {
    await writeHmacKey();
    expect(await run(['audit', 'verify'])).toContain('empty');
    expect(process.exitCode).toBeUndefined();
  });

  it('reports "unverifiable" — and never mints a key — when the HMAC key is absent', async () => {
    await seedTrail();
    const output = await run(['audit', 'verify']);
    expect(output).toContain('unverifiable');
    // Minting the key here would let the CLI create the very secret it is
    // supposed to check against.
    await expect(readFile(join(azizHome, 'admin-hmac.key'), 'utf8')).rejects.toThrow();
  });
});

describe('aziz memory note', () => {
  it('writes a real note, readable back through aziz memory list', async () => {
    if (!sshKeygenAvailable) {
      console.warn('SKIP: ssh-keygen not on PATH -- cannot create a real agent');
      return;
    }
    await run([
      'agent',
      'create',
      'leo',
      '--role',
      'senior-engineer',
      '--first-name',
      'Leo',
      '--email',
      'leo@example.com',
    ]);

    expect(
      await run(['memory', 'note', 'leo', 'lessons', 'revue', 'La revue est le lundi.']),
    ).toContain('ecrite');

    // Read it back from the REAL database, not from the command's own output.
    const backend = new SqliteMemoryBackend(
      join(agentPaths(azizHome, 'leo').stateDir, 'memory.sqlite'),
    );
    try {
      const entries = backend.list({ scope: 'lessons' });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        key: 'revue',
        content: 'La revue est le lundi.',
        source: 'system',
      });
    } finally {
      backend.close();
    }
  });

  it('refuses an unknown agent instead of creating a memory for a ghost', async () => {
    const output = await run(['memory', 'note', 'fantome', 'lessons', 'k', 'v']);
    expect(output).toContain('echec');
    expect(process.exitCode).toBe(1);
  });
});
