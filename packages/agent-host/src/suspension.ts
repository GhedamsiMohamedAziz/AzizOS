/**
 * `state/suspended.json` — subscription-limit resilience (phase 8).
 *
 * When a `claude` session comes back `session.rate_limited` (the verdict
 * `runtime.ts` already detects — see {@link "./autonomy.js".isRateLimitError}),
 * the runtime does not fail the message: it parks the agent in `suspended`
 * state, recorded here, and the heartbeat ({@link "./rhythm.js".HostRhythm})
 * probes for the moment it can lift it, entirely from local state — never by
 * spending a real session to find out (see {@link shouldResumeFromSuspension}).
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ClaudeStatusCache } from './claude-status-cache.js';

/** Which subscription window a suspension was raised for. */
export type SuspensionWindow = 'five_hour' | 'seven_day' | 'unknown';

/** Persisted shape of `state/suspended.json`. */
export interface Suspension {
  reason: 'subscription_limit';
  window: SuspensionWindow;
  /** ISO-8601: when this suspension was raised. */
  since: string;
  /** ISO-8601: earliest instant the heartbeat may try to lift it. */
  resumeAt: string;
}

function suspensionPath(stateDir: string): string {
  return join(stateDir, 'suspended.json');
}

/** Read `state/suspended.json`, or `null` when absent, unreadable or malformed. */
export async function readSuspension(stateDir: string): Promise<Suspension | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(suspensionPath(stateDir), 'utf8'));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Partial<Suspension>;
  if (
    candidate.reason === 'subscription_limit' &&
    (candidate.window === 'five_hour' ||
      candidate.window === 'seven_day' ||
      candidate.window === 'unknown') &&
    typeof candidate.since === 'string' &&
    typeof candidate.resumeAt === 'string'
  ) {
    return {
      reason: 'subscription_limit',
      window: candidate.window,
      since: candidate.since,
      resumeAt: candidate.resumeAt,
    };
  }
  return null;
}

/** Write `state/suspended.json` (0600, inside the 0700 state dir), replacing any previous one. */
export async function writeSuspension(stateDir: string, suspension: Suspension): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(suspensionPath(stateDir), JSON.stringify(suspension), { mode: 0o600 });
}

/** Remove `state/suspended.json`. Idempotent — a missing file is not an error. */
export async function clearSuspension(stateDir: string): Promise<void> {
  await rm(suspensionPath(stateDir), { force: true });
}

/**
 * How long past `resumeAt` the heartbeat waits for statusline evidence
 * before lifting a suspension anyway (task point 2: "resumeAt dépassé de
 * plus de 5 min sans info"). A resume must never depend on a HUD cache file
 * existing — a headless/idle host may never have one — so this is the
 * fail-open floor once the reset instant itself has clearly passed.
 */
export const RESUME_STALE_GRACE_MS = 5 * 60 * 1000;

/**
 * The window's usage percentage from the cache, or `undefined` when the
 * cache carries nothing usable for `window`. For `'unknown'` (the suspension
 * was raised without a coherent reset time to pin it to a specific window),
 * either reported window is evidence: whichever one the cache has is checked.
 */
function relevantUsedPct(
  window: SuspensionWindow,
  cache: Pick<ClaudeStatusCache, 'available' | 'fiveHour' | 'sevenDay'>,
): number | undefined {
  if (!cache.available) return undefined;
  if (window === 'five_hour') return cache.fiveHour?.usedPct;
  if (window === 'seven_day') return cache.sevenDay?.usedPct;
  return (cache.fiveHour ?? cache.sevenDay)?.usedPct;
}

/**
 * Whether a suspension may be lifted RIGHT NOW, given the local statusline
 * cache — never a real `claude` probe session (task point 2: "NON — pas de
 * session de test qui coûte").
 *
 * `now` must already be at or past `suspension.resumeAt` (the heartbeat
 * checks that first); this only decides between "confirmed free" (cache says
 * the window is no longer fully used), "confirmed still limited" (cache says
 * 100%: stay suspended), and "no information" (no cache at all, or nothing
 * for this window), which resolves to "wait {@link RESUME_STALE_GRACE_MS}
 * past `resumeAt`, then resume anyway" — a host with no HUD cache must still
 * be able to come back.
 */
export function shouldResumeFromSuspension(
  suspension: Suspension,
  cache: Pick<ClaudeStatusCache, 'available' | 'fiveHour' | 'sevenDay'>,
  now: Date,
): boolean {
  const resumeAtMs = new Date(suspension.resumeAt).getTime();
  if (now.getTime() < resumeAtMs) return false;

  const usedPct = relevantUsedPct(suspension.window, cache);
  if (usedPct !== undefined) {
    return usedPct < 100;
  }
  return now.getTime() - resumeAtMs > RESUME_STALE_GRACE_MS;
}
