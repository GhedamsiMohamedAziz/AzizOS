import { describe, expect, it } from 'vitest';

import {
  InvalidCronExpressionError,
  RhythmScheduler,
  UnreachableScheduleEntryError,
} from './scheduler.js';

/**
 * Resolves on the Nth call, so a test waits for the fires it needs instead of
 * sleeping for however long it guesses they take.
 */
function firesCounter(n: number): { onFire: (text: string) => void; reached: Promise<void> } {
  const fired: string[] = [];
  let resolve!: () => void;
  const reached = new Promise<void>((r) => {
    resolve = r;
  });
  return {
    onFire: (text) => {
      fired.push(text);
      if (fired.length >= n) resolve();
    },
    reached,
  };
}

describe('RhythmScheduler (real croner)', () => {
  it('fires on real seconds-resolution cron ticks', async () => {
    const fired: string[] = [];
    const twice = firesCounter(2);
    const scheduler = new RhythmScheduler({
      schedule: [{ cron: '* * * * * *', do: 'tick' }],
      onFire: (text) => {
        fired.push(text);
        twice.onFire(text);
      },
      timezone: 'UTC',
    });

    await scheduler.start();
    try {
      // Two real ticks, awaited as the events they are. The test's own
      // timeout is the only bound; a fixed sleep was both the bound AND the
      // sample, which is what made it flake under load.
      await twice.reached;
    } finally {
      scheduler.stop();
    }

    expect(fired.length).toBeGreaterThanOrEqual(2);
    expect(fired.every((text) => text === 'tick')).toBe(true);
  }, 10_000);

  it('stops firing once stop() is called', async () => {
    const fired: string[] = [];
    const once = firesCounter(1);
    const scheduler = new RhythmScheduler({
      schedule: [{ cron: '* * * * * *', do: 'tick' }],
      onFire: (text) => {
        fired.push(text);
        once.onFire(text);
      },
      timezone: 'UTC',
    });

    await scheduler.start();
    await once.reached;
    scheduler.stop();
    const countAtStop = fired.length;
    // Asserting a NEGATIVE, so a window really is the mechanism here: what is
    // proven is that no tick lands in the 1.5 s (one and a half cron periods)
    // that follow the stop.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(fired.length).toBe(countAtStop);
    expect(scheduler.nextRuns()).toEqual([]);
  }, 10_000);

  it('runs multiple schedule entries independently', async () => {
    const fired: string[] = [];
    // One promise per entry, resolved by that entry's own first fire. No
    // polling loop and no fixed delay: `start()` says when the entries are
    // armed, `nextRuns()` says when each of them is due, and these say when
    // each of them actually fired.
    const firedOnce = new Map<string, () => void>();
    const awaitFire = (text: string): Promise<void> =>
      new Promise<void>((resolve) => firedOnce.set(text, resolve));
    const a = awaitFire('a');
    const b = awaitFire('b');

    const scheduler = new RhythmScheduler({
      schedule: [
        { cron: '* * * * * *', do: 'a' },
        { cron: '* * * * * *', do: 'b' },
      ],
      onFire: (text) => {
        fired.push(text);
        firedOnce.get(text)?.();
      },
      timezone: 'UTC',
    });

    await scheduler.start();
    try {
      // Armed means: croner computed a first due date for BOTH entries. The
      // second job is registered a few ms after the first, so their due dates
      // can land on different seconds -- which is why each is awaited on its
      // own event rather than on one shared deadline.
      const due = scheduler.nextRuns();
      expect(due.map((run) => run.do)).toEqual(['a', 'b']);
      for (const run of due) {
        expect(run.nextRun).toBeInstanceOf(Date);
      }
      await Promise.all([a, b]);
    } finally {
      scheduler.stop();
    }

    expect(fired).toContain('a');
    expect(fired).toContain('b');
  }, 10_000);

  it('is idempotent: calling start() twice does not double-fire', async () => {
    const fired: string[] = [];
    const once = firesCounter(1);
    const scheduler = new RhythmScheduler({
      schedule: [{ cron: '* * * * * *', do: 'tick' }],
      onFire: (text) => {
        fired.push(text);
        once.onFire(text);
      },
      timezone: 'UTC',
    });

    await scheduler.start();
    await scheduler.start();
    try {
      // One armed entry, not two: a duplicate job wired to the same
      // second-resolution cron is visible here directly, without having to
      // count fires over a guessed window.
      expect(scheduler.nextRuns()).toHaveLength(1);
      await once.reached;
    } finally {
      scheduler.stop();
    }

    // And the tick that really happened produced exactly one call.
    expect(fired).toEqual(['tick']);
  }, 10_000);

  it('throws a typed error on construction for an invalid cron expression', () => {
    expect(
      () =>
        new RhythmScheduler({
          schedule: [{ cron: 'not a cron expression', do: 'x' }],
          onFire: () => undefined,
          timezone: 'UTC',
        }),
    ).toThrow(InvalidCronExpressionError);
  });

  it('stringifies a non-Error cause instead of reading .message off it', () => {
    const error = new InvalidCronExpressionError('* * *', 'plain string cause');
    expect(error.message).toContain('plain string cause');
    expect(error.cron).toBe('* * *');
  });

  it('refuses to start an entry that parses but can never occur', async () => {
    // 30 February: croner accepts the pattern and then computes no next run
    // at all. A job that never fires is a mistake in `agent.yaml`, and it has
    // to surface at boot rather than as a schedule nobody notices is dead.
    const scheduler = new RhythmScheduler({
      schedule: [{ cron: '0 0 30 2 *', do: 'jamais' }],
      onFire: () => undefined,
      timezone: 'UTC',
    });

    await expect(scheduler.start()).rejects.toThrow(UnreachableScheduleEntryError);
    // Nothing was left armed behind the rejection.
    expect(scheduler.nextRuns()).toEqual([]);
  });

  it('validates every entry before starting any job', () => {
    expect(
      () =>
        new RhythmScheduler({
          schedule: [
            { cron: '0 9 * * *', do: 'valid' },
            { cron: '???', do: 'invalid' },
          ],
          onFire: () => undefined,
          timezone: 'UTC',
        }),
    ).toThrow(InvalidCronExpressionError);
  });
});
