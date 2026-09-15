/**
 * Reader for Claude Code's own statusline cache (phase 8, subscription
 * resilience).
 *
 * Claude Code feeds its statusline a JSON snapshot (model, context window,
 * cost, account rate-limit windows) on every refresh, and the HUD wrapper
 * caches it per session as `stdin.<sessionId>.json` under
 * `~/.claude/hud/cache`. This is a pure read of what Claude Code itself
 * reported — nothing here calls any API, and the rate limits (5h / 7d) are
 * account-wide, so the freshest file speaks for the whole subscription.
 *
 * Extracted here (rather than duplicated) because TWO independent callers
 * need it: `@aziz/web`'s dashboard (`GET /api/claude-status`, purely for
 * display) and `@aziz/agent-host`'s own resume probe (phase 8, `runtime.ts`'s
 * {@link "./runtime.js".AgentRuntime.resumeFromSuspension | resumeFromSuspension}) — deciding
 * whether a `subscription_limit` suspension can be lifted without spending a
 * real `claude` session to find out. `@aziz/web` depends on
 * `@aziz/agent-host`, never the other way around, so this module lives here.
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** One rate-limit window, as reported by Claude Code's statusline. */
export interface ClaudeRateLimitWindow {
  usedPct: number;
  resetsAt: string;
}

/** One session's live state as reported by Claude Code to its statusline. */
export interface ClaudeStatusCache {
  /** `false` when the cache directory does not exist or holds no readable session file. */
  available: boolean;
  model?: string;
  version?: string;
  sessionName?: string;
  contextUsedPct?: number;
  sessionMinutes?: number;
  sessionCostUsd?: number;
  fiveHour?: ClaudeRateLimitWindow;
  sevenDay?: ClaudeRateLimitWindow;
  /** stdin.<id>.json files refreshed within the last 10 minutes. */
  activeSessions?: number;
  /** mtime of the freshest file — how stale this whole snapshot is. */
  updatedAt?: string;
}

/** `~/.claude/hud/cache` — the default cache directory, no override. */
export function defaultClaudeHudCacheDir(): string {
  return join(homedir(), '.claude', 'hud', 'cache');
}

/**
 * Read the live Claude Code state from the statusline cache. Absent
 * directory or unreadable files degrade to `available: false` rather than
 * throwing — every caller treats that as "nothing to report", never as an
 * error worth surfacing.
 */
export async function readClaudeStatusCache(cacheDir: string): Promise<ClaudeStatusCache> {
  const ACTIVE_WINDOW_MS = 10 * 60 * 1000;
  let entries: string[];
  try {
    entries = (await readdir(cacheDir)).filter(
      (f) => f.startsWith('stdin.') && f.endsWith('.json'),
    );
  } catch {
    return { available: false };
  }
  if (entries.length === 0) return { available: false };

  const now = Date.now();
  let freshest: { path: string; mtimeMs: number } | undefined;
  let activeSessions = 0;
  for (const entry of entries) {
    const path = join(cacheDir, entry);
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(path)).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs <= ACTIVE_WINDOW_MS) activeSessions += 1;
    if (freshest === undefined || mtimeMs > freshest.mtimeMs) {
      freshest = { path, mtimeMs };
    }
  }
  if (freshest === undefined) return { available: false };

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(freshest.path, 'utf8'));
  } catch {
    return { available: false };
  }
  const data = raw as {
    model?: { display_name?: string };
    version?: string;
    session_name?: string;
    context_window?: { used_percentage?: number };
    cost?: { total_cost_usd?: number; total_duration_ms?: number };
    rate_limits?: {
      five_hour?: { used_percentage?: number; resets_at?: number };
      seven_day?: { used_percentage?: number; resets_at?: number };
    };
  };

  const window = (
    w: { used_percentage?: number; resets_at?: number } | undefined,
  ): ClaudeRateLimitWindow | undefined =>
    typeof w?.used_percentage === 'number' && typeof w.resets_at === 'number'
      ? {
          usedPct: Math.round(w.used_percentage),
          resetsAt: new Date(w.resets_at * 1000).toISOString(),
        }
      : undefined;

  const fiveHour = window(data.rate_limits?.five_hour);
  const sevenDay = window(data.rate_limits?.seven_day);
  const durationMs = data.cost?.total_duration_ms;

  return {
    available: true,
    ...(typeof data.model?.display_name === 'string' ? { model: data.model.display_name } : {}),
    ...(typeof data.version === 'string' ? { version: data.version } : {}),
    ...(typeof data.session_name === 'string' ? { sessionName: data.session_name } : {}),
    ...(typeof data.context_window?.used_percentage === 'number'
      ? { contextUsedPct: Math.round(data.context_window.used_percentage) }
      : {}),
    ...(typeof durationMs === 'number' ? { sessionMinutes: Math.round(durationMs / 60_000) } : {}),
    ...(typeof data.cost?.total_cost_usd === 'number'
      ? { sessionCostUsd: Math.round(data.cost.total_cost_usd * 100) / 100 }
      : {}),
    ...(fiveHour === undefined ? {} : { fiveHour }),
    ...(sevenDay === undefined ? {} : { sevenDay }),
    activeSessions,
    updatedAt: new Date(freshest.mtimeMs).toISOString(),
  };
}
