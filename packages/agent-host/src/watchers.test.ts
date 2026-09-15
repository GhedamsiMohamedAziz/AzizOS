/**
 * Real-GitHub watcher suite (phase 3, lot E).
 *
 * `issue_assigned` is proven end-to-end against the real
 * `GhedamsiMohamedAziz/aziz-test-playground` repo: the test creates a real
 * issue via `gh`, assigns it to the current `gh`-authenticated user, starts
 * a real `GitHubWatchers` polling the real REST API with the real `gh auth
 * token`, and asserts the watcher actually emits the event — then closes the
 * issue in `afterAll` (no artifact left behind, per plan rev. 2 §13).
 *
 * `check_failed` is proven structurally instead: `mapCheckRunToEvent` is a
 * pure function, so it is exercised directly against a real payload shape
 * recorded from GitHub's own REST API documentation for "List check runs
 * for a Git reference" (no fetch, no simulator — real recorded data).
 *
 * The whole suite is gated on `gh` being installed and authenticated: it
 * skips loudly rather than substituting a mock when that is not the case.
 */

import { execFileSync } from 'node:child_process';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { withGitHubLock } from '../test/fixtures.js';

import {
  classifyGitHubResponse,
  GitHubWatchers,
  mapCheckRunToEvent,
  mapIssueToEvent,
  RateLimitedError,
  type GitHubCheckRun,
  type GitHubIssue,
  type GitHubPull,
} from './watchers.js';

const TEST_REPO = 'GhedamsiMohamedAziz/aziz-test-playground';
const ISSUE_PREFIX = 'aziz-e2e-';

