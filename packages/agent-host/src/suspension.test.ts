import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearSuspension,
  readSuspension,
  RESUME_STALE_GRACE_MS,
  shouldResumeFromSuspension,
  writeSuspension,
  type Suspension,
} from './suspension.js';

describe('suspension read/write/clear', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-suspension-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('is null when there is no suspended.json', async () => {
    expect(await readSuspension(dir)).toBeNull();
  });

  it('round-trips through write/read, and clear removes it', async () => {
    const suspension: Suspension = {
      reason: 'subscription_limit',
      window: 'five_hour',
      since: '2026-09-07T10:00:00.000Z',
      resumeAt: '2026-09-07T15:00:00.000Z',
    };
    await writeSuspension(dir, suspension);
    expect(await readSuspension(dir)).toEqual(suspension);

    const raw = await readFile(join(dir, 'suspended.json'), 'utf8');
    expect(JSON.parse(raw)).toEqual(suspension);

    await clearSuspension(dir);
    expect(await readSuspension(dir)).toBeNull();
  });

  it('clear is idempotent (no file to remove)', async () => {
    await expect(clearSuspension(dir)).resolves.toBeUndefined();
  });

  it('treats a malformed file as absent', async () => {
    await writeSuspension(dir, {
      reason: 'subscription_limit',
      window: 'five_hour',
      since: 'x',
      resumeAt: 'y',
    });
    // Corrupt it after the fact.
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'suspended.json'), 'not json', 'utf8');
    expect(await readSuspension(dir)).toBeNull();
  });

  it('rejects an unknown window value', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(
      join(dir, 'suspended.json'),
      JSON.stringify({
        reason: 'subscription_limit',
        window: 'nonsense',
        since: 'x',
        resumeAt: 'y',
      }),
      'utf8',
    );
    expect(await readSuspension(dir)).toBeNull();
  });
});

describe('shouldResumeFromSuspension', () => {
  const suspension = (window: Suspension['window'], resumeAt: string): Suspension => ({
    reason: 'subscription_limit',
    window,
    since: '2026-09-07T10:00:00.000Z',
    resumeAt,
  });

  it('never resumes before resumeAt, whatever the cache says', () => {
    const now = new Date('2026-09-07T14:59:00.000Z');
    expect(
      shouldResumeFromSuspension(
        suspension('five_hour', '2026-09-07T15:00:00.000Z'),
        { available: true, fiveHour: { usedPct: 0, resetsAt: now.toISOString() } },
        now,
      ),
    ).toBe(false);
  });

  it('resumes once the cache shows the matching window below 100%', () => {
    const resumeAt = '2026-09-07T15:00:00.000Z';
    const now = new Date(resumeAt);
    expect(
      shouldResumeFromSuspension(
        suspension('five_hour', resumeAt),
        { available: true, fiveHour: { usedPct: 40, resetsAt: resumeAt } },
        now,
      ),
    ).toBe(true);
  });

  it('stays suspended when the cache still reports the window at 100%', () => {
    const resumeAt = '2026-09-07T15:00:00.000Z';
    const now = new Date(new Date(resumeAt).getTime() + 60_000);
    expect(
      shouldResumeFromSuspension(
        suspension('five_hour', resumeAt),
        { available: true, fiveHour: { usedPct: 100, resetsAt: resumeAt } },
        now,
      ),
    ).toBe(false);
  });

  it('an unrelated window in the cache is not evidence for a five_hour suspension', () => {
    const resumeAt = '2026-09-07T15:00:00.000Z';
    const now = new Date(resumeAt);
    expect(
      shouldResumeFromSuspension(
        suspension('five_hour', resumeAt),
        { available: true, sevenDay: { usedPct: 0, resetsAt: resumeAt } },
        now,
      ),
    ).toBe(false);
  });

  it('an "unknown" window resumes off EITHER reported window', () => {
    const resumeAt = '2026-09-07T15:00:00.000Z';
    const now = new Date(resumeAt);
    expect(
      shouldResumeFromSuspension(
        suspension('unknown', resumeAt),
        { available: true, sevenDay: { usedPct: 12, resetsAt: resumeAt } },
        now,
      ),
    ).toBe(true);
  });

  it('with no cache at all, waits RESUME_STALE_GRACE_MS past resumeAt then resumes anyway', () => {
    const resumeAt = '2026-09-07T15:00:00.000Z';
    const resumeAtMs = new Date(resumeAt).getTime();

    expect(
      shouldResumeFromSuspension(
        suspension('unknown', resumeAt),
        { available: false },
        new Date(resumeAtMs + RESUME_STALE_GRACE_MS - 1),
      ),
    ).toBe(false);

    expect(
      shouldResumeFromSuspension(
        suspension('unknown', resumeAt),
        { available: false },
        new Date(resumeAtMs + RESUME_STALE_GRACE_MS + 1),
      ),
    ).toBe(true);
  });
});
