/**
 * Real tests: a real agent, a real journal written through `@aziz/core`'s
 * `FileEventJournal` with genuine `session.usage` events, a real `Company`
 * (`node:sqlite`) opened against a temp `$AZIZ_HOME`. No mocks.
 */

import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { ensureJournalHmacKey } from '@aziz/agent-host';
import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { openCompany } from '../company-store.js';
import { agentPaths } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { buildProgram } from '../main.js';
import { VERIFY_THRESHOLD_USD } from './cost.js';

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
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cost-backfill-'));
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

const TURNS = [
  { ts: '2026-01-01T00:00:00.000Z', costUsd: 0.42 },
  { ts: '2026-01-01T00:05:00.000Z', costUsd: 0.13 },
  { ts: '2026-01-02T00:00:00.000Z', costUsd: 1.05 },
];

async function createAgentWithUsageJournal(name: string): Promise<void> {
  await run([
    'agent',
    'create',
    name,
    '--template',
    'engineer',
    '--first-name',
    'Carol',
    '--email',
    `${name}@example.com`,
  ]);
  const paths = agentPaths(azizHome, name);
  const vault = await loadAgentVault(paths);
  const hmacKey = await ensureJournalHmacKey(vault);
  const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
  for (const turn of TURNS) {
    await journal.append({
      ts: turn.ts,
      agent: name,
      type: 'session.usage',
      data: { costUsd: turn.costUsd },
    });
  }
  // Noise the extraction must ignore: a non-usage event and a zero-cost turn.
  await journal.append({
    ts: '2026-01-01T00:06:00.000Z',
    agent: name,
    type: 'tool.call',
    data: {},
  });
  await journal.append({
    ts: '2026-01-01T00:07:00.000Z',
    agent: name,
    type: 'session.usage',
    data: { costUsd: 0 },
  });
}

const TOTAL_USD = TURNS.reduce((sum, t) => sum + t.costUsd, 0);

describe('aziz cost backfill', () => {
  it('dry-run (no --apply) prints the plan and writes nothing', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithUsageJournal('carol');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['cost', 'backfill', 'carol']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('tours trouves');
    expect(output).toContain('3');
    expect(output).toMatch(/dry-run/);

    const company = await openCompany(azizHome);
    try {
      expect(company.listSpend('carol')).toHaveLength(0);
    } finally {
      company.close();
    }
  });

  it('--apply inserts every turn with its original ts, re-run inserts nothing (idempotent), and --verify is coherent', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithUsageJournal('carol');

    await run(['cost', 'backfill', 'carol', '--apply']);

    const company = await openCompany(azizHome);
    try {
      const rows = company.listSpend('carol');
      expect(rows).toHaveLength(3);
      expect(rows.map((row) => row.ts)).toEqual(TURNS.map((t) => t.ts));
      expect(rows.reduce((sum, row) => sum + row.usd, 0)).toBeCloseTo(TOTAL_USD, 6);
    } finally {
      company.close();
    }

    // Re-run: idempotent, zero inserted.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['cost', 'backfill', 'carol', '--apply']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('0 ligne(s) inseree(s)');

    const companyAfter = await openCompany(azizHome);
    try {
      expect(companyAfter.listSpend('carol')).toHaveLength(3);
    } finally {
      companyAfter.close();
    }

    // `aziz cost --verify` must now be coherent for this agent: ledger and
    // journal totals agree within VERIFY_THRESHOLD_USD.
    const verifyLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['cost', '--agent', 'carol', '--verify']);
    const verifyOutput = verifyLog.mock.calls.map((call) => String(call[0])).join('\n');
    verifyLog.mockRestore();
    expect(verifyOutput).toContain('ok (ledger et journal concordent)');
    expect(verifyOutput).not.toMatch(/ECART/);
    expect(VERIFY_THRESHOLD_USD).toBeLessThan(0.01);
  });

  it('scans archived journals (state/archive/*.ndjson) in addition to the current one', async () => {
    if (!sshKeygenAvailable) return;
    await createAgentWithUsageJournal('carol');
    const paths = agentPaths(azizHome, 'carol');
    const archiveDir = join(paths.stateDir, 'archive');
    await mkdir(archiveDir, { recursive: true, mode: 0o700 });
    await rename(paths.journal, join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson'));
    await rename(
      `${paths.journal}.head`,
      join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson.head'),
    );

    // Start a fresh current journal with one more turn, as `aziz journal
    // rotate` would.
    const vault = await loadAgentVault(paths);
    const hmacKey = await ensureJournalHmacKey(vault);
    const freshJournal = FileEventJournal.create({ filePath: paths.journal, hmacKey });
    await freshJournal.append({
      ts: '2026-01-03T00:00:00.000Z',
      agent: 'carol',
      type: 'session.usage',
      data: { costUsd: 2.5 },
    });

    await run(['cost', 'backfill', 'carol', '--apply']);

    const company = await openCompany(azizHome);
    try {
      const rows = company.listSpend('carol');
      // 3 archived turns + 1 current-journal turn.
      expect(rows).toHaveLength(4);
      expect(rows.reduce((sum, row) => sum + row.usd, 0)).toBeCloseTo(TOTAL_USD + 2.5, 6);
    } finally {
      company.close();
    }
  });
});
