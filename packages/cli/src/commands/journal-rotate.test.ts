/**
 * Real tests: a real agent (real age key via `ssh-keygen`), a real journal
 * written through `@aziz/core`'s `FileEventJournal` and then genuinely
 * corrupted (one byte of a middle line flipped, on disk), no mocks.
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey } from '@aziz/agent-host';
import { FileEventJournal } from '@aziz/core';
import { parseJournalLines, verifyJournalLines } from '@aziz/web';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadAgentVault } from '../identity.js';
import { agentPaths, pathExists } from '../home.js';
import { buildProgram } from '../main.js';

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
void claudeAvailable;

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-journal-rotate-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

/** Create agent `name` and write a real, valid 3-event journal for it. Returns the HMAC key used. */
async function createAgentWithJournal(name: string): Promise<Buffer> {
  await run([
    'agent',
    'create',
    name,
    '--template',
    'engineer',
    '--first-name',
    'Bob',
    '--email',
    `${name}@example.com`,
  ]);
  const paths = agentPaths(azizHome, name);
  const vault = await loadAgentVault(paths);
  const hmacKey = await ensureJournalHmacKey(vault);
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
    type: 'session.usage',
    data: { costUsd: 0.13 },
  });
  return hmacKey;
}

/** Flip one byte in the middle line of a real NDJSON journal file, on disk. */
async function corruptMiddleLine(path: string): Promise<void> {
  const raw = await readFile(path, 'utf8');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  const middleIndex = Math.floor(lines.length / 2);
  const line = lines[middleIndex]!;
  // Flip one character deep inside the JSON payload -- still valid JSON
  // (so the corruption is a hash/HMAC mismatch, not a torn-write parse
  // failure), but the hash chain no longer verifies from this line on.
  const corrupted = line.replace('"agent"', '"aXent"');
  expect(corrupted).not.toBe(line);
  lines[middleIndex] = corrupted;
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
}

describe('aziz journal rotate', () => {
  it('--dry-run touches nothing', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithJournal('bob');
    const paths = agentPaths(azizHome, 'bob');
    const before = await readFile(paths.journal, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['journal', 'rotate', 'bob', '--dry-run']);
    logSpy.mockRestore();

    const after = await readFile(paths.journal, 'utf8');
    expect(after).toBe(before);
    expect(await pathExists(join(paths.stateDir, 'archive'))).toBe(false);
  });

  it('refuses when the agent host is alive', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithJournal('bob');
    const paths = agentPaths(azizHome, 'bob');
    await writeFile(paths.hostPid, String(process.pid), 'utf8');

    await expect(run(['journal', 'rotate', 'bob'])).rejects.toThrow(/hote vivant/);

    // Untouched: refusal must not archive anything.
    expect(await pathExists(join(paths.stateDir, 'archive'))).toBe(false);
  });

  it('archives a broken chain and starts a fresh, verifiably-ok one', async () => {
    if (!sshKeygenAvailable) return;
    const hmacKey = await createAgentWithJournal('bob');
    const paths = agentPaths(azizHome, 'bob');
    await corruptMiddleLine(paths.journal);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['journal', 'rotate', 'bob', '--reason', 'incident-2026-09-07']);
    logSpy.mockRestore();

    const archiveDir = join(paths.stateDir, 'archive');
    const archivedNames = await readFile(paths.journal, 'utf8'); // sanity: new journal readable
    expect(archivedNames.length).toBeGreaterThan(0);

    const entries = await import('node:fs/promises').then((fs) => fs.readdir(archiveDir));
    const archivedJournal = entries.find((entry) => entry.endsWith('.ndjson'));
    expect(archivedJournal).toBeDefined();
    const archivedHead = entries.find((entry) => entry.endsWith('.ndjson.head'));
    expect(archivedHead).toBeDefined();

    // The archived chain is genuinely broken (from the corrupted line on).
    const archivedRaw = await readFile(join(archiveDir, archivedJournal!), 'utf8');
    const archivedLines = parseJournalLines(archivedRaw);
    const archivedStatus = verifyJournalLines(archivedLines, hmacKey);
    expect(archivedStatus.status).toBe('broken');

    // The new journal holds exactly one event, journal.rotated, whose data
    // reflects that brokenness, and its own chain verifies ok.
    const newRaw = await readFile(paths.journal, 'utf8');
    const newLines = parseJournalLines(newRaw);
    expect(newLines).toHaveLength(1);
    expect(newLines[0]?.type).toBe('journal.rotated');
    expect(newLines[0]?.data['reason']).toBe('incident-2026-09-07');
    expect(String(newLines[0]?.data['archivedVerifyStatus'])).toMatch(/^broken à seq \d+$/u);
    const newStatus = verifyJournalLines(newLines, hmacKey);
    expect(newStatus.status).toBe('ok');
  });
});
