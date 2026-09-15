/**
 * Starting, stopping and restarting the resident supervisor -- the ONE
 * implementation, shared by `aziz watch --start|--stop|--restart` and by the
 * dashboard's Supervision page (through `AdminActions`).
 *
 * TWO MODES, and the installed one always wins:
 *
 *  - **launchd**, when `~/Library/LaunchAgents/dev.aziz.watch.plist` exists
 *    AND supervises THIS `$AZIZ_HOME` (`watchLaunchdInstalled` in
 *    `@aziz/core` -- the plist is per-user, not per-home, and controlling a
 *    service that watches a different fleet is the one mistake this must not
 *    make). The supervisor is then a managed service with `KeepAlive`, and
 *    killing its process by hand only makes launchd start it again a second
 *    later -- so "stop" has to mean `bootout` and "restart" has to mean
 *    `kickstart -k`, not a signal. Anything else lies to the operator.
 *  - **detached process** otherwise: `aziz watch` spawned exactly the way
 *    `deployLocal` spawns an agent-host -- `detached: true`, `unref()`, output
 *    appended to a log under `$AZIZ_HOME`, and the child's own pidfile
 *    (`watch.pid`, claimed by `acquireWatchPidfile`) as the liveness record.
 *
 * Liveness is read the way it is read everywhere else in this codebase:
 * `lockLiveness` over a pidfile. Nothing here parses `launchctl print` output
 * to decide whether the supervisor is up -- the pidfile is the fact, and
 * `aziz watch` writes it in both modes.
 */

import { spawn } from 'node:child_process';
import { execFile } from 'node:child_process';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  lockLiveness,
  WATCH_LAUNCHD_LABEL,
  watchLaunchdInstalled,
  watchPlistPath,
} from '@aziz/core';

import { watchPidPath } from './watch.js';

const execFileAsync = promisify(execFile);

export { WATCH_LAUNCHD_LABEL, watchLaunchdInstalled, watchPlistPath };

/** `$AZIZ_HOME/watch.log` -- where a detached supervisor's output is appended. */
export const WATCH_LOG_FILE = 'watch.log';

/** Bound on how long a start/stop waits for the supervisor's pid to settle. */
const WATCH_SETTLE_TIMEOUT_MS = 5_000;
const WATCH_SETTLE_POLL_MS = 100;

/** Bound on one `launchctl` invocation -- it is local, it must never hang a request. */
const LAUNCHCTL_TIMEOUT_MS = 10_000;

/** How a supervisor action was carried out. */
export type WatchControlMode = 'launchd' | 'process';

/** Outcome of one supervisor action. `pid` is only known in `process` mode. */
export interface WatchControlResult {
  ok: boolean;
  mode: WatchControlMode;
  pid?: number | undefined;
  message: string;
}

/** `gui/<uid>` -- the launchd domain a per-user LaunchAgent lives in. */
function guiDomain(): string {
  return `gui/${String(process.getuid?.() ?? 0)}`;
}

/** `gui/<uid>/dev.aziz.watch` -- the service target of the supervisor job. */
function serviceTarget(): string {
  return `${guiDomain()}/${WATCH_LAUNCHD_LABEL}`;
}

async function launchctl(args: string[]): Promise<void> {
  await execFileAsync('launchctl', args, { timeout: LAUNCHCTL_TIMEOUT_MS });
}

/** Thrown when the plist `bootstrap` is about to hand to `launchctl` is not a plain file. */
export class InsecureWatchPlistError extends Error {
  constructor(path: string, detail: string) {
    super(`refusing to bootstrap ${path}: ${detail}`);
    this.name = 'InsecureWatchPlistError';
  }
}

/**
 * `launchctl bootstrap` takes a PATH, not content: it opens `watchPlistPath()`
 * itself, as root's `launchd`, and loads whatever is there. Without this
 * check a symlink swapped in at that path between two calls would make
 * `launchd` load and run an arbitrary plist chosen by whoever controls the
 * link target -- same class of bug as `readOtelHeaders` in
 * `@aziz/agent-host`'s `otel.ts`, and refused the same way: `lstat`, never
 * `stat` (a `stat` would report the *target's* mode, proving nothing about
 * the link itself), symlinks and anything but a regular file refused
 * outright rather than resolved.
 *
 * A missing plist is not this function's problem to report -- `launchctl`
 * itself fails loudly on a path that does not exist, with its own message.
 *
 * Exported for direct testing -- what it decides is whether `bootstrap` is
 * even attempted, so it is worth proving on a real symlink.
 */
export async function assertRegularPlist(path: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(path);
  } catch {
    return;
  }
  if (stats.isSymbolicLink()) {
    throw new InsecureWatchPlistError(
      path,
      'symlinks are refused (the mode of the target proves nothing about the link)',
    );
  }
  if (!stats.isFile()) {
    throw new InsecureWatchPlistError(path, 'not a regular file');
  }
}

/** Absolute path of the CLI's own built entry point (`dist/main.js`). */
function resolveCliEntry(): string {
  // This module builds to `dist/commands/watch-control.js`, so `main.js` is
  // two levels up. Resolved from `import.meta.url` rather than from the
  // working directory, which a dashboard server does not control.
  return join(dirname(dirname(fileURLToPath(import.meta.url))), 'main.js');
}

