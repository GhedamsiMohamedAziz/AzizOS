/**
 * Real tests for `aziz budget set|show|unset|sync` (feature blitz, iteration
 * 2, feature 1-2): a real `$AZIZ_HOME` tmpdir, a real `Company` (SQLite
 * `budgets` table + HMAC-signed `FileEventJournal`), real `agent.yaml`
 * content validated with `parseAgentConfig`. No `claude` session, no mock.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentConfig } from '@aziz/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerBudgetCommands } from './commands/budget.js';
import { openCompany } from './company-store.js';
import { ensureAgentLayout, ensureAzizHome } from './home.js';
import { renderAgentYaml } from './templates.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-budget-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerBudgetCommands(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await buildTestProgram().parseAsync(['budget', ...args], { from: 'user' });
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

/** Write a valid `agent.yaml` for `name` directly (no ssh-keygen identity needed). */
async function createAgentYaml(name: string): Promise<void> {
  await ensureAzizHome(azizHome);
  const paths = await ensureAgentLayout(azizHome, name);
  const yamlText = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: name,
    title: 'senior-engineer',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo (AZIZ)',
  });
  parseAgentConfig(yamlText);
  await writeFile(paths.agentYaml, yamlText, { mode: 0o600 });
}

describe('aziz budget set / show / unset', () => {
  it('writes a real row to company.sqlite, readable back through Company.getBudget', async () => {
    await run(['set', 'leo', '--day', '5', '--month', '50', '--task', '0.5']);

    const company = await openCompany(azizHome);
    try {
      const budget = company.getBudget('leo');
      expect(budget).toMatchObject({ per_task_usd: 0.5, per_day_usd: 5, per_month_usd: 50 });
    } finally {
      company.close();
    }
  });

  it('show reports current spend and remaining against the row it just set', async () => {
    await run(['set', 'leo', '--day', '5', '--month', '50']);
    const company = await openCompany(azizHome);
    try {
      await company.recordSpend({ name: 'system:autonomy', kind: 'human' }, 'leo', 2);
    } finally {
      company.close();
    }

    const output = await captureLogs(async () => {
      await run(['show', 'leo']);
    });
    expect(output).toContain('leo');
    expect(output).toContain('2.00 $');
    expect(output).toContain('5.00 $');
    expect(output).toContain('reste 3.00 $');
  });

  it('show with no agent lists every agent, "sans plafond" for one with no row', async () => {
    await createAgentYaml('leo');
    await createAgentYaml('nox');
    await run(['set', 'leo', '--day', '5', '--month', '50']);

    const output = await captureLogs(async () => {
      await run(['show']);
    });
    expect(output).toContain('leo');
    expect(output).toMatch(/nox\s+sans plafond/);
  });

  it('unset removes the row; remaining() goes back to unbounded (null)', async () => {
    await run(['set', 'leo', '--day', '5', '--month', '50']);
    const company1 = await openCompany(azizHome);
    try {
      expect(company1.remaining('leo')).not.toBeNull();
    } finally {
      company1.close();
    }

    const output = await captureLogs(async () => {
      await run(['unset', 'leo']);
    });
    expect(output).toContain('supprime');

    const company2 = await openCompany(azizHome);
    try {
      expect(company2.getBudget('leo')).toBeNull();
      expect(company2.remaining('leo')).toBeNull();
    } finally {
      company2.close();
    }
  });

  it('unset on an agent with no row says so and does not throw', async () => {
    const output = await captureLogs(async () => {
      await run(['unset', 'ghost']);
    });
    expect(output).toContain("n'avait aucune ligne budgets");
  });
});

describe('aziz budget sync', () => {
  it('copies agent.yaml limits.budget_usd into the budgets table for one agent', async () => {
    await createAgentYaml('leo');

    const output = await captureLogs(async () => {
      await run(['sync', 'leo']);
    });
    expect(output).toContain('synchronise');

    const company = await openCompany(azizHome);
    try {
      // packages/cli/src/templates.ts default budget_usd: per_task 1, per_day 10, per_month 100.
      expect(company.getBudget('leo')).toMatchObject({
        per_task_usd: 1,
        per_day_usd: 10,
        per_month_usd: 100,
      });
    } finally {
      company.close();
    }
  });

  it('--all syncs every agent with a valid agent.yaml and skips one with none', async () => {
    await createAgentYaml('leo');
    await createAgentYaml('nox');
    await ensureAgentLayout(azizHome, 'ghost');

    const output = await captureLogs(async () => {
      await run(['sync', '--all']);
    });
    expect(output).toContain('leo');
    expect(output).toContain('nox');
    expect(output).toMatch(/ghost\s+ignore/);

    const company = await openCompany(azizHome);
    try {
      expect(company.getBudget('leo')).not.toBeNull();
      expect(company.getBudget('nox')).not.toBeNull();
      expect(company.getBudget('ghost')).toBeNull();
    } finally {
      company.close();
    }
  });

  it('rejects sync with neither an agent nor --all', async () => {
    await expect(run(['sync'])).rejects.toThrow(/precisez un agent/);
  });
});
