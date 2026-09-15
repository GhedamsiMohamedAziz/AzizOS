import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DeferredQueue,
  isWithinActiveHours,
  nextActiveHoursOpen,
  ProactiveThrottle,
} from './presence.js';

describe('isWithinActiveHours', () => {
  const cases: Array<{
    name: string;
    activeHours: string;
    iso: string;
    timezone: string;
    expected: boolean;
  }> = [
    {
      name: 'inside a same-day window',
      activeHours: '09:00-18:00',
      iso: '2026-01-05T12:00:00.000Z',
      timezone: 'UTC',
      expected: true,
    },
    {
      name: 'before a same-day window',
      activeHours: '09:00-18:00',
      iso: '2026-01-05T08:00:00.000Z',
      timezone: 'UTC',
      expected: false,
    },
    {
      name: 'exactly at the window end is exclusive',
      activeHours: '09:00-18:00',
      iso: '2026-01-05T18:00:00.000Z',
      timezone: 'UTC',
      expected: false,
    },
    {
      name: 'exactly at the window start is inclusive',
      activeHours: '09:00-18:00',
      iso: '2026-01-05T09:00:00.000Z',
      timezone: 'UTC',
      expected: true,
    },
    {
      name: 'a window crossing midnight, late evening side',
      activeHours: '22:00-06:00',
      iso: '2026-01-05T23:30:00.000Z',
      timezone: 'UTC',
      expected: true,
    },
    {
      name: 'a window crossing midnight, early morning side',
      activeHours: '22:00-06:00',
      iso: '2026-01-05T03:00:00.000Z',
      timezone: 'UTC',
      expected: true,
    },
    {
      name: 'a window crossing midnight, outside it',
      activeHours: '22:00-06:00',
      iso: '2026-01-05T12:00:00.000Z',
      timezone: 'UTC',
      expected: false,
    },
    {
      name: 'equal bounds means always active',
      activeHours: '08:00-08:00',
      iso: '2026-01-05T02:00:00.000Z',
      timezone: 'UTC',
      expected: true,
    },
    {
      name: 'a non-UTC timezone shifts the local hour (Tokyo, UTC+9)',
      // 23:30 UTC == 08:30 next day in Asia/Tokyo, inside 09:00-18:00 local? no -> 08:30 < 09:00
      activeHours: '09:00-18:00',
      iso: '2026-01-05T23:30:00.000Z',
      timezone: 'Asia/Tokyo',
      expected: false,
    },
    {
      name: 'a non-UTC timezone shifts the local hour (Tokyo, UTC+9, inside)',
      // 01:30 UTC == 10:30 same day in Asia/Tokyo, inside 09:00-18:00
      activeHours: '09:00-18:00',
      iso: '2026-01-05T01:30:00.000Z',
      timezone: 'Asia/Tokyo',
      expected: true,
    },
    {
      name: 'a negative-offset timezone (America/New_York, UTC-5 in January)',
      // 13:30 UTC == 08:30 EST, before 09:00-18:00
      activeHours: '09:00-18:00',
      iso: '2026-01-05T13:30:00.000Z',
      timezone: 'America/New_York',
      expected: false,
    },
  ];

  it.each(cases)('$name', ({ activeHours, iso, timezone, expected }) => {
    expect(isWithinActiveHours(activeHours, new Date(iso), timezone)).toBe(expected);
  });

  it('rejects a malformed window', () => {
    expect(() => isWithinActiveHours('not-a-window', new Date(), 'UTC')).toThrow();
  });
});

describe('nextActiveHoursOpen', () => {
  it('returns "from" itself when already inside the window', () => {
    const from = new Date('2026-01-05T12:00:00.000Z');
    const opened = nextActiveHoursOpen('09:00-18:00', from, 'UTC');
    expect(opened.getTime()).toBe(from.getTime());
  });

  it('finds the next opening across a same-day gap', () => {
    const from = new Date('2026-01-05T07:00:00.000Z');
    const opened = nextActiveHoursOpen('09:00-18:00', from, 'UTC');
    expect(opened.toISOString()).toBe('2026-01-05T09:00:00.000Z');
  });

  it('finds the next opening across midnight for a crossing window already active', () => {
    const from = new Date('2026-01-05T23:00:00.000Z');
    // Already inside 22:00-06:00 at 23:00, so it returns "from".
    const opened = nextActiveHoursOpen('22:00-06:00', from, 'UTC');
    expect(opened.getTime()).toBe(from.getTime());
  });

  it('finds the next opening when currently outside a crossing window', () => {
    const from = new Date('2026-01-05T12:00:00.000Z');
    const opened = nextActiveHoursOpen('22:00-06:00', from, 'UTC');
    expect(opened.toISOString()).toBe('2026-01-05T22:00:00.000Z');
  });
});

