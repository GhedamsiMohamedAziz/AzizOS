/**
 * GitHub watchers (phase 3, lot E — plan Décisions §3, Révision 2 §7).
 *
 * Polls the real GitHub REST API (`api.github.com`, native `fetch`, no
 * webhook, no mock) for two `self_assign` sources named in the phase-3 plan:
 *
 * - issues assigned to the agent's GitHub login, in any repo it watches;
 * - failed check runs on the agent's own open pull requests.
 *
 * This module is deliberately standalone: it knows nothing about the inbox,
 * the autonomy loop or the runtime. It only calls `onEvent(dedupeKey,
 * summary)` for every matching item it sees on every tick — including items
 * it already reported on a previous tick. Stable dedupe keys
 * (`gh:issue:<id>`, `gh:check:<run id>`) let the caller (the inbox's
 * `INSERT OR IGNORE`, per plan Décision §3) collapse repeats into a no-op;
 * this class does not keep its own "already seen" set.
 *
 * Failure handling never crashes the process: a real rate limit (a 429, or a
 * 403 carrying `x-ratelimit-remaining: 0` / `retry-after`) doubles the polling
 * interval (capped at 15 minutes) until a tick succeeds again, and any other
 * network/HTTP error — a bare 403 from a revoked token included — is counted
 * and logged as a warning without slowing the poll down. Both `start()` and
 * `stop()` leave no live handle behind — the internal timer is `unref()`'d so
 * it never keeps the process alive on its own, and `stop()` resolves only once
 * the poll in flight has returned, so no `onEvent` can land after it.
 */

import { createOplog, type GitTokenProvider } from '@aziz/core';

/** One detected event, handed to {@link GitHubWatchersOptions.onEvent}. */
export interface WatcherEventSummary {
  kind: 'issue_assigned' | 'check_failed';
  repo: string;
  number: number;
  title: string;
  url: string;
}

/** Constructor options for {@link GitHubWatchers}. */
export interface GitHubWatchersOptions {
  /** Mints the bearer token used on every request (never cached beyond one tick). */
  tokenProvider: GitTokenProvider;
  /** The agent's GitHub login — both polls are scoped to work assigned/owned by it. */
  login: string;
  /** `owner/repo` slugs to watch. */
  repos: string[];
  /** Base polling interval, in ms. Defaults to 45 s (plan §3: "30-60 s"). */
  intervalMs?: number;
  onEvent: (dedupeKey: string, summary: WatcherEventSummary) => void;
  /** Called for every counted warning (rate limit or network error). Defaults to the process oplog. */
  onWarning?: (message: string) => void;
  /**
   * The HTTP client every poll goes through. Defaults to the global `fetch`;
   * a test hands in a real `Response` factory so the wiring can be proven
   * without a network round trip and without depending on WHEN the first
   * poll's timer fires.
   */
  fetchImpl?: typeof fetch | undefined;
}

/** Longest a backoff may stretch the polling interval to (plan §3). */
const MAX_BACKOFF_MS = 15 * 60 * 1000;

const DEFAULT_INTERVAL_MS = 45_000;

/** Shape of one item from `GET /repos/:owner/:repo/issues` (GitHub REST API). */
export interface GitHubIssue {
  id: number;
  number: number;
  title: string;
  html_url: string;
  pull_request?: unknown;
}

/** Shape of one item from `GET /repos/:owner/:repo/pulls` (GitHub REST API). */
export interface GitHubPull {
  number: number;
  title: string;
  html_url: string;
  user: { login: string } | null;
  head: { sha: string };
}

/** Shape of one entry in `check_runs` from `GET .../commits/:ref/check-runs` (GitHub REST API). */
export interface GitHubCheckRun {
  id: number;
  name: string;
  html_url: string | null;
  conclusion: string | null;
  status: string;
}

interface GitHubCheckRunsResponse {
  check_runs: GitHubCheckRun[];
}

/**
 * Thrown internally when a response signals a rate limit (403 or 429).
 * Exported only so {@link GitHubWatchers}'s private `recordError` backoff
 * decision can be exercised directly in tests, without a real network call.
 */
export class RateLimitedError extends Error {}

/** What {@link githubJson} does with a REST response. */
export type GitHubStatusOutcome = 'ok' | 'rate_limited' | 'error';

/** The rate-limit headers GitHub attaches to a throttled response. */
export const RATELIMIT_REMAINING_HEADER = 'x-ratelimit-remaining';