/** Poll `kill(pid, 0)` until the supervisor is (or is no longer) alive. */
async function waitForWatch(azizHome: string, wanted: boolean): Promise<number | undefined> {
  const deadline = Date.now() + WATCH_SETTLE_TIMEOUT_MS;
  for (;;) {
    const { alive, pid } = await lockLiveness(watchPidPath(azizHome));
    if (alive === wanted) return pid ?? undefined;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, WATCH_SETTLE_POLL_MS));
  }
}

/**
 * Start the supervisor.
 *
 * Refuses when one is already alive: a second `aziz watch` racing the first
 * over the same redeploy decisions defeats the singleflight lock that only
 * guards one process (see `watch.ts`'s module doc). `acquireWatchPidfile`
 * refuses it too, but a spawned child's refusal only reaches a log file --
 * checking here is what lets the caller say so.
 */
export async function startWatch(azizHome: string): Promise<WatchControlResult> {
  const launchd = await watchLaunchdInstalled(azizHome);
  const { alive, pid } = await lockLiveness(watchPidPath(azizHome));
  if (alive) {
    return {
      ok: false,
      mode: launchd ? 'launchd' : 'process',
      pid: pid ?? undefined,
      message: `aziz watch est deja actif (pid ${String(pid ?? -1)}).`,
    };
  }

  if (launchd) {
    await assertRegularPlist(watchPlistPath());
    await launchctl(['bootstrap', guiDomain(), watchPlistPath()]);
    const started = await waitForWatch(azizHome, true);
    return {
      ok: started !== undefined,
      mode: 'launchd',
      pid: started,
      message:
        started !== undefined
          ? `service ${WATCH_LAUNCHD_LABEL} demarre (pid ${String(started)}).`
          : `service ${WATCH_LAUNCHD_LABEL} charge, mais aucun pid dans watch.pid apres ${String(WATCH_SETTLE_TIMEOUT_MS)}ms.`,
    };
  }

  const logHandle = await open(join(azizHome, WATCH_LOG_FILE), 'a', 0o600);
  try {
    const child = spawn(process.execPath, [resolveCliEntry(), 'watch'], {
      env: { ...process.env, AZIZ_HOME: azizHome },
      detached: true,
      stdio: ['ignore', logHandle.fd, logHandle.fd],
    });
    child.unref();
    const started = await waitForWatch(azizHome, true);
    return {
      ok: started !== undefined,
      mode: 'process',
      pid: started ?? child.pid,
      message:
        started !== undefined
          ? `aziz watch demarre (pid ${String(started)}).`
          : `aziz watch lance (pid ${String(child.pid ?? -1)}) mais watch.pid n'a pas repondu en ${String(WATCH_SETTLE_TIMEOUT_MS)}ms ; voir ${WATCH_LOG_FILE}.`,
    };
  } finally {
    await logHandle.close();
  }
}

/**
 * Stop the supervisor.
 *
 * Under launchd this is `bootout`, not a signal: `KeepAlive` would bring a
 * signalled process straight back, so a SIGTERM there is not a stop, it is a
 * restart with extra steps.
 */
export async function stopWatch(azizHome: string): Promise<WatchControlResult> {
  const launchd = await watchLaunchdInstalled(azizHome);
  const { alive, pid } = await lockLiveness(watchPidPath(azizHome));

  if (launchd) {
    await launchctl(['bootout', serviceTarget()]);
    const stopped = (await waitForWatch(azizHome, false)) === undefined;
    return {
      ok: true,
      mode: 'launchd',
      ...(pid !== null ? { pid } : {}),
      message: stopped
        ? `service ${WATCH_LAUNCHD_LABEL} decharge.`
        : `service ${WATCH_LAUNCHD_LABEL} decharge, mais un process tient encore watch.pid.`,
    };
  }

  if (!alive || pid === null) {
    return { ok: true, mode: 'process', message: 'aziz watch n etait pas actif.' };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  await waitForWatch(azizHome, false);
  return {
    ok: true,
    mode: 'process',
    pid,
    message: `SIGTERM envoye au superviseur (pid ${String(pid)}).`,
  };
}

/**
 * Restart the supervisor: `launchctl kickstart -k` under launchd (which stops
 * and immediately restarts the job in one atomic step), stop-then-start
 * otherwise.
 */
export async function restartWatch(azizHome: string): Promise<WatchControlResult> {
  if (await watchLaunchdInstalled(azizHome)) {
    await launchctl(['kickstart', '-k', serviceTarget()]);
    const pid = await waitForWatch(azizHome, true);
    return {
      ok: pid !== undefined,
      mode: 'launchd',
      pid,
      message:
        pid !== undefined
          ? `service ${WATCH_LAUNCHD_LABEL} redemarre (pid ${String(pid)}).`
          : `service ${WATCH_LAUNCHD_LABEL} relance, mais aucun pid dans watch.pid apres ${String(WATCH_SETTLE_TIMEOUT_MS)}ms.`,
    };
  }
  await stopWatch(azizHome);
  return startWatch(azizHome);
}
