/**
 * `$AZIZ_HOME/config.json`'s `watch` section -- the resident supervisor's
 * surveillance interval, and nothing else.
 *
 * It lives in `@aziz/core` rather than in `@aziz/cli` because BOTH sides need
 * it and they cannot see each other: the CLI READS it (`aziz watch` picks the
 * tick interval up at boot) while the dashboard server READS it too (to report
 * "configured interval" next to "interval the running supervisor actually
 * booted with"), and `packages/web` must never depend on `packages/cli`.
 *
 * The write is deliberately a MERGE over the existing document: `config.json`
 * already holds the `alerts` and `budgets` sections (`@aziz/agent-host`'s
 * `alerts.ts`), and rewriting the file from scratch to change one number would
 * silently drop them.
 *
 * A change only takes effect at the supervisor's next boot: the running
 * process holds its `setInterval` from the value it read at start-up, and
 * reaching into a live process to retime it is not something a configuration
 * file can do. Callers surface that as "redémarrage requis".
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { readGlobalConfigDocument, readGlobalConfigSection } from './global-config.js';

const execFileAsync = promisify(execFile);

/** Bound on one `plutil` invocation -- it is local, it must never hang a caller. */
const PLUTIL_TIMEOUT_MS = 5_000;

/** The interval `aziz watch` uses when `config.json` says nothing. */
export const WATCH_DEFAULT_INTERVAL_MS = 15_000;

/**
 * Floor on the configurable interval. Below 5s the supervisor spends its life
 * stat-ing pidfiles and re-reading journals for every agent, which costs more
 * than the reactivity it buys.
 */
export const WATCH_MIN_INTERVAL_MS = 5_000;

/** Ceiling: past 10 minutes a "supervisor" no longer supervises anything. */
export const WATCH_MAX_INTERVAL_MS = 10 * 60 * 1000;

/** The `watch` section, with its defaults applied. */
export interface WatchConfig {
  intervalMs: number;
}

function configPath(azizHome: string): string {
  return join(azizHome, 'config.json');
}

/**
 * Clamp a candidate interval into `[WATCH_MIN_INTERVAL_MS,
 * WATCH_MAX_INTERVAL_MS]`. A non-finite or non-positive value is not clamped
 * but REJECTED (`null`): "0" or "abc" is a mistake to report, not a number to
 * round up into a plausible-looking setting.
 */
export function normalizeWatchInterval(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const rounded = Math.round(value);
  if (rounded < WATCH_MIN_INTERVAL_MS) return WATCH_MIN_INTERVAL_MS;
  if (rounded > WATCH_MAX_INTERVAL_MS) return WATCH_MAX_INTERVAL_MS;
  return rounded;
}

/**
 * The effective `watch` configuration. An absent section, an absent key or a
 * value outside the allowed range all fall back to
 * {@link WATCH_DEFAULT_INTERVAL_MS} rather than throwing: a supervisor that
 * refuses to boot because someone typed a bad number is worse than one that
 * boots at its default and says so.
 */
export async function readWatchConfig(azizHome: string): Promise<WatchConfig> {
  const read = await readGlobalConfigSection(azizHome, 'watch');
  if (read.kind !== 'ok') {
    return { intervalMs: WATCH_DEFAULT_INTERVAL_MS };
  }
  return {
    intervalMs: normalizeWatchInterval(read.value.interval_ms) ?? WATCH_DEFAULT_INTERVAL_MS,
  };
}

/**
 * Persist `watch.interval_ms`, merging into whatever `config.json` already
 * holds. Atomic (temp file + `rename`), `0600`, like every other file
 * `$AZIZ_HOME` owns.
 *
 * @returns The interval actually written, after clamping.
 * @throws {Error} when `intervalMs` is not a usable number.
 */
