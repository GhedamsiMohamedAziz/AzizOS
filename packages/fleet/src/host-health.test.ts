import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  heartbeatAgeMs,
  isUnhealthy,
  lastJournalEventAgeMs,
  UNHEALTHY_HEARTBEAT_AGE_MS,
  UNHEALTHY_JOURNAL_AGE_MS,
} from './host-health.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-fleet-health-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('lastJournalEventAgeMs', () => {
  it('is null without a journal, and null for a journal with no timestamp', async () => {
    const path = join(dir, 'audit.ndjson');
    expect(await lastJournalEventAgeMs(path, 1_000)).toBeNull();
    await writeFile(path, '{"type":"x"}\n');
    expect(await lastJournalEventAgeMs(path, 1_000)).toBeNull();
  });

  it('reads the LAST parseable ts and tolerates a torn final line', async () => {
    const path = join(dir, 'audit.ndjson');
    const t1 = new Date(10_000).toISOString();
    const t2 = new Date(20_000).toISOString();
    await writeFile(path, `{"ts":"${t1}"}\n{"ts":"${t2}"}\n{"ts":"2026-`);
    expect(await lastJournalEventAgeMs(path, 25_000)).toBe(5_000);
  });
});

describe('heartbeatAgeMs', () => {
  it('is null without a heartbeat file, and the mtime age with one', async () => {
    const stateDir = join(dir, 'state');
    await mkdir(stateDir);
    expect(await heartbeatAgeMs({ stateDir }, 1_000)).toBeNull();
    const beat = join(stateDir, 'heartbeat');
    await writeFile(beat, '');
    await utimes(beat, new Date(50_000), new Date(50_000));
    expect(await heartbeatAgeMs({ stateDir }, 80_000)).toBe(30_000);
  });
});

describe('isUnhealthy', () => {
  it('needs BOTH signals stale: a live-but-quiet host is not unhealthy', () => {
    expect(isUnhealthy(UNHEALTHY_JOURNAL_AGE_MS + 1, 0)).toBe(false);
    expect(isUnhealthy(0, UNHEALTHY_HEARTBEAT_AGE_MS + 1)).toBe(false);
    expect(isUnhealthy(UNHEALTHY_JOURNAL_AGE_MS + 1, UNHEALTHY_HEARTBEAT_AGE_MS + 1)).toBe(true);
    expect(isUnhealthy(null, null)).toBe(true);
  });
});