/**
 * Pure decision from an HTTP response to what {@link GitHubWatchers} does next.
 *
 * A **429** is always a rate limit. A **403** is only a rate limit when the
 * response says so: GitHub answers a secondary rate limit with 403 *plus*
 * `x-ratelimit-remaining: 0` (or a `retry-after`), but it answers a revoked
 * token, a missing scope, a suspended installation, SAML enforcement and an
 * archived repository with a bare 403 too. Backing off on all of them is
 * wrong in the way that matters most: a token that lost its `repo` scope
 * never recovers, so the watcher would double its interval to 15 minutes and
 * sit there forever, polling an endpoint that will keep saying no — and
 * looking, from the outside, exactly like an agent with nothing to do.
 *
 * A bare 403 is therefore an ordinary error: counted, warned about once per
 * tick, no backoff.
 *
 * @param status HTTP status code.
 * @param headers The response headers, or `null` when there are none to read.
 */
export function classifyGitHubResponse(
  status: number,
  headers: { get(name: string): string | null } | null = null,
): GitHubStatusOutcome {
  if (status === 429) {
    return 'rate_limited';
  }
  if (status === 403) {
    const remaining = headers?.get(RATELIMIT_REMAINING_HEADER) ?? null;
    const retryAfter = headers?.get('retry-after') ?? null;
    if (remaining !== null && Number(remaining) === 0) {
      return 'rate_limited';
    }
    if (retryAfter !== null && retryAfter.trim().length > 0) {
      return 'rate_limited';
    }
    return 'error';
  }
  if (status < 200 || status >= 300) {
    return 'error';
  }
  return 'ok';
}

/**
 * Pure mapping from one issues-endpoint item to a watcher event, or `null`
 * when the item is not a plain issue (the issues endpoint also returns pull
 * requests, tagged with a `pull_request` field) — self_assign work is issues
 * only.
 */
export function mapIssueToEvent(
  issue: GitHubIssue,
  repo: string,
): { dedupeKey: string; summary: WatcherEventSummary } | null {
  if (issue.pull_request !== undefined) {
    return null;
  }
  return {
    dedupeKey: `gh:issue:${String(issue.id)}`,
    summary: {
      kind: 'issue_assigned',
      repo,
      number: issue.number,
      title: issue.title,
      url: issue.html_url,
    },
  };
}

/**
 * Pure mapping from one check-run to a watcher event, or `null` when it did
 * not fail (only `conclusion: 'failure'` is self_assign-worthy work).
 */
export function mapCheckRunToEvent(
  run: GitHubCheckRun,
  pull: GitHubPull,
  repo: string,
): { dedupeKey: string; summary: WatcherEventSummary } | null {
  if (run.conclusion !== 'failure') {
    return null;
  }
  return {
    dedupeKey: `gh:check:${String(run.id)}`,
    summary: {
      kind: 'check_failed',
      repo,
      number: pull.number,
      title: `${run.name} failed on #${String(pull.number)}`,
      url: run.html_url ?? pull.html_url,
    },
  };
}

/**
 * Real-REST GitHub watcher: issues assigned to the agent, and failed check
 * runs on the agent's own open PRs, polled on a self-rescheduling timer.
 */
export class GitHubWatchers {
  private readonly tokenProvider: GitTokenProvider;
  private readonly login: string;
  private readonly repos: string[];
  private readonly baseIntervalMs: number;
  private readonly onEvent: (dedupeKey: string, summary: WatcherEventSummary) => void;
  private readonly onWarning: (message: string) => void;
  private readonly fetchImpl: typeof fetch;

  private currentIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  /** The poll currently running, if any — what {@link stop} waits on. */
  private inFlight: Promise<void> | null = null;
  private warningCount = 0;
  private stopped = true;

  constructor(options: GitHubWatchersOptions) {
    this.tokenProvider = options.tokenProvider;
    this.login = options.login;
    this.repos = options.repos;
    this.baseIntervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.currentIntervalMs = this.baseIntervalMs;
    this.onEvent = options.onEvent;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onWarning =
      options.onWarning ??
      ((message: string): void => {
        createOplog('aziz-agent-host').warn(`watchers: ${message}`);
      });
  }

  /** Number of warnings counted so far (rate limits + network errors). Never throws. */
  get warnings(): number {
    return this.warningCount;
  }

