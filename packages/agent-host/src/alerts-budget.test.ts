/**
 * Budget thresholds (lot « P1 produit » §1), end to end and without a mock:
 *
 *  - `crossedBudgetThresholds` is pure and pinned down here, including the two
 *    edges that decide whether an operator gets warned once or every turn;
 *  - `readBudgetsConfig` is exercised against a REAL `config.json` on disk;
 *  - `journalBudgetThresholds` is exercised against a REAL `Company` (a temp
 *    `company.sqlite` with a real `budgets` row and real `spend` rows) writing
 *    into a REAL hash-chained `FileEventJournal`.
 *
 * The runtime's own `checkBudgetThresholds` is a four-line delegation to that
 * last function, which is exactly why the function takes its inputs rather
 * than reaching for them.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BUDGET_DEFAULT_ALERT_THRESHOLDS,
  BUDGET_THRESHOLDS_FILE,
  crossedBudgetThresholds,
  journalBudgetThresholds,
  readBudgetsConfig,
} from './alerts.js';

const AGENT = 'leo';
const HUMAN = { name: 'boss', kind: 'human' as const };

let azizHome: string;
let stateDir: string;
let company: Company;
let journal: FileEventJournal;

/** Every event this test's `append` recorded, straight back off disk. */
async function journaledTypes(): Promise<string[]> {
  return (await journal.read()).map((event) => event.type);
}

async function journaled(type: string): Promise<Record<string, unknown>[]> {
  return (await journal.read()).filter((event) => event.type === type).map((event) => event.data);
}

/** The production append signature `journalBudgetThresholds` expects. */
function append(type: string, data: Record<string, unknown>): Promise<void> {
  return journal
    .append({ ts: new Date().toISOString(), agent: AGENT, type, data })
    .then(() => undefined);
}

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-budget-'));
  stateDir = join(azizHome, 'agents', AGENT, 'state');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });

  journal = FileEventJournal.create({
    filePath: join(stateDir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  company = new Company({
    dbPath: join(azizHome, 'company.sqlite'),
    journal: FileEventJournal.create({
      filePath: join(azizHome, 'company-audit.ndjson'),
      hmacKey: randomBytes(32),
    }),
  });
});

afterEach(async () => {
  company.close();
  await rm(azizHome, { recursive: true, force: true });
});

describe('crossedBudgetThresholds', () => {
  const thresholds = [0.8, 1.0];

  it('fires on the crossing and not on the turns that follow', () => {
    expect(crossedBudgetThresholds(7, 8.5, 10, thresholds)).toEqual([0.8]);
    // Still above 80 %, but 80 % was already crossed: silence.
    expect(crossedBudgetThresholds(8.5, 9, 10, thresholds)).toEqual([]);
  });

  it('reports every threshold a single large spend jumped over, in order', () => {
    expect(crossedBudgetThresholds(0, 12, 10, [0.5, 0.8, 1.0])).toEqual([0.5, 0.8, 1.0]);
  });

  it('says nothing while spend stays below the lowest threshold', () => {
    expect(crossedBudgetThresholds(0, 1, 10, thresholds)).toEqual([]);
  });

  it('treats reaching the cap exactly as crossing 100 %', () => {
    expect(crossedBudgetThresholds(9, 10, 10, thresholds)).toEqual([1]);
  });

  it('de-duplicates and sorts whatever the config listed', () => {
    expect(crossedBudgetThresholds(0, 10, 10, [1.0, 0.8, 0.8, 0.5])).toEqual([0.5, 0.8, 1.0]);
  });

  it('reports the highest threshold on a zero cap rather than dividing by zero', () => {
    // A cap of zero means "nothing is allowed": any spend is past everything.
    expect(crossedBudgetThresholds(0, 0.01, 0, thresholds)).toEqual([1]);
    expect(crossedBudgetThresholds(0, 0, 0, thresholds)).toEqual([]);
  });
});

describe('readBudgetsConfig', () => {
  it('falls back to the defaults when config.json does not exist', async () => {
    expect((await readBudgetsConfig(azizHome)).alert_thresholds).toEqual([
      ...BUDGET_DEFAULT_ALERT_THRESHOLDS,
    ]);
  });

  it('reads a real budgets section', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, budgets: { alert_thresholds: [0.5, 0.9] } }),
    );
    expect((await readBudgetsConfig(azizHome)).alert_thresholds).toEqual([0.5, 0.9]);
  });

  it('fails OPEN on an invalid section: a typo must not switch spend warnings off', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, budgets: { alert_thresholds: 'quatre-vingts pour cent' } }),
    );
    expect((await readBudgetsConfig(azizHome)).alert_thresholds).toEqual([
      ...BUDGET_DEFAULT_ALERT_THRESHOLDS,
    ]);
  });
});

