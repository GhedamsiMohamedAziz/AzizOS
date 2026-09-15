/**
 * Subscription-limit resilience (phase 8), as one collaborator of
 * `AgentRuntime` (ADR-0019 §3, extracted without changing a line of
 * behaviour): the in-memory mirror of `state/suspended.json`, its loading at
 * start, the detection → suspension step a `rate_limited` verdict triggers,
 * and the heartbeat-driven resume that consults only the local statusline
 * cache.
 *
 * Parking the deferred messages and posting the notice stay in the runtime:
 * they touch the inbox and the channel of the turn being run.
 */

import type { ChannelPort } from '@aziz/core';

import { readClaudeStatusCache } from '../claude-status-cache.js';
import {
  clearSuspension,
  readSuspension,
  shouldResumeFromSuspension,
  writeSuspension,
  type Suspension,
  type SuspensionWindow,
} from '../suspension.js';

/** `HH:MM` (UTC) from an ISO-8601 instant, for the subscription-limit notice. */
export function formatResumeHourUtc(iso: string): string {
  const date = new Date(iso);
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * The notice posted once, on the origin channel, when a turn suspends the
 * agent on a subscription limit (task point 1d).
 */
export function subscriptionLimitNotice(resumeAtIso: string): string {
  return `Limite d'abonnement atteinte — je reprends vers ${formatResumeHourUtc(resumeAtIso)} (UTC)`;
}

/**
 * At least half an hour: applied uniformly (not only on the documented
 * re-suspension case) because a statusline reset that lands sooner than
 * that is exactly the kind of edge case a growing subscription-limit
 * incident produces stale/borderline numbers for, and resuming into the
 * same wall thirty seconds later is a worse failure than waiting a little
 * longer for a reset that, in practice, is always hours (5h/7d windows)
 * away anyway.
 */
const MIN_SUSPENSION_MS = 30 * 60 * 1000;

/** What the runtime hands a {@link RateLimitSuspension}. */
export interface RateLimitSuspensionDeps {
  readonly stateDir: string;
  /** Where Claude Code's statusline cache lives (`stdin.<session>.json` files). */
  readonly claudeHudCacheDir: string;
  readonly channel: ChannelPort | null;
  /** `AgentRuntime.append`: one journal line, stamped with the agent name. */
  readonly journal: (type: string, data: Record<string, unknown>) => Promise<void>;
}

export class RateLimitSuspension {
  private readonly deps: RateLimitSuspensionDeps;
  /**
   * In-memory mirror of `state/suspended.json`. `null` means "not suspended".
   * This is the value every hot-path check reads — never a synchronous re-read
   * of the file — and it is loaded from disk by {@link load} (crash/restart
   * recovery) and kept in step with the file by {@link suspend} and
   * {@link resume}, the only two writers.
   */
  private current: Suspension | null = null;

  constructor(deps: RateLimitSuspensionDeps) {
    this.deps = deps;
  }

  /**
   * Read `state/suspended.json` once, at start. This is the ONE place that
   * reads the file, so a host killed while suspended comes back still
   * refusing to open a session rather than forgetting the wall was there.
   */
  async load(): Promise<void> {
    this.current = await readSuspension(this.deps.stateDir);
  }

  /** True while the agent is suspended on a subscription limit. */
  isSuspended(): boolean {
    return this.current !== null;
  }

  /** The current suspension, for `/api/agents` and `aziz status` — `null` when not suspended. */
  info(): Suspension | null {
    return this.current;
  }

  /**
   * Detection -> suspension (task point 1). Called from {@link runTurn} the
   * moment a turn's verdict is `rate_limited` — see
   * {@link "./autonomy.js".isRateLimitError}, the same detector `runTurn`
   * already used to name the `session.rate_limited` journal event, reused
   * here rather than re-implemented.
   *
   * Picks `resumeAt` from the local statusline cache when it names an
   * EXHAUSTED window (`usedPct >= 100`) resetting in the future — the
   * nearest such window wins, and its name becomes {@link Suspension.window}
   * — else falls back to `now + 30m` with `window: 'unknown'`. Either way the
   * result is floored at `now + `{@link MIN_SUSPENSION_MS} (see its own doc).
   *
   * @returns The suspension just written (also the new value of
   *   {@link current}).
   */
  async suspend(now: Date = new Date()): Promise<Suspension> {
    const cache = await readClaudeStatusCache(this.deps.claudeHudCacheDir).catch(() => ({
      available: false as const,
    }));
    const windows: Array<{ name: SuspensionWindow; usedPct: number; resetsAt: string }> = [];
    if (cache.available) {
      if (cache.fiveHour !== undefined) {
        windows.push({
          name: 'five_hour',
          usedPct: cache.fiveHour.usedPct,
          resetsAt: cache.fiveHour.resetsAt,
        });
      }
      if (cache.sevenDay !== undefined) {
        windows.push({
          name: 'seven_day',
          usedPct: cache.sevenDay.usedPct,
          resetsAt: cache.sevenDay.resetsAt,
        });
      }
    }
    const nowMs = now.getTime();
    const exhausted = windows
      .filter((w) => w.usedPct >= 100 && new Date(w.resetsAt).getTime() > nowMs)
      .sort((a, b) => new Date(a.resetsAt).getTime() - new Date(b.resetsAt).getTime());
    const nearest = exhausted[0];

    const fallbackResumeAt = new Date(nowMs + MIN_SUSPENSION_MS);
    const resumeAtMs = Math.max(
      nearest === undefined ? fallbackResumeAt.getTime() : new Date(nearest.resetsAt).getTime(),
      fallbackResumeAt.getTime(),
    );

    const suspension: Suspension = {
      reason: 'subscription_limit',
      window: nearest?.name ?? 'unknown',
      since: now.toISOString(),
      resumeAt: new Date(resumeAtMs).toISOString(),
    };
    this.current = suspension;
    await writeSuspension(this.deps.stateDir, suspension);
    await this.deps.journal('agent.suspended', {
      window: suspension.window,
      resumeAt: suspension.resumeAt,
    });
    try {
      await this.deps.channel?.setStatus('Suspendu — limite d’abonnement', ':zzz:');
    } catch {
      // Presence is a nicety; a channel error here must never block the
      // suspension itself from taking effect.
    }
    return suspension;
  }

  /**
   * Reprise (task point 2), driven by {@link "./rhythm.js".HostRhythm}'s
   * heartbeat: a no-op unless the agent is suspended AND `now` has reached
   * `resumeAt`, in which case it consults ONLY the local statusline cache
   * (never a real `claude` probe session — see
   * {@link "./suspension.js".shouldResumeFromSuspension}) and lifts the
   * suspension when it looks safe to.
   *
   * Lifting clears {@link current} and `state/suspended.json` and journals
   * `agent.resumed`; it does NOT itself requeue the deferred messages or run
   * the drain — those are the heartbeat's OWN next stages
   * (`release`/`autonomy`/`drain`), which read {@link current} fresh and
   * therefore proceed normally once this returns.
   */
  async resume(now: Date = new Date()): Promise<void> {
    const suspension = this.current;
    if (suspension === null) {
      return;
    }
    const cache = await readClaudeStatusCache(this.deps.claudeHudCacheDir).catch(() => ({
      available: false as const,
    }));
    if (!shouldResumeFromSuspension(suspension, cache, now)) {
      return;
    }
    const suspendedForMs = now.getTime() - new Date(suspension.since).getTime();
    this.current = null;
    await clearSuspension(this.deps.stateDir);
    await this.deps.journal('agent.resumed', { suspendedForMs });
    try {
      await this.deps.channel?.setStatus('');
    } catch {
      // Same as above: presence is best-effort.
    }
  }
}
