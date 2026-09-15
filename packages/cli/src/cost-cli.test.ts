/**
 * Real tests for `aziz cost` (phase 4, lot D): a real `$AZIZ_HOME` tmpdir, a
 * real {@link Company} (SQLite ledger), and a real agent journal written
 * directly as NDJSON (the exact on-disk shape `FileEventJournal` produces)
 * to exercise `--verify`'s discrepancy detection without spawning a `claude`
 * session.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  aggregateSpend,
  findDiscrepancies,
  registerCostCommand,
  totalSpend,
  VERIFY_THRESHOLD_USD,
} from './commands/cost.js';
import { openCompany } from './company-store.js';
import { ensureAgentLayout, ensureAzizHome } from './home.js';
import type { SpendRow } from '@aziz/company';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cost-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerCostCommand(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await buildTestProgram().parseAsync(['cost', ...args], { from: 'user' });
}

async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    return logSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

/** Seed a `spend` row for `agent`, with the human-actor host semantics `recordSpend` expects. */
async function seedSpend(agent: string, usd: number, taskId: string | null = null): Promise<void> {
  const company = await openCompany(azizHome);
  try {
    await company.recordSpend({ name: 'system:autonomy', kind: 'human' }, agent, usd, taskId);
  } finally {
    company.close();
  }
}

describe('aggregateSpend (pure)', () => {
  const rows: SpendRow[] = [
    { id: 1, agent: 'leo', ts: '2026-03-04T10:00:00.000Z', usd: 1.5, task_id: 'task_a' },
    { id: 2, agent: 'leo', ts: '2026-03-04T15:00:00.000Z', usd: 0.5, task_id: 'task_a' },
    { id: 3, agent: 'leo', ts: '2026-03-05T09:00:00.000Z', usd: 2, task_id: 'task_b' },
    { id: 4, agent: 'sara', ts: '2026-03-04T11:00:00.000Z', usd: 3, task_id: null },
  ];

  it('groups by (agent, day) and sums exactly', () => {
    const buckets = aggregateSpend(rows, 'day');
    expect(buckets).toEqual([
      { agent: 'leo', key: '2026-03-04', usd: 2 },
      { agent: 'leo', key: '2026-03-05', usd: 2 },
      { agent: 'sara', key: '2026-03-04', usd: 3 },
    ]);
  });

  it('groups by (agent, task) and sums exactly, with a bucket for untasked spend', () => {
    const buckets = aggregateSpend(rows, 'task');
    expect(buckets).toEqual([
      { agent: 'leo', key: 'task_a', usd: 2 },
      { agent: 'leo', key: 'task_b', usd: 2 },
      { agent: 'sara', key: '(sans tache)', usd: 3 },
    ]);
  });

  it('totalSpend sums every row exactly, unaffected by grouping', () => {
    expect(totalSpend(rows)).toBeCloseTo(7, 10);
  });
});

describe('findDiscrepancies (pure)', () => {
  it('flags an agent whose ledger and journal totals disagree beyond the threshold', () => {
    const ledger = new Map([
      ['leo', 5],
      ['sara', 3],
    ]);
    const journal = new Map([
      ['leo', 5],
      ['sara', 3.5],
    ]);
    const discrepancies = findDiscrepancies(ledger, journal);
    expect(discrepancies).toEqual([{ agent: 'sara', ledgerUsd: 3, journalUsd: 3.5, diffUsd: 0.5 }]);
  });

  it('does not flag a difference below the threshold', () => {
    const ledger = new Map([['leo', 5]]);
    const journal = new Map([['leo', 5 + VERIFY_THRESHOLD_USD / 2]]);
    expect(findDiscrepancies(ledger, journal)).toEqual([]);
  });
});

describe('aziz cost (real ledger, real Company)', () => {
  it('prints "aucune depense" when the ledger is empty', async () => {
    await ensureAzizHome(azizHome);
    const output = await captureLogs(() => run([]));
    expect(output).toContain('Aucune depense enregistree');
  });

  it('aggregates real ledger rows by day, across every agent', async () => {
    await ensureAzizHome(azizHome);
    await seedSpend('leo', 1.5, 'task_a');
    await seedSpend('leo', 0.5, 'task_a');
    await seedSpend('sara', 2, 'task_b');

    const output = await captureLogs(() => run(['--by', 'day']));
    expect(output).toContain('leo');
    expect(output).toContain('sara');
    expect(output).toContain('2.00 $'); // leo's day total
    expect(output).toContain('TOTAL');
    expect(output).toContain('4.00 $');
  });

  it('aggregates by task when --by task is given', async () => {
    await ensureAzizHome(azizHome);
    await seedSpend('leo', 1.25, 'task_a');
    await seedSpend('leo', 2.75, 'task_b');

    const output = await captureLogs(() => run(['--agent', 'leo', '--by', 'task']));
    expect(output).toContain('task_a');
    expect(output).toContain('task_b');
    expect(output).toContain('1.25 $');
    expect(output).toContain('2.75 $');
    expect(output).toContain('4.00 $'); // exact total
  });

  it('rejects an invalid --by value', async () => {
    await ensureAzizHome(azizHome);
    await expect(run(['--by', 'week'])).rejects.toThrow(/--by doit valoir/);
  });
});

describe('aziz cost --verify (real journal, injected discrepancy)', () => {
  it('reports ok when the ledger and journal agree', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await seedSpend('leo', 3, 'task_a');
    // Real NDJSON shape, matching what FileEventJournal writes for `session.usage`.
    await writeFile(
      paths.journal,
      `${JSON.stringify({
        seq: 1,
        ts: '2026-03-04T10:00:00.000Z',
        agent: 'leo',
        type: 'session.usage',
        data: { messageId: 'm1', sessionId: 's1', costUsd: 3, turns: 4 },
        prevHash: '0'.repeat(64),
        hash: 'irrelevant-for-this-reader',
      })}\n`,
    );

    const output = await captureLogs(() => run(['--agent', 'leo', '--verify']));
    expect(output).toContain('ok (ledger et journal concordent)');
    expect(output).not.toContain('ECART');
  });

  it('detects an ecart injected into a separate agent journal', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await seedSpend('leo', 3, 'task_a');
    // The journal claims only 1$ was spent -- a 2$ gap versus the ledger.
    await writeFile(
      paths.journal,
      `${JSON.stringify({
        seq: 1,
        ts: '2026-03-04T10:00:00.000Z',
        agent: 'leo',
        type: 'session.usage',
        data: { messageId: 'm1', sessionId: 's1', costUsd: 1, turns: 4 },
        prevHash: '0'.repeat(64),
        hash: 'irrelevant-for-this-reader',
      })}\n`,
    );

    const output = await captureLogs(() => run(['--agent', 'leo', '--verify']));
    expect(output).toContain('ECART');
    expect(output).toContain('ledger 3.00 $');
    expect(output).toContain('journal 1.00 $');
  });

  it('reports "aucun journal" for an agent that never started', async () => {
    await ensureAzizHome(azizHome);
    await seedSpend('nova', 1, null);
    const output = await captureLogs(() => run(['--agent', 'nova', '--verify']));
    expect(output).toContain('aucun journal');
  });
});
