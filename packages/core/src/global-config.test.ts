import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  BUDGET_DEFAULT_ALERT_THRESHOLDS,
  globalConfigSchema,
  readGlobalConfigDocument,
  readGlobalConfigSection,
} from './global-config.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-global-config-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('readGlobalConfigDocument', () => {
  it('is absent without a file, unreadable on bad JSON, and a document otherwise', async () => {
    expect(await readGlobalConfigDocument(home)).toEqual({ kind: 'absent' });
    await writeFile(join(home, 'config.json'), '{not json');
    expect((await readGlobalConfigDocument(home)).kind).toBe('unreadable');
    await writeFile(join(home, 'config.json'), '{"version":1,"createdAt":"x"}');
    expect(await readGlobalConfigDocument(home)).toEqual({
      kind: 'document',
      value: { version: 1, createdAt: 'x' },
    });
  });
});

describe('readGlobalConfigSection', () => {
  it('reports absent, invalid and ok per section, never throwing', async () => {
    expect(await readGlobalConfigSection(home, 'alerts')).toEqual({ kind: 'absent' });
    await writeFile(
      join(home, 'config.json'),
      JSON.stringify({
        version: 1,
        createdAt: 'x',
        alerts: { slack_user: 'U1', agent: 'leo' },
        budgets: { alert_thresholds: [5] },
        watch: { interval_ms: 'soon' },
      }),
    );
    expect(await readGlobalConfigSection(home, 'alerts')).toEqual({
      kind: 'ok',
      value: { slack_user: 'U1', agent: 'leo', min_severity: 'info' },
    });
    const budgets = await readGlobalConfigSection(home, 'budgets');
    expect(budgets.kind).toBe('invalid');
    if (budgets.kind === 'invalid') expect(budgets.issues).toContain('alert_thresholds.0');
    expect((await readGlobalConfigSection(home, 'watch')).kind).toBe('invalid');
    expect(await readGlobalConfigSection(home, 'otel')).toEqual({ kind: 'absent' });
    await writeFile(join(home, 'config.json'), '[1,2]');
    expect(await readGlobalConfigSection(home, 'otel')).toEqual({ kind: 'absent' });
  });
});

describe('globalConfigSchema', () => {
  it('keeps unknown root keys (loose root) and applies section defaults', () => {
    const parsed = globalConfigSchema.parse({
      version: 1,
      createdAt: 'x',
      budgets: {},
      future_key: { anything: true },
    });
    expect(parsed['future_key']).toEqual({ anything: true });
    expect(parsed.budgets?.alert_thresholds).toEqual([...BUDGET_DEFAULT_ALERT_THRESHOLDS]);
  });

  it('refuses a root that is not version 1', () => {
    expect(globalConfigSchema.safeParse({ version: 2, createdAt: 'x' }).success).toBe(false);
  });
});
