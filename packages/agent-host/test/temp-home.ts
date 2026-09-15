/**
 * The one fixture lifecycle for suites that build a real agent on disk.
 *
 * Every suite here works against real files: a real agent directory, a real
 * hash-chained journal, a real sqlite inbox, real timers. Each one used to
 * carry its own `mkdtemp` in a `beforeEach` and its own `rm` in an
 * `afterEach`, and several of those `rm`s had grown `maxRetries` /
 * `retryDelay` — because a component under test was still writing after its
 * `stop()`/`shutdown()` had returned, so the removal walked a tree that
 * repopulated underneath it (`ENOTEMPTY`).
 *
 * The retries were the symptom. The components now close properly
 * (`HostRhythm.stop` waits for the callbacks its timers launched,
 * `GitHubWatchers.stop` waits for the poll in flight, `AgentRuntime.shutdown`
 * waits for the drain chain), so what was missing here was only the ORDER:
 * close what was opened, THEN remove the tree. That order is what this module
 * owns, once, for every suite.
 *
 * Lives outside `src/` for the same reason as `fixtures.ts`: it is test
 * scaffolding and must appear in neither the published build nor the coverage
 * denominator.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** One teardown step registered on a {@link TempHome}. */
export type TempHomeCloser = () => void | Promise<void>;

/**
 * A temporary directory plus the list of things that must be closed before it
 * can be removed.
 *
 * Two entry points, one implementation: {@link open}/{@link close} for a
 * suite whose fixture spans a `beforeEach`/`afterEach` pair, and
 * {@link withTempHome} for a suite that builds its whole fixture inside one
 * test. Both close the registered resources, in reverse order, before the
 * directory goes.
 */
export class TempHome {
  /** The directory itself. Real, on the real filesystem. */
  readonly dir: string;
  private readonly closers: TempHomeCloser[] = [];

  private constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * Mint a fresh temporary directory.
   *
   * @param prefix `mkdtemp` prefix, so a leaked directory names the suite
   *   that leaked it.
   */
  static async open(prefix: string): Promise<TempHome> {
    return new TempHome(await mkdtemp(join(tmpdir(), prefix)));
  }

  /**
   * Register one teardown step. Steps run in reverse registration order, so a
   * suite registers them in the order it opened things: the runtime it
   * started, then the inbox it opened on top of it, and the inbox closes
   * first.
   */
  onClose(close: TempHomeCloser): void {
    this.closers.push(close);
  }

  /**
   * Run every registered step, then remove the directory.
   *
   * No retry, deliberately: a removal that needs one is a component that
   * returned from its own shutdown while still writing, and the fix belongs
   * there. Every step runs even if an earlier one threw — a suite that leaked
   * a sqlite handle must not also leak a directory — and the first failure is
   * rethrown afterwards, so it is reported rather than swallowed.
   */
  async close(): Promise<void> {
    let firstError: Error | undefined;
    for (const close of [...this.closers].reverse()) {
      try {
        await close();
      } catch (error) {
        firstError ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    this.closers.length = 0;
    await rm(this.dir, { recursive: true, force: true });
    if (firstError !== undefined) {
      throw firstError;
    }
  }
}

/**
 * Run `body` against a fresh temporary directory, then close everything it
 * registered and remove the directory — whether `body` passed or threw.
 *
 * @param prefix `mkdtemp` prefix, so a leaked directory names the suite that
 *   leaked it.
 */
export async function withTempHome<T>(
  prefix: string,
  body: (home: TempHome) => Promise<T>,
): Promise<T> {
  const home = await TempHome.open(prefix);
  try {
    return await body(home);
  } finally {
    await home.close();
  }
}