export async function writeWatchInterval(azizHome: string, intervalMs: number): Promise<number> {
  const normalized = normalizeWatchInterval(intervalMs);
  if (normalized === null) {
    throw new Error(`intervalle invalide : ${String(intervalMs)} (millisecondes attendues)`);
  }
  // Merge over whatever the file holds; a missing, unreadable or non-object
  // document starts from `{}` -- the supervisor must be configurable on a
  // fresh `$AZIZ_HOME` that has no `config.json` at all.
  const read = await readGlobalConfigDocument(azizHome);
  const doc: Record<string, unknown> =
    read.kind === 'document' &&
    typeof read.value === 'object' &&
    read.value !== null &&
    !Array.isArray(read.value)
      ? (read.value as Record<string, unknown>)
      : {};
  const previous = doc['watch'];
  const section =
    typeof previous === 'object' && previous !== null && !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {};
  section['interval_ms'] = normalized;
  doc['watch'] = section;

  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const target = configPath(azizHome);
  const tmp = `${target}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, target);
  return normalized;
}

// ---------------------------------------------------------------------------
// launchd: is the supervisor a managed service, and does it supervise THIS home?
// ---------------------------------------------------------------------------

/** The launchd job label AZIZ installs its supervisor under. */
export const WATCH_LAUNCHD_LABEL = 'dev.aziz.watch';

/** `~/Library/LaunchAgents/dev.aziz.watch.plist`. */
export function watchPlistPath(home: string = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${WATCH_LAUNCHD_LABEL}.plist`);
}

/** The default `$AZIZ_HOME` when the environment names none. */
function defaultAzizHome(home: string): string {
  return join(home, '.aziz');
}

/**
 * The `AZIZ_HOME` a launchd plist pins its supervisor to, or `null` when it
 * pins none (the service then inherits whatever the login session had).
 *
 * A deliberately small, tolerant scan rather than a plist parser: the file is
 * XML the OPERATOR wrote, this reads one value out of it for a safety check,
 * and pulling a plist library in to be strict about a file we do not own would
 * turn a hand-edited plist into a crash instead of a "not ours" verdict.
 *
 * Exported for direct testing -- what it decides is whether a dashboard is
 * allowed to `bootout` a service, so it is worth proving on real plist text.
 */
export function plistAzizHome(plistText: string): string | null {
  const match = /<key>\s*AZIZ_HOME\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(plistText);
  const value = match?.[1]?.trim();
  return value !== undefined && value !== '' ? value : null;
}

/**
 * `plistAzizHome`, but through `plutil -convert json -o -` -- a REAL plist
 * parser instead of a tolerant regex over the raw XML text. `plutil` ships
 * with every macOS install (it is the OS's own plist tool), so this is the
 * primary path; {@link plistAzizHome}'s regex only runs as the documented
 * FALLBACK, when `plutil` itself is unavailable or fails on the file (a
 * hand-edited plist an operator broke, for instance) -- reading one value
 * out of a file this process does not own must degrade to "best effort",
 * never throw.
 *
 * `-o -` writes the JSON to stdout rather than a file: nothing here touches
 * disk beyond the plist itself.
 */
async function plistAzizHomeViaPlutil(path: string): Promise<string | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', path], {
      timeout: PLUTIL_TIMEOUT_MS,
    }));
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const env = (parsed as Record<string, unknown>)['EnvironmentVariables'];
  if (typeof env !== 'object' || env === null) return null;
  const value = (env as Record<string, unknown>)['AZIZ_HOME'];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed !== '' ? trimmed : null;
}

/**
 * Whether the supervisor for `azizHome` is the launchd SERVICE.
 *
 * ## Why this is not just "does the plist exist"
 *
 * The plist is per-USER, not per-`$AZIZ_HOME`. A dashboard launched against a
 * throwaway home (a test fixture, a second fleet) would otherwise see "launchd
 * is installed" and offer buttons that `bootout` the operator's REAL,
 * production supervisor — stopping the supervision of a completely different
 * fleet, from a UI that names a different one. Found by the Playwright suite,
 * which really did report `launchd` for a temporary `$AZIZ_HOME`.
 *
 * So the plist must actually be about THIS home: either it pins
 * `AZIZ_HOME` to it explicitly, or it pins none and this home is the default
 * `~/.aziz` the service would have inherited. Anything else is somebody
 * else's service, and the answer is the detached process.
 *
 * The value itself is read through `plutil` first ({@link
 * plistAzizHomeViaPlutil}), falling back to the tolerant regex
 * ({@link plistAzizHome}) only when `plutil` cannot be run or cannot make
 * sense of the file.
 *
 * macOS only: elsewhere there is no `launchctl`, whatever sits under a
 * `Library` directory.
 */
export async function watchLaunchdInstalled(
  azizHome: string,
  home: string = homedir(),
): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  const plistPath = watchPlistPath(home);
  let pinned = await plistAzizHomeViaPlutil(plistPath);
  if (pinned === null) {
    let plist: string;
    try {
      plist = await readFile(plistPath, 'utf8');
    } catch {
      return false;
    }
    pinned = plistAzizHome(plist);
  }
  const target = pinned ?? defaultAzizHome(home);
  return resolve(target) === resolve(azizHome);
}
