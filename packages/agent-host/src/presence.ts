/**
 * Presence and rhythm gating (phase 3, lot E — plan Décision §5).
 *
 * Three independent pieces:
 *
 * - {@link isWithinActiveHours} — a pure function deciding whether "now", in
 *   a given IANA timezone, falls inside an `HH:MM-HH:MM` window (handles a
 *   window that crosses midnight).
 * - {@link ProactiveThrottle} — `max_proactive_per_hour`, a sliding one-hour
 *   window kept in memory and mirrored to a JSON file so the cap survives a
 *   host restart.
 * - {@link DeferredQueue} — combines both to decide whether an outbound
 *   proactive message leaves now or must wait, returning the instant it
 *   becomes eligible again.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Parse an `HH:MM` string into minutes since local midnight. Throws on a malformed string. */
function parseHHMM(value: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (match === null) {
    throw new Error(`invalid HH:MM time "${value}"`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`invalid HH:MM time "${value}"`);
  }
  return hour * 60 + minute;
}

/** Minutes since local midnight for `now`, as observed in `timezone`. */
function minutesInZone(now: Date, timezone: string): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(now);
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

/**
 * Whether `now` falls inside the `HH:MM-HH:MM` `activeHours` window, as
 * observed in `timezone`.
 *
 * A window whose end is earlier than (or equal to) its start (e.g.
 * `22:00-06:00`) is read as crossing midnight: it is active from the start
 * minute through 23:59, and again from 00:00 up to (excluding) the end
 * minute. `08:00-08:00` (equal bounds) is read as "always active" — the
 * conventional meaning of a zero-width active/inactive distinction.
 *
 * @param activeHours `agent.yaml`'s `autonomy.presence.active_hours`.
 * @param now The instant to test.
 * @param timezone IANA timezone the window is expressed in.
 */
export function isWithinActiveHours(activeHours: string, now: Date, timezone: string): boolean {
  const [startStr, endStr] = activeHours.split('-');
  if (startStr === undefined || endStr === undefined) {
    throw new Error(`invalid active_hours "${activeHours}", expected HH:MM-HH:MM`);
  }
  const start = parseHHMM(startStr);
  const end = parseHHMM(endStr);
  if (start === end) {
    return true;
  }
  const nowMinutes = minutesInZone(now, timezone);
  if (start < end) {
    return nowMinutes >= start && nowMinutes < end;
  }
  // Window crosses midnight.
  return nowMinutes >= start || nowMinutes < end;
}

/**
 * Find the next instant (at minute resolution, at or after `from`) at which
 * `isWithinActiveHours` turns true. Searches minute-by-minute for up to 25
 * hours — this runs only when a proactive message is about to be deferred,
 * never on a hot path, so simplicity wins over a closed-form timezone
 * calculation.
 *
 * @returns `from` itself when already inside the window.
 */
export function nextActiveHoursOpen(activeHours: string, from: Date, timezone: string): Date {
  const start = new Date(from);
  start.setSeconds(0, 0);
  const MAX_MINUTES = 25 * 60;
  for (let offset = 0; offset <= MAX_MINUTES; offset += 1) {
    const candidate = new Date(start.getTime() + offset * 60_000);
    if (isWithinActiveHours(activeHours, candidate, timezone)) {
      return candidate;
    }
  }
  // Unreachable for a well-formed window (every window opens at least once
  // within 24h), but never throw from a presence decision — fail open to
  // "now" rather than crash the caller.
  return start;
}

/** Persisted shape of a {@link ProactiveThrottle}'s state file. */
interface ProactiveThrottleState {
  timestampsMs: number[];
}

/** Constructor options for {@link ProactiveThrottle}. */
export interface ProactiveThrottleOptions {
  /** `autonomy.presence.max_proactive_per_hour`. */
  maxPerHour: number;
  /** Path to the JSON file the throttle's sliding window is mirrored to. */
  statePath: string;
}

/**
 * `max_proactive_per_hour` enforced over a sliding one-hour window kept in
 * memory and persisted to `statePath` (`state/proactive.json`) after every
 * mutation, so a host restart does not reset the cap for free.
 */
export class ProactiveThrottle {
  private readonly maxPerHour: number;
  private readonly statePath: string;
  private timestampsMs: number[];