describe('ProactiveThrottle', () => {
  let dir: string;
  let statePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-throttle-'));
    statePath = join(dir, 'state', 'proactive.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('allows up to maxPerHour sends within a rolling hour, then blocks', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 2, statePath });
    const t0 = new Date('2026-01-05T10:00:00.000Z');
    expect(throttle.canSend(t0)).toBe(true);
    throttle.record(t0);
    const t1 = new Date('2026-01-05T10:10:00.000Z');
    expect(throttle.canSend(t1)).toBe(true);
    throttle.record(t1);
    const t2 = new Date('2026-01-05T10:20:00.000Z');
    expect(throttle.canSend(t2)).toBe(false);
  });

  it('slides the window: an old send falls out after 1h and frees a slot', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    const t0 = new Date('2026-01-05T10:00:00.000Z');
    throttle.record(t0);
    const justUnder = new Date('2026-01-05T10:59:59.000Z');
    expect(throttle.canSend(justUnder)).toBe(false);
    const justOver = new Date('2026-01-05T11:00:01.000Z');
    expect(throttle.canSend(justOver)).toBe(true);
  });

  it('persists the sliding window to statePath and reloads it across instances', async () => {
    const first = new ProactiveThrottle({ maxPerHour: 1, statePath });
    const t0 = new Date('2026-01-05T10:00:00.000Z');
    first.record(t0);

    const raw = await readFile(statePath, 'utf8');
    expect(JSON.parse(raw)).toEqual({ timestampsMs: [t0.getTime()] });

    const second = new ProactiveThrottle({ maxPerHour: 1, statePath });
    expect(second.canSend(new Date('2026-01-05T10:30:00.000Z'))).toBe(false);
    expect(second.canSend(new Date('2026-01-05T11:00:01.000Z'))).toBe(true);
  });

  it('starts from an empty window when statePath does not exist yet', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    expect(throttle.canSend(new Date())).toBe(true);
  });

  it('creates the state directory with mode 0700, not the process umask (B1)', async () => {
    // `statePath` lives under a `state/` subdirectory that does not exist
    // yet at this point -- persist() must create it and force 0700 rather
    // than inherit whatever the umask happens to be (commonly 0755).
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    throttle.record(new Date('2026-01-05T10:00:00.000Z'));

    const st = await stat(dirname(statePath));
    expect(st.mode & 0o777).toBe(0o700);
  });

  it('nextSlotAt reports when the oldest send falls out of the window', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    const t0 = new Date('2026-01-05T10:00:00.000Z');
    throttle.record(t0);
    expect(throttle.nextSlotAt(new Date('2026-01-05T10:30:00.000Z')).toISOString()).toBe(
      '2026-01-05T11:00:00.000Z',
    );
  });
});

describe('DeferredQueue', () => {
  let dir: string;
  let statePath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-deferred-'));
    statePath = join(dir, 'proactive.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sends immediately when inside active hours and under the throttle', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 3, statePath });
    const queue = new DeferredQueue('09:00-18:00', 'UTC', throttle);
    const decision = queue.decide(new Date('2026-01-05T12:00:00.000Z'));
    expect(decision).toEqual({ sendNow: true });
  });

  it('defers until active hours open when outside the window', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 3, statePath });
    const queue = new DeferredQueue('09:00-18:00', 'UTC', throttle);
    const decision = queue.decide(new Date('2026-01-05T20:00:00.000Z'));
    expect(decision.sendNow).toBe(false);
    if (!decision.sendNow) {
      expect(decision.reason).toBe('outside_active_hours');
      expect(decision.releaseAt.toISOString()).toBe('2026-01-06T09:00:00.000Z');
    }
  });

  it('defers until a throttle slot frees up when inside active hours but throttled', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    const queue = new DeferredQueue('09:00-18:00', 'UTC', throttle);
    const at = new Date('2026-01-05T10:00:00.000Z');
    expect(queue.decide(at)).toEqual({ sendNow: true });
    // `decide` no longer consumes: the caller commits once the message was
    // actually accepted (see `HostRhythm.emitProactive`).
    queue.commit(at);

    const second = queue.decide(new Date('2026-01-05T10:05:00.000Z'));
    expect(second.sendNow).toBe(false);
    if (!second.sendNow) {
      expect(second.reason).toBe('throttled');
      expect(second.releaseAt.toISOString()).toBe('2026-01-05T11:00:00.000Z');
    }
  });

  it('decide() consumes nothing: only commit() spends a slot', () => {
    const throttle = new ProactiveThrottle({ maxPerHour: 1, statePath });
    const queue = new DeferredQueue('09:00-18:00', 'UTC', throttle);
    const at = new Date('2026-01-05T10:00:00.000Z');

    // Ten decisions, no commit: the single slot is still free afterwards.
    for (let i = 0; i < 10; i += 1) {
      expect(queue.decide(at)).toEqual({ sendNow: true });
    }
    expect(throttle.remaining(at)).toBe(1);

    queue.commit(at);
    expect(throttle.remaining(at)).toBe(0);
    expect(queue.decide(at).sendNow).toBe(false);
  });
});