describe('journalBudgetThresholds, against a real ledger', () => {
  async function setCaps(day: number, month: number): Promise<void> {
    await company.setBudget(HUMAN, AGENT, {
      per_task_usd: 1,
      per_day_usd: day,
      per_month_usd: month,
    });
  }

  /** Record a real spend and run the threshold pass exactly as the runtime does. */
  async function spend(usd: number): Promise<void> {
    const before = { day: company.spentToday(AGENT), month: company.spentThisMonth(AGENT) };
    await company.recordSpend(HUMAN, AGENT, usd, null);
    await journalBudgetThresholds({
      azizHome,
      stateDir,
      agent: AGENT,
      ledger: company,
      spentBeforeUsd: before,
      append,
    });
  }

  it('journals budget.threshold when the day window crosses 80 %', async () => {
    await setCaps(10, 1000);
    await spend(8.5);

    const events = await journaled('budget.threshold');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ window: 'day', threshold: 0.8, capUsd: 10, spentUsd: 8.5 });
  });

  it('does not repeat the same threshold on the next spend', async () => {
    await setCaps(10, 1000);
    await spend(8.5);
    await spend(0.5);
    expect(await journaled('budget.threshold')).toHaveLength(1);
  });

  it('journals both 80 % and 100 % when one spend jumps over both', async () => {
    await setCaps(10, 1000);
    await spend(10);
    expect((await journaled('budget.threshold')).map((data) => data['threshold'])).toEqual([
      0.8, 1,
    ]);
  });

  it('watches the MONTH window as well as the day', async () => {
    // A day cap high enough never to fire, so only the month can.
    await setCaps(1000, 10);
    await spend(9);
    const events = await journaled('budget.threshold');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ window: 'month', threshold: 0.8, capUsd: 10 });
  });

  it('fires for the day AND the month when both cross at once', async () => {
    await setCaps(10, 10);
    await spend(10);
    const windows = (await journaled('budget.threshold')).map((data) => data['window']);
    expect(windows).toEqual(['day', 'day', 'month', 'month']);
  });

  it('honours a custom threshold list from config.json', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, budgets: { alert_thresholds: [0.5] } }),
    );
    await setCaps(10, 1000);
    await spend(6);
    expect((await journaled('budget.threshold')).map((data) => data['threshold'])).toEqual([0.5]);
  });

  it('says nothing at all for an agent with no enforced budget row', async () => {
    await spend(100);
    expect(await journaledTypes()).not.toContain('budget.threshold');
  });

  it('persists what it announced, so a host restart does not re-announce it', async () => {
    await setCaps(10, 1000);
    await spend(8.5);

    const stateFile = join(stateDir, BUDGET_THRESHOLDS_FILE);
    const persisted = JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, string>;
    const day = new Date().toISOString().slice(0, 10);
    expect(Object.keys(persisted)).toContain(`day:${day}:0.8`);

    // A fresh pass, reading the same file back — as a restarted host would.
    await journalBudgetThresholds({
      azizHome,
      stateDir,
      agent: AGENT,
      ledger: company,
      spentBeforeUsd: { day: 0, month: 0 },
      append,
    });
    expect(await journaled('budget.threshold')).toHaveLength(1);
  });

  it('keys the map by period, so a new day starts announcing again', async () => {
    await setCaps(10, 1000);
    await spend(8.5);

    // Same ledger, same state file, but a day later: the key changes, so the
    // threshold is announced again — which is the point of a DAILY cap.
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await journalBudgetThresholds({
      azizHome,
      stateDir,
      agent: AGENT,
      ledger: company,
      spentBeforeUsd: { day: 0, month: 0 },
      append,
      now: tomorrow,
    });
    expect((await journaled('budget.threshold')).length).toBeGreaterThan(1);
  });

  it('never throws: a broken state directory is journaled, not raised', async () => {
    await setCaps(10, 1000);
    const before = { day: 0, month: 0 };
    await company.recordSpend(HUMAN, AGENT, 9, null);
    // A FILE where the state directory should be: writing the map is
    // impossible, and the pass must still not take the turn down with it.
    const brokenState = join(azizHome, 'pas-un-dossier');
    await writeFile(brokenState, 'x');

    await expect(
      journalBudgetThresholds({
        azizHome,
        stateDir: brokenState,
        agent: AGENT,
        ledger: company,
        spentBeforeUsd: before,
        append,
      }),
    ).resolves.toBeUndefined();
    expect(await journaledTypes()).toContain('budget.threshold.failed');
  });
});

describe('the 100 % cut-off itself', () => {
  it('Company.remaining reports the day exhausted, which is what refuses a spawn', async () => {
    await company.setBudget(HUMAN, AGENT, {
      per_task_usd: 1,
      per_day_usd: 2,
      per_month_usd: 1000,
    });
    await company.recordSpend(HUMAN, AGENT, 2, null);
    expect(company.remaining(AGENT)).toMatchObject({ day: 0 });
  });

  it('and reports the MONTH exhausted even when the day still has room', async () => {
    // The month window is the one an all-day-quiet agent hits at the end of a
    // busy month, and it must stop a spawn exactly like the day does.
    await company.setBudget(HUMAN, AGENT, {
      per_task_usd: 1,
      per_day_usd: 1000,
      per_month_usd: 5,
    });
    await company.recordSpend(HUMAN, AGENT, 5, null);
    const remaining = company.remaining(AGENT);
    expect(remaining?.month).toBe(0);
    expect(remaining?.day).toBeGreaterThan(0);
    // `task` is clamped by the exhausted month, which is what makes
    // `budgetRefusal` refuse rather than spawn with `--max-budget-usd 0`.
    expect(remaining?.task).toBe(0);
  });
});