/** The `gh`-authenticated token, or `null` when `gh` is absent/unauthenticated. */
function ghToken(): string | null {
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function ghLogin(): string | null {
  try {
    return execFileSync('gh', ['api', 'user', '-q', '.login'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const TOKEN = ghToken();
const LOGIN = TOKEN === null ? null : ghLogin();

if (TOKEN === null || LOGIN === null) {
  console.warn(
    '[watchers.test] SKIPPED (loud): `gh` is not installed/authenticated, so the real ' +
      'GitHub watcher suite cannot run. No mock is substituted.',
  );
}

describe.skipIf(TOKEN === null || LOGIN === null)(
  'GitHubWatchers against the real aziz-test-playground repo',
  () => {
    let issueNumber: number | null = null;
    /** Releases the shared GitHub lock; held for this suite's whole lifetime. */
    let releaseLock: (() => void) | null = null;

    beforeAll(async () => {
      // Serialise against `phase3-e2e.test.ts`, which runs the autonomy loop
      // over the SAME repository and picks its candidate deterministically:
      // an issue this suite opens concurrently would be the one that loop
      // takes. See `withGitHubLock`.
      await new Promise<void>((acquired) => {
        void withGitHubLock(
          () =>
            new Promise<void>((done) => {
              releaseLock = done;
              acquired();
            }),
        );
      });

      const title = `${ISSUE_PREFIX}${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const url = execFileSync(
        'gh',
        [
          'issue',
          'create',
          '--repo',
          TEST_REPO,
          '--title',
          title,
          '--body',
          'Created by watchers.test.ts (phase 3, lot E). Safe to ignore/close.',
          '--assignee',
          '@me',
        ],
        { encoding: 'utf8' },
      ).trim();
      const match = /\/issues\/(\d+)/.exec(url);
      if (match?.[1] === undefined) {
        throw new Error(`could not parse issue number from gh output: ${url}`);
      }
      issueNumber = Number(match[1]);
    }, 120_000);

    afterAll(() => {
      try {
        if (issueNumber !== null) {
          execFileSync('gh', ['issue', 'close', String(issueNumber), '--repo', TEST_REPO], {
            encoding: 'utf8',
          });
        }
      } finally {
        releaseLock?.();
      }
    }, 30_000);

    it('emits issue_assigned for the real assigned issue', async () => {
      const events: Array<{ dedupeKey: string; summary: { kind: string; number: number } }> = [];
      const warnings: string[] = [];

      const watcher = new GitHubWatchers({
        tokenProvider: {
          getInstallationToken: () => Promise.resolve({ token: TOKEN as string, expiresAt: null }),
        },
        login: LOGIN as string,
        repos: [TEST_REPO],
        // Short interval so several ticks happen within the poll window below —
        // a freshly assigned issue can lag GitHub's list-index by a few
        // seconds, and a single immediate tick would have no retry chance.
        intervalMs: 3_000,
        onEvent: (dedupeKey, summary) => {
          events.push({ dedupeKey, summary });
        },
        onWarning: (message) => {
          warnings.push(message);
        },
      });

      watcher.start();
      try {
        // GitHub's search/list index is not always instant after `gh issue
        // create`; poll the real watcher's single tick result for a few
        // seconds before giving up.
        const deadline = Date.now() + 20_000;
        while (
          Date.now() < deadline &&
          !events.some((event) => event.summary.number === issueNumber)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      } finally {
        await watcher.stop();
      }

      expect(warnings).toEqual([]);
      const match = events.find((event) => event.summary.number === issueNumber);
      expect(match).toBeDefined();
      expect(match?.dedupeKey).toMatch(/^gh:issue:\d+$/);
      expect(match?.summary.kind).toBe('issue_assigned');
    }, 25_000);
  },
);

describe('mapCheckRunToEvent (structural, real GitHub payload shape)', () => {
  // Recorded from GitHub's REST API docs, "List check runs for a Git
  // reference" (a real example response, trimmed to the fields this module
  // reads).
  const FAILED_CHECK_RUN: GitHubCheckRun = {
    id: 4,
    name: 'octoderm-linter',
    html_url: 'https://github.com/github/hello-world/runs/4',
    status: 'completed',
    conclusion: 'failure',
  };

  const SUCCESSFUL_CHECK_RUN: GitHubCheckRun = {
    id: 5,
    name: 'octoderm-linter',
    html_url: 'https://github.com/github/hello-world/runs/5',
    status: 'completed',
    conclusion: 'success',
  };

  const PULL: GitHubPull = {
    number: 42,
    title: 'Fix the thing',
    html_url: 'https://github.com/github/hello-world/pull/42',
    user: { login: 'octocat' },
    head: { sha: 'ce587453ced02b1526dfb4cb910479d431683101' },
  };

  it('maps a failed check run to a check_failed event', () => {
    const mapped = mapCheckRunToEvent(FAILED_CHECK_RUN, PULL, 'github/hello-world');
    expect(mapped).toEqual({
      dedupeKey: 'gh:check:4',
      summary: {
        kind: 'check_failed',
        repo: 'github/hello-world',
        number: 42,
        title: 'octoderm-linter failed on #42',
        url: 'https://github.com/github/hello-world/runs/4',
      },
    });
  });

  it('ignores a successful check run', () => {
    expect(mapCheckRunToEvent(SUCCESSFUL_CHECK_RUN, PULL, 'github/hello-world')).toBeNull();
  });

  it('falls back to the PR url when the check run has none', () => {
    const mapped = mapCheckRunToEvent(
      { ...FAILED_CHECK_RUN, html_url: null },
      PULL,
      'github/hello-world',
    );
    expect(mapped?.summary.url).toBe(PULL.html_url);
  });
});

describe('mapIssueToEvent (pure)', () => {
  const ISSUE: GitHubIssue = {
    id: 99,
    number: 12,
    title: 'Fix the widget',
    html_url: 'https://github.com/acme/widgets/issues/12',
  };

  it('maps a plain issue to an issue_assigned event', () => {
    expect(mapIssueToEvent(ISSUE, 'acme/widgets')).toEqual({
      dedupeKey: 'gh:issue:99',
      summary: {
        kind: 'issue_assigned',
        repo: 'acme/widgets',
        number: 12,
        title: 'Fix the widget',
        url: 'https://github.com/acme/widgets/issues/12',
      },
    });
  });

  it('ignores an item carrying a pull_request field — the issues endpoint also lists PRs', () => {
    expect(mapIssueToEvent({ ...ISSUE, pull_request: {} }, 'acme/widgets')).toBeNull();
  });
});

describe('classifyGitHubResponse (pure)', () => {
  /** A minimal header bag with the same `get` contract as `Headers`. */
  const headers = (entries: Record<string, string>): { get(name: string): string | null } => ({
    get: (name) => entries[name.toLowerCase()] ?? null,
  });

  it('classifies 429 as rate_limited, headers or not', () => {
    expect(classifyGitHubResponse(429)).toBe('rate_limited');
    expect(classifyGitHubResponse(429, headers({}))).toBe('rate_limited');
  });

  it('classifies a 403 carrying x-ratelimit-remaining: 0 as rate_limited', () => {
    expect(classifyGitHubResponse(403, headers({ 'x-ratelimit-remaining': '0' }))).toBe(
      'rate_limited',
    );
  });

  it('classifies a 403 carrying retry-after as rate_limited (secondary limit)', () => {
    expect(classifyGitHubResponse(403, headers({ 'retry-after': '60' }))).toBe('rate_limited');
  });

  it('classifies a BARE 403 as an ordinary error, never a rate limit', () => {
    // A revoked token, a missing scope or an archived repo all answer 403 with
    // no rate-limit headers. Backing off on those would park the watcher at a
    // 15-minute interval for ever, on a condition that never resolves itself.
    expect(classifyGitHubResponse(403)).toBe('error');
    expect(classifyGitHubResponse(403, headers({}))).toBe('error');
  });

  it('classifies a 403 with budget REMAINING as an error, not a rate limit', () => {
    expect(classifyGitHubResponse(403, headers({ 'x-ratelimit-remaining': '4999' }))).toBe('error');
  });

  it('classifies any other non-2xx as error', () => {
    expect(classifyGitHubResponse(404)).toBe('error');
    expect(classifyGitHubResponse(500)).toBe('error');
    expect(classifyGitHubResponse(199)).toBe('error');
    expect(classifyGitHubResponse(300)).toBe('error');
  });

  it('classifies 2xx as ok', () => {
    expect(classifyGitHubResponse(200)).toBe('ok');
    expect(classifyGitHubResponse(299)).toBe('ok');
  });
});

describe('GitHubWatchers construction and lifecycle (no network)', () => {
  function fakeProvider(): {
    getInstallationToken: () => Promise<{ token: string; expiresAt: null }>;
  } {
    return { getInstallationToken: () => Promise.resolve({ token: 'tok', expiresAt: null }) };
  }

  it('start() is idempotent — a second call does not schedule a second timer', async () => {
    const watcher = new GitHubWatchers({
      tokenProvider: fakeProvider(),
      login: 'octocat',
      repos: [],
      onEvent: () => undefined,
    });
    // Stopped again immediately: the 0ms timer scheduleNext(0) sets up has
    // not had a turn of the event loop yet, so this never performs a real
    // network call.
    watcher.start();
    watcher.start();
    await watcher.stop();
    expect(watcher.warnings).toBe(0);
  });

  it('stop() is idempotent even when never started', async () => {
    const watcher = new GitHubWatchers({
      tokenProvider: fakeProvider(),
      login: 'octocat',
      repos: [],
      onEvent: () => undefined,
    });
    await watcher.stop();
    await watcher.stop();
    expect(watcher.warnings).toBe(0);
  });

  it('falls back to the process oplog on stderr when no onWarning is supplied (plan M8)', () => {
    const watcher = new GitHubWatchers({
      tokenProvider: fakeProvider(),
      login: 'octocat',
      repos: [],
      onEvent: () => undefined,
    });
    const warnSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // `recordError` is the private method both `pollIssues` and
      // `pollChecks` funnel real failures through; calling it directly
      // exercises the default-onWarning branch and the rate-limit/non-rate-
      // limit classification without a real (or faked) network round trip.
      const watcherPrivate = watcher as unknown as {
        recordError: (error: unknown, context: string) => boolean;
      };
      expect(watcherPrivate.recordError(new Error('boom'), 'issues poll on acme/widgets')).toBe(
        false,
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'aziz-agent-host: warn: watchers: issues poll on acme/widgets: boom',
        ),
      );
      expect(watcher.warnings).toBe(1);

      expect(watcherPrivate.recordError(new RateLimitedError('rl'), 'ctx')).toBe(true);
      expect(watcher.warnings).toBe(2);

      // A non-Error thrown value stringifies rather than reading `.message`.
      expect(watcherPrivate.recordError('plain string', 'ctx')).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ctx: plain string'));
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('GitHubWatchers rescheduling (no network)', () => {
  /**
   * The reschedule must survive an exception escaping the poll loop: it is the
   * ONLY thing keeping the watcher alive, so losing it means the agent never
   * sees another GitHub event, silently.
   *
   * Driven against a real `GitHubWatchers` with a token provider that throws,
   * which is exactly what an expired credential looks like — no HTTP, no
   * simulator.
   */
  it('keeps polling after a tick whose token provider throws', async () => {
    let attempts = 0;
    const warnings: string[] = [];
    const watchers = new GitHubWatchers({
      tokenProvider: {
        getInstallationToken: () => {
          attempts += 1;
          return Promise.reject(new Error('installation revoked'));
        },
      },
      login: 'leo-bot',
      repos: ['acme/widgets'],
      intervalMs: 10,
      onEvent: () => {
        throw new Error('no event can be emitted without a token');
      },
      onWarning: (message) => warnings.push(message),
    });

    watchers.start();
    try {
      // Two full intervals: if `scheduleNext` were skipped on failure, the
      // count would freeze at the first tick's attempts.
      await vi.waitFor(() => expect(attempts).toBeGreaterThanOrEqual(4), {
        timeout: 2000,
        interval: 10,
      });
    } finally {
      await watchers.stop();
    }
    expect(warnings.length).toBeGreaterThan(0);
    expect(watchers.warnings).toBeGreaterThan(0);
  });

  it('stop() ends the rescheduling loop', async () => {
    let attempts = 0;
    const watchers = new GitHubWatchers({
      tokenProvider: {
        getInstallationToken: () => {
          attempts += 1;
          return Promise.reject(new Error('nope'));
        },
      },
      login: 'leo-bot',
      repos: ['acme/widgets'],
      intervalMs: 5,
      onEvent: () => undefined,
      onWarning: () => undefined,
    });

    watchers.start();
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(0), { timeout: 2000, interval: 5 });
    await watchers.stop();
    const frozen = attempts;
    await new Promise((resolve) => setTimeout(resolve, 60));
    // Exactly `frozen`, not "frozen plus a couple": `stop()` resolves only
    // once the poll in flight has returned, so there is no such thing as a
    // request still landing after it.
    expect(attempts).toBe(frozen);
  });
});
