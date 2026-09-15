/**
 * The Slack channel-name cache, against a REAL file in a temporary
 * `$AZIZ_HOME`.
 *
 * `resolveChannelNames` is the only function here that would talk to Slack,
 * and it is exercised only on the paths that must NOT: a fresh cache entry
 * short-circuits it before any request, and no test here fabricates a Slack
 * response. The network path itself is proven by the live dashboard, not by a
 * stub pretending to be `slack.com` — a fake `conversations.info` would test
 * the fake.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CHANNEL_CACHE_TTL_MS,
  readChannelNameCache,
  resolveChannelNames,
} from './slack-channels.js';

let azizHome: string;
const NOW = 1_800_000_000_000;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-slack-cache-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

async function writeCache(content: unknown): Promise<void> {
  await mkdir(join(azizHome, 'cache'), { recursive: true });
  await writeFile(join(azizHome, 'cache', 'slack-channels.json'), JSON.stringify(content));
}

describe('readChannelNameCache', () => {
  it('answers nothing on a home with no cache at all', async () => {
    expect(await readChannelNameCache(azizHome, ['C1'], NOW)).toEqual({});
  });

  it('answers nothing, rather than throwing, on a corrupt cache', async () => {
    await mkdir(join(azizHome, 'cache'), { recursive: true });
    await writeFile(join(azizHome, 'cache', 'slack-channels.json'), 'not json at all');
    expect(await readChannelNameCache(azizHome, ['C1'], NOW)).toEqual({});
  });

  it('returns a fresh name and skips a stale one', async () => {
    await writeCache({
      C_FRESH: { name: 'produit', at: NOW - 1000 },
      C_STALE: { name: 'ancien', at: NOW - CHANNEL_CACHE_TTL_MS - 1000 },
    });
    expect(await readChannelNameCache(azizHome, ['C_FRESH', 'C_STALE'], NOW)).toEqual({
      C_FRESH: 'produit',
    });
  });

  it('omits a NEGATIVE entry, so the caller shows the id', async () => {
    // `null` means "Slack refused this id" — a real, cached fact, and NOT a
    // name to display.
    await writeCache({ C_UNKNOWN: { name: null, at: NOW } });
    expect(await readChannelNameCache(azizHome, ['C_UNKNOWN'], NOW)).toEqual({});
  });

  it('never reads the file at all for an empty id list', async () => {
    await writeCache({ C1: { name: 'x', at: NOW } });
    expect(await readChannelNameCache(azizHome, [], NOW)).toEqual({});
  });
});

describe('resolveChannelNames', () => {
  it('serves a fresh cache WITHOUT any network call', async () => {
    await writeCache({ C1: { name: 'produit', at: NOW - 1000 } });
    // A bogus token: reaching the network with it would fail, and the result
    // below proves nothing was reached.
    expect(await resolveChannelNames(azizHome, ['C1'], 'xoxb-not-a-real-token', NOW)).toEqual({
      C1: 'produit',
    });
    // And the file is untouched — nothing was re-learned.
    const raw = JSON.parse(
      await readFile(join(azizHome, 'cache', 'slack-channels.json'), 'utf8'),
    ) as Record<string, { at: number }>;
    expect(raw['C1']!.at).toBe(NOW - 1000);
  });

  it('does nothing at all for an empty id list', async () => {
    expect(await resolveChannelNames(azizHome, [], 'xoxb-x', NOW)).toEqual({});
    await expect(
      readFile(join(azizHome, 'cache', 'slack-channels.json'), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