  constructor(options: ProactiveThrottleOptions) {
    this.maxPerHour = options.maxPerHour;
    this.statePath = options.statePath;
    this.timestampsMs = ProactiveThrottle.load(this.statePath);
  }

  private static load(statePath: string): number[] {
    try {
      const raw = readFileSync(statePath, 'utf8');
      const parsed = JSON.parse(raw) as ProactiveThrottleState;
      return Array.isArray(parsed.timestampsMs) ? parsed.timestampsMs : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      // A corrupt/unreadable state file must never crash the host — start
      // from an empty window rather than block every proactive message.
      return [];
    }
  }

  private persist(): void {
    // Explicit 0700, not the process umask (threat model B1): matches the
    // rest of `$AZIZ_HOME` (`mkdirPrivate`, packages/cli/src/home.ts), and
    // `recursive: true` applies the mode to every directory level it has to
    // create.
    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const state: ProactiveThrottleState = { timestampsMs: this.timestampsMs };
    writeFileSync(this.statePath, JSON.stringify(state), { mode: 0o600 });
  }

  private prune(nowMs: number): void {
    const windowStart = nowMs - 60 * 60 * 1000;
    this.timestampsMs = this.timestampsMs.filter((ts) => ts > windowStart);
  }

  /** Whether one more proactive message may be sent right now. */
  canSend(now: Date): boolean {
    this.prune(now.getTime());
    return this.timestampsMs.length < this.maxPerHour;
  }

  /** Record that a proactive message was just sent (persisted immediately). */
  record(now: Date): void {
    this.prune(now.getTime());
    this.timestampsMs.push(now.getTime());
    this.persist();
  }

  /** How many sends remain in the current sliding window. */
  remaining(now: Date): number {
    this.prune(now.getTime());
    return Math.max(0, this.maxPerHour - this.timestampsMs.length);
  }

  /**
   * The earliest instant a slot frees up, when the window is currently full
   * — the oldest recorded send falling out of the trailing hour. Returns
   * `now` itself when a slot is already free.
   */
  nextSlotAt(now: Date): Date {
    this.prune(now.getTime());
    if (this.timestampsMs.length < this.maxPerHour) {
      return now;
    }
    const oldest = Math.min(...this.timestampsMs);
    return new Date(oldest + 60 * 60 * 1000);
  }
}

/** What {@link DeferredQueue.decide} returns for one outbound proactive message. */
export type DeferredDecision =
  | { sendNow: true }
  | { sendNow: false; releaseAt: Date; reason: 'outside_active_hours' | 'throttled' };

/**
 * Decides whether an outbound proactive message leaves immediately, or must
 * be deferred — and until when. Two independent gates, checked in order:
 * active hours first (no point counting against the throttle for a message
 * that cannot leave anyway), then the proactive throttle.
 *
 * {@link decide} is deliberately **read-only**: it consumes nothing. The slot
 * is taken by an explicit {@link commit}, which the caller performs only once
 * the message has actually been accepted by the inbox. Deciding and consuming
 * in one step would let a duplicate — a watcher re-reporting the same issue on
 * every 45 s poll, which the inbox's `INSERT OR IGNORE` collapses into nothing
 * — burn `max_proactive_per_hour` in a couple of minutes and defer the *next*,
 * genuinely new event for an hour.
 */
export class DeferredQueue {
  constructor(
    private readonly activeHours: string,
    private readonly timezone: string,
    private readonly throttle: ProactiveThrottle,
  ) {}

  /**
   * @param now The instant the message wants to leave.
   * @returns `{ sendNow: true }` or `{ sendNow: false, releaseAt, reason }`.
   *   Nothing is recorded; call {@link commit} once the message is accepted.
   */
  decide(now: Date): DeferredDecision {
    if (!isWithinActiveHours(this.activeHours, now, this.timezone)) {
      return {
        sendNow: false,
        releaseAt: nextActiveHoursOpen(this.activeHours, now, this.timezone),
        reason: 'outside_active_hours',
      };
    }
    if (!this.throttle.canSend(now)) {
      return {
        sendNow: false,
        releaseAt: this.throttle.nextSlotAt(now),
        reason: 'throttled',
      };
    }
    return { sendNow: true };
  }

  /**
   * Consume one proactive slot, after a {@link decide} that returned
   * `sendNow: true` AND a message the inbox actually accepted.
   */
  commit(now: Date): void {
    this.throttle.record(now);
  }
}
