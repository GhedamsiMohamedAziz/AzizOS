import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  COMPANY_HMAC_KEY_FILE,
  COMPANY_SQLITE_FILE,
  ensureCompanyHmacKey,
  humanActor,
  openCompany,
} from './company-store.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-fleet-company-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('company store', () => {
  it('mints a 32-byte HMAC key at 0600 once, and reads it back afterwards', async () => {
    const first = await ensureCompanyHmacKey(home);
    expect(first).toHaveLength(32);
    expect((await stat(join(home, COMPANY_HMAC_KEY_FILE))).mode & 0o777).toBe(0o600);
    expect((await ensureCompanyHmacKey(home)).equals(first)).toBe(true);
    expect((await readFile(join(home, COMPANY_HMAC_KEY_FILE), 'utf8')).trim()).toBe(
      first.toString('hex'),
    );
  });

  it('opens a real company under $AZIZ_HOME and creates the home first', async () => {
    const company = await openCompany(join(home, 'fresh'));
    try {
      const goal = await company.createGoal(humanActor(), { title: 'G', why: 'W' });
      expect(company.getGoal(goal.id)?.title).toBe('G');
      await stat(join(home, 'fresh', COMPANY_SQLITE_FILE));
    } finally {
      company.close();
    }
  });

  it('acts as a human named after the OS account', () => {
    expect(humanActor().kind).toBe('human');
    expect(humanActor().name.length).toBeGreaterThan(0);
  });
});
