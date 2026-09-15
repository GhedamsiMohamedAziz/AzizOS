import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readClaudeStatusCache } from './claude-status-cache.js';

describe('readClaudeStatusCache', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-claude-status-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reports unavailable when the cache directory does not exist', async () => {
    expect(await readClaudeStatusCache(join(dir, 'no-such-dir'))).toEqual({ available: false });
  });

  it('reports unavailable when the directory holds no stdin.*.json file', async () => {
    await writeFile(join(dir, 'other.json'), '{}', 'utf8');
    expect(await readClaudeStatusCache(dir)).toEqual({ available: false });
  });

  it('parses model, context window, cost and both rate-limit windows from the freshest file', async () => {
    const resetsAtFiveHour = Math.floor(Date.now() / 1000) + 3600;
    const resetsAtSevenDay = Math.floor(Date.now() / 1000) + 86_400;
    await writeFile(
      join(dir, 'stdin.session-a.json'),
      JSON.stringify({
        model: { display_name: 'Sonnet 5' },
        version: '2.1.261',
        session_name: 'demo',
        context_window: { used_percentage: 42.4 },
        cost: { total_cost_usd: 1.2345, total_duration_ms: 90_000 },
        rate_limits: {
          five_hour: { used_percentage: 63.7, resets_at: resetsAtFiveHour },
          seven_day: { used_percentage: 11.1, resets_at: resetsAtSevenDay },
        },
      }),
      'utf8',
    );

    const result = await readClaudeStatusCache(dir);
    expect(result.available).toBe(true);
    expect(result.model).toBe('Sonnet 5');
    expect(result.version).toBe('2.1.261');
    expect(result.sessionName).toBe('demo');
    expect(result.contextUsedPct).toBe(42);
    expect(result.sessionMinutes).toBe(2);
    expect(result.sessionCostUsd).toBe(1.23);
    expect(result.fiveHour).toEqual({
      usedPct: 64,
      resetsAt: new Date(resetsAtFiveHour * 1000).toISOString(),
    });
    expect(result.sevenDay).toEqual({
      usedPct: 11,
      resetsAt: new Date(resetsAtSevenDay * 1000).toISOString(),
    });
    expect(result.activeSessions).toBe(1);
  });

  it('picks the most recently modified session file as the freshest', async () => {
    await writeFile(join(dir, 'stdin.old.json'), JSON.stringify({ session_name: 'stale' }), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 15));
    await writeFile(join(dir, 'stdin.new.json'), JSON.stringify({ session_name: 'fresh' }), 'utf8');

    const result = await readClaudeStatusCache(dir);
    expect(result.sessionName).toBe('fresh');
  });

  it('degrades to unavailable on unparseable JSON rather than throwing', async () => {
    await writeFile(join(dir, 'stdin.broken.json'), 'not json', 'utf8');
    expect(await readClaudeStatusCache(dir)).toEqual({ available: false });
  });
});