  /** Start polling. Idempotent — calling twice does not start a second timer. */
  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.scheduleNext(0);
  }

  /**
   * Stop polling. Idempotent, and leaves no timer alive.
   *
   * Resolves only once the poll that may already be in flight has returned:
   * a tick is a chain of real HTTP calls, and each one can still hand an
   * event to {@link GitHubWatchersOptions.onEvent} — i.e. still make the
   * caller write to the journal and to the inbox — long after the timer was
   * cleared. A `stop()` that returned before that is what forced every suite
   * tearing a watcher down to retry its `rm`.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    // `stopped` is already true, so the tick's `finally` reschedules nothing:
    // one await is enough, there is no second poll to wait for.
    await this.inFlight;
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      const tick = this.tick();
      this.inFlight = tick;
      // Settled either way, the tick is no longer in flight. Attaching a
      // rejection handler here (rather than `void`ing the promise) is what
      // keeps a throwing `onWarning` from becoming an unhandled rejection,
      // while `stop()` still awaits — and rethrows — the raw promise.
      const forget = (): void => {
        if (this.inFlight === tick) {
          this.inFlight = null;
        }
      };
      void tick.then(forget, forget);
    }, delayMs);
    this.timer.unref();
  }

  /** Run one poll of every repo, then reschedule using whatever backoff the tick produced. */
  private async tick(): Promise<void> {
    let rateLimited = false;
    try {
      for (const repo of this.repos) {
        try {
          await this.pollIssues(repo);
        } catch (error) {
          rateLimited = this.recordError(error, `issues poll on ${repo}`) || rateLimited;
        }
        try {
          await this.pollChecks(repo);
        } catch (error) {
          rateLimited = this.recordError(error, `check-runs poll on ${repo}`) || rateLimited;
        }
      }
    } finally {
      // The reschedule is in a `finally` because it is the ONLY thing keeping
      // this watcher alive: an exception escaping the loop (an `onEvent`
      // callback that throws, an out-of-memory JSON parse) would otherwise
      // stop the polling permanently and silently — the agent would simply
      // never see another GitHub event, with nothing in the journal to say so.
      this.currentIntervalMs = rateLimited
        ? Math.min(this.currentIntervalMs * 2, MAX_BACKOFF_MS)
        : this.baseIntervalMs;
      this.scheduleNext(this.currentIntervalMs);
    }
  }

  /** @returns `true` when the error was a rate limit (so the caller should back off). */
  private recordError(error: unknown, context: string): boolean {
    this.warningCount += 1;
    const isRateLimit = error instanceof RateLimitedError;
    const message = error instanceof Error ? error.message : String(error);
    this.onWarning(`${context}: ${message}`);
    return isRateLimit;
  }

  private async pollIssues(repo: string): Promise<void> {
    const issues = await this.githubJson<GitHubIssue[]>(
      `/repos/${repo}/issues?assignee=${encodeURIComponent(this.login)}&state=open`,
    );
    for (const issue of issues) {
      const mapped = mapIssueToEvent(issue, repo);
      if (mapped !== null) {
        this.onEvent(mapped.dedupeKey, mapped.summary);
      }
    }
  }

  private async pollChecks(repo: string): Promise<void> {
    const pulls = await this.githubJson<GitHubPull[]>(`/repos/${repo}/pulls?state=open`);
    for (const pull of pulls) {
      if (pull.user?.login !== this.login) {
        continue;
      }
      const { check_runs: checkRuns } = await this.githubJson<GitHubCheckRunsResponse>(
        `/repos/${repo}/commits/${pull.head.sha}/check-runs?status=completed&filter=latest`,
      );
      for (const run of checkRuns) {
        const mapped = mapCheckRunToEvent(run, pull, repo);
        if (mapped !== null) {
          this.onEvent(mapped.dedupeKey, mapped.summary);
        }
      }
    }
  }

  private async githubJson<T>(path: string): Promise<T> {
    const { token } = await this.tokenProvider.getInstallationToken();
    let response: Response;
    try {
      response = await this.fetchImpl(`https://api.github.com${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'aziz-agent-host',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`network error calling GitHub (${path}): ${message}`, { cause: error });
    }
    const outcome = classifyGitHubResponse(response.status, response.headers);
    if (outcome === 'rate_limited') {
      throw new RateLimitedError(`GitHub rate-limited ${path} (status ${String(response.status)})`);
    }
    if (outcome === 'error') {
      throw new Error(`GitHub returned ${String(response.status)} for ${path}`);
    }
    return (await response.json()) as T;
  }
}
