/**
 * "Is this agent's host healthy?" -- one definition for `aziz status`,
 * `aziz watch` (which journals `watch.unhealthy`) and the dashboard's
 * `/healthz` (which counts `unhealthy` agents). Before this module the two
 * thresholds were written in two packages with a comment asking the reader
 * to keep them in sync by hand.
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { pathExists } from '@aziz/core';

/** A live host whose journal has been silent this long is suspect. */
export const UNHEALTHY_JOURNAL_AGE_MS = 10 * 60 * 1000;

/** A live host whose `state/heartbeat` is this stale is suspect. */
export const UNHEALTHY_HEARTBEAT_AGE_MS = 5 * 60 * 1000;

/**
 * Age (ms) of the last event in an agent's journal, or `null` when the
 * journal does not exist yet or holds no parseable timestamp. Tolerates a torn
 * last line (an append in progress) the same way every other reader does.
 */
export async function lastJournalEventAgeMs(
  journalPath: string,
  now: number,
): Promise<number | null> {
  if (!(await pathExists(journalPath))) return null;
  const raw = await readFile(journalPath, 'utf8');
  let lastTs: string | undefined;
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line) as { ts?: unknown };
      if (typeof parsed.ts === 'string') lastTs = parsed.ts;
    } catch {
      // Torn tail line: not this reader's job to police.
    }
  }
  return lastTs === undefined ? null : now - new Date(lastTs).getTime();
}

/** Age (ms) of `state/heartbeat`'s mtime, or `null` when the file does not exist. */
export async function heartbeatAgeMs(
  paths: { readonly stateDir: string },
  now: number,
): Promise<number | null> {
  try {
    const st = await stat(join(paths.stateDir, 'heartbeat'));
    return now - st.mtimeMs;
  } catch {
    return null;
  }
}

/** `aziz watch`'s definition of unhealthy: journal stale AND heartbeat stale (a live-but-quiet host may simply be idle). */
export function isUnhealthy(journalAgeMs: number | null, heartbeatAgeMs_: number | null): boolean {
  const journalStale = journalAgeMs === null || journalAgeMs > UNHEALTHY_JOURNAL_AGE_MS;
  const heartbeatStale = heartbeatAgeMs_ === null || heartbeatAgeMs_ > UNHEALTHY_HEARTBEAT_AGE_MS;
  return journalStale && heartbeatStale;
}
