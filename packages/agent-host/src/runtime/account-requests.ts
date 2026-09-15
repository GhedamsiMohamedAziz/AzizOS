/**
 * The `account_request` throttle window (ADR-0019 §3, extracted from
 * `AgentRuntime`): at most {@link ACCOUNT_REQUEST_MAX_PER_WINDOW} accepted
 * requests per {@link ACCOUNT_REQUEST_WINDOW_MS}, all apps confounded, kept
 * in memory AND in `state/account-requests.json` so a host restart is not a
 * way to reset it.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The only shape an `account_request` app name may take. It becomes a vault
 * key (`ACCOUNT_<APP>_TOKEN`) and part of a shell command a human is told to
 * run (`aziz connect account <agent> <app>`), so it is held to the same
 * discipline as an agent name rather than passed through as free text from the
 * model.
 */
export const ACCOUNT_APP_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Width of the `account_request` throttle window (phase 4 review, major 8).
 */
export const ACCOUNT_REQUEST_WINDOW_MS = 60 * 60 * 1000;

/**
 * How many `account_request` approvals may be RAISED per
 * {@link ACCOUNT_REQUEST_WINDOW_MS}, all apps confounded.
 *
 * Three is deliberately low: connecting an account is a rare, human-paced
 * event ("run `aziz connect account …` and paste a token"), so an agent that
 * needs a fourth one within the hour is looping, not working — and each
 * request costs a human's attention on an approval prompt, the single resource
 * this whole design tries not to spend.
 */
export const ACCOUNT_REQUEST_MAX_PER_WINDOW = 3;

/** The outcome of {@link AccountRequestWindow.admit}. */
export type AccountRequestAdmission =
  | { readonly ok: true }
  | { readonly ok: false; readonly recent: number; readonly retryInMs: number };

export class AccountRequestWindow {
  private readonly path: string;
  /** Epoch-ms of every accepted request inside the window; `null` until first read. */
  private cached: number[] | null = null;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'account-requests.json');
  }

  /**
   * Admit one request at `now`, or refuse it with how long to wait. The
   * pruned window is persisted either way, so the file never grows past the
   * window and a refusal is remembered across a restart exactly like an
   * acceptance.
   */
  async admit(now: number): Promise<AccountRequestAdmission> {
    const times = await this.read();
    const recent = times.filter((at) => now - at < ACCOUNT_REQUEST_WINDOW_MS);
    if (recent.length >= ACCOUNT_REQUEST_MAX_PER_WINDOW) {
      const oldest = Math.min(...recent);
      await this.write(recent);
      return {
        ok: false,
        recent: recent.length,
        retryInMs: ACCOUNT_REQUEST_WINDOW_MS - (now - oldest),
      };
    }
    await this.write([...recent, now]);
    return { ok: true };
  }

  /**
   * The throttle window, read from memory when it is warm and from
   * `state/account-requests.json` on the first request after a start.
   */
  async read(): Promise<number[]> {
    const cached = this.cached;
    if (cached !== null) {
      return cached;
    }
    let times: number[] = [];
    try {
      const raw: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      const stored = (raw as { times?: unknown }).times;
      if (Array.isArray(stored)) {
        times = stored.filter((value): value is number => typeof value === 'number');
      }
    } catch {
      // Absent or unreadable: an empty window, which is the correct start.
    }
    this.cached = times;
    return times;
  }

  /** Replace the window, in memory and on disk. */
  private async write(times: number[]): Promise<void> {
    this.cached = times;
    await writeFile(this.path, `${JSON.stringify({ times })}\n`, { mode: 0o600 });
  }
}
