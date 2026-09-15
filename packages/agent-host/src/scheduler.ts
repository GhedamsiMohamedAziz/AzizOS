/**
 * Rhythm scheduler (phase 3, lot E — plan Décisions §3, Révision 2 §11).
 *
 * Fires `rhythm.schedule` entries (`{ cron, do }`, `agent.yaml`'s
 * `rhythmSchema` in `packages/core/src/schema.ts`) on real wall-clock cron
 * ticks, via `croner` (MIT, pinned in `stack.lock.json`). No home-grown cron
 * parser: croner accepts the standard 5-part form plus the 6-part
 * seconds-resolution form used by the real `scheduler.test.ts` suite.
 */

import { Cron } from 'croner';

/** One `rhythm.schedule` entry from `agent.yaml`. */
export interface RhythmScheduleEntry {
  cron: string;
  do: string;
}

/** Constructor options for {@link RhythmScheduler}. */
export interface RhythmSchedulerOptions {
  schedule: RhythmScheduleEntry[];
  /** Called with the `do` text of an entry every time its cron pattern fires. */
  onFire: (text: string) => void;
  /** IANA timezone the cron patterns are evaluated in. */
  timezone: string;
}

/**
 * Thrown by the {@link RhythmScheduler} constructor when a `cron` expression
 * in `schedule` is not a valid croner pattern.
 */
export class InvalidCronExpressionError extends Error {
  readonly cron: string;
  constructor(cron: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause);
    super(`invalid cron expression "${cron}": ${message}`, { cause });
    this.name = 'InvalidCronExpressionError';
    this.cron = cron;
  }
}

/**
 * Thrown by {@link RhythmScheduler.start} when an entry parses but has no
 * next occurrence at all — a fixed date already in the past, typically.
 *
 * Same reasoning as {@link InvalidCronExpressionError}: an entry that will
 * never fire is a mistake in `agent.yaml`, and it must surface at boot rather
 * than as a job that silently never runs.
 */
export class UnreachableScheduleEntryError extends Error {
  readonly crons: string[];
  constructor(crons: string[]) {
    super(`schedule entries with no next occurrence: ${crons.join(', ')}`);
    this.name = 'UnreachableScheduleEntryError';
    this.crons = crons;
  }
}

/** One entry's next due date, as reported by {@link RhythmScheduler.nextRuns}. */
export interface RhythmScheduleNextRun {
  cron: string;
  do: string;
  /** `null` while the scheduler is stopped. */
  nextRun: Date | null;
}

/**
 * Wraps one `Cron` job per `rhythm.schedule` entry. Every expression is
 * validated eagerly at construction time (croner parses its pattern
 * synchronously in its constructor) so a typo in `agent.yaml` surfaces
 * before the agent ever starts, not on the first missed tick.
 */
export class RhythmScheduler {
  private readonly entries: RhythmScheduleEntry[];
  private readonly onFire: (text: string) => void;
  private readonly timezone: string;
  private jobs: Cron[] = [];

  constructor(options: RhythmSchedulerOptions) {
    this.entries = options.schedule;
    this.onFire = options.onFire;
    this.timezone = options.timezone;
    // Validate every pattern up front, without starting anything yet: a job
    // created with `paused: true` still parses (and throws on) its pattern.
    for (const entry of this.entries) {
      try {
        new Cron(entry.cron, { timezone: this.timezone, paused: true });
      } catch (error) {
        throw new InvalidCronExpressionError(entry.cron, error);
      }
    }
  }

  /**
   * Start every schedule entry, and resolve once every one of them is
   * ARMED — i.e. croner has computed its first due date, which
   * {@link nextRuns} then reports.
   *
   * Returning a promise is what gives callers (and tests) a definite instant
   * after which a missed tick is a bug. Without it, "has the schedule
   * started?" had no answer, and the only way to find out was to poll for a
   * fire — which is exactly what a test was doing, with a 3.5 s window, for
   * an event that is deterministic once the jobs are armed.
   *
   * Idempotent — calling twice does not double-fire.
   *
   * @throws {UnreachableScheduleEntryError} when an entry parses but has no
   *   next occurrence.
   */
  start(): Promise<void> {
    if (this.jobs.length > 0) {
      return Promise.resolve();
    }
    // croner arms a job inside its own constructor, synchronously: by the end
    // of this `map` every entry either has a next due date or never will.
    this.jobs = this.entries.map(
      (entry) =>
        new Cron(entry.cron, { timezone: this.timezone, unref: true }, () => {
          this.onFire(entry.do);
        }),
    );
    const unreachable = this.nextRuns().filter((run) => run.nextRun === null);
    if (unreachable.length > 0) {
      this.stop();
      return Promise.reject(new UnreachableScheduleEntryError(unreachable.map((run) => run.cron)));
    }
    return Promise.resolve();
  }

  /**
   * The next due date of every entry, in `schedule` order. Empty while the
   * scheduler is stopped.
   */
  nextRuns(): RhythmScheduleNextRun[] {
    return this.jobs.map((job, index) => {
      const entry = this.entries[index];
      return {
        cron: entry?.cron ?? '',
        do: entry?.do ?? '',
        nextRun: job.nextRun(),
      };
    });
  }

  /** Stop every running job. Idempotent, and leaves no timer alive. */
  stop(): void {
    for (const job of this.jobs) {
      job.stop();
    }
    this.jobs = [];
  }
}
