/**
 * PR-merge watcher (incident 2026-09-07, #3 — `PR #2 merged by a human, task
 * left in "review" forever`).
 *
 * A task an agent moved to `review` because it opened a pull request has no
 * way back into the lifecycle once a HUMAN merges (or closes) that PR from
 * GitHub's own UI — the loop never asked about it again. This polls, on its
 * own timer, every one of the agent's own `review` tasks that name a GitHub
 * PR (in the title, the description, or a note) and closes the loop:
 *
 * - **merged** — `review -> done`, note `"PR #N fusionnee"`, plus a
 *   distinct `task.completed_by_merge {taskId, pr}` event a dashboard/eval
 *   can key on without parsing the note text.
 * - **closed, not merged** — `review -> blocked`, note
 *   `"PR #N fermee sans fusion"`.
 * - **still open** — left alone; tried again next tick.
 *
 * Dedup is free: either branch above moves the task OUT of `status:
 * 'review'`, so `Company.listTasks({ assignee, status: 'review' })` never
 * offers it again on the next tick. There is no separate "already handled"
 * set to maintain, and nothing here ever touches a `done` task — the
 * `review` filter is the only thing this class ever reads by status, and a
 * task that is already `done` (or `blocked`, `backlog`, ...) is invisible to
 * it by construction.
 *
 * Same failure posture as {@link "./watchers.js".GitHubWatchers}: a broken
 * poll for one task (network error, malformed PR reference, an already-
 * transitioned task racing a human's own `aziz task update`) is warned about
 * and skipped, never thrown out of `tick()` — one bad task must not stop the
 * rest of the walk, and must not stop the NEXT tick either.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import type { Company, Task } from '@aziz/company';
import { createOplog, type EventJournal, type GitToken, type GitTokenProvider } from '@aziz/core';

const execFileAsync = promisify(execFile);

/** Matches the first GitHub PR URL in a blob of text. */
const PR_URL_RE = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/;

export interface PrReference {
  owner: string;
  repo: string;
  number: number;
  url: string;
}

/**
 * Find the first GitHub PR URL in `text`, or `null`. Pure — no network, no
 * state — so the regex itself is exercised directly in tests without a real
 * repository.
 */
export function extractPrReference(text: string): PrReference | null {
  const match = PR_URL_RE.exec(text);
  if (match === null) {
    return null;
  }
  const [, owner, repoRaw, numberRaw] = match;
  if (owner === undefined || repoRaw === undefined || numberRaw === undefined) {
    return null;
  }
  const repo = repoRaw.replace(/\.git$/, '');
  const number = Number(numberRaw);
  return {
    owner,
    repo,
    number,
    // The regex itself only anchors on "github.com/..." (it must not miss a
    // reference that dropped the scheme in a note); a real GitHub PR link is
    // always https, so that is what is recorded regardless of how it was
    // written in the source text.
    url: `https://github.com/${owner}/${repo}/pull/${String(number)}`,
  };
}

/** The subset of `GET /repos/:owner/:repo/pulls/:number` this module reads. */
export interface GitHubPullState {
  merged: boolean;
  state: 'open' | 'closed';
}

/** Pure decision from a PR's real state to what the task transition should be. */
export function decidePrOutcome(pr: GitHubPullState): 'merged' | 'closed' | 'open' {
  if (pr.merged) {
    return 'merged';
  }
  if (pr.state === 'closed') {
    return 'closed';
  }
  return 'open';
}

/**
 * The MACHINE's credential — whatever `gh` on THIS host is authenticated as.
 *
 * **Development only.** This used to be the automatic fallback for an agent
 * whose vault held no GitHub identity, which meant an agent polled (and could
 * act on) GitHub as the human who started the host. That fallback is gone:
 * `AgentRuntime` now passes `tokenProvider: null` in that case, and only
 * constructs this provider when `AZIZ_ALLOW_MACHINE_GH=1` is explicitly set
 * (see `github-identity.ts` and ADR-0012). {@link onFirstUse} still fires once
 * per process so the borrowing is journaled rather than silent.
 */
export class GhCliTokenProvider implements GitTokenProvider {
  private announced = false;

  constructor(private readonly onFirstUse: () => void) {}

  async getInstallationToken(): Promise<GitToken> {
    const { stdout } = await execFileAsync('gh', ['auth', 'token']);
    const token = stdout.trim();
    if (token.length === 0) {
      throw new Error('gh auth token returned no credential');
    }
    if (!this.announced) {
      this.announced = true;
      this.onFirstUse();
    }
    return { token, expiresAt: null };
  }
}

export interface PrMergeWatcherOptions {
  company: Company;
  /** This agent's name, both the `listTasks` filter and the actor for the transition. */
  agent: string;
  journal: EventJournal;
  /** `null` disables polling entirely (no credential of any kind available). */
  tokenProvider: GitTokenProvider | null;
  /** Poll period. Defaults to 5 minutes (incident's own "N minutes (5)"). */
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  onWarning?: (message: string) => void;
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

export class PrMergeWatcher {
  private readonly options: PrMergeWatcherOptions;
  private readonly intervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onWarning: (message: string) => void;

  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(options: PrMergeWatcherOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.onWarning =
      options.onWarning ??
      ((message: string): void => {
        createOplog('aziz-agent-host').warn(`pr-merge-watcher: ${message}`);
      });
  }

  /** Start polling. Idempotent, and a no-op when there is no credential at all. */
  start(): void {
    if (!this.stopped || this.options.tokenProvider === null) {
      return;
    }
    this.stopped = false;
    this.scheduleNext(0);
  }

  /** Stop polling. Idempotent, and leaves no timer alive. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      void this.tick();
    }, delayMs);
    this.timer.unref();
  }

  /** Run one poll of every `review` task, then reschedule regardless of outcome. */
  async tick(): Promise<void> {
    try {
      const tasks = this.options.company.listTasks({
        assignee: this.options.agent,
        status: 'review',
      });
      for (const task of tasks) {
        try {
          await this.pollTask(task);
        } catch (error) {
          this.onWarning(
            `PR-merge poll failed for task ${task.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } finally {
      this.scheduleNext(this.intervalMs);
    }
  }

  private findPrReference(task: Task): PrReference | null {
    const fromTitle = extractPrReference(task.title);
    if (fromTitle !== null) {
      return fromTitle;
    }
    const fromDescription = extractPrReference(task.description);
    if (fromDescription !== null) {
      return fromDescription;
    }
    for (const note of this.options.company.listTaskNotes(task.id)) {
      const found = extractPrReference(note.note);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }

  private async pollTask(task: Task): Promise<void> {
    const ref = this.findPrReference(task);
    if (ref === null) {
      return;
    }
    const pr = await this.fetchPr(ref);
    const outcome = decidePrOutcome(pr);
    if (outcome === 'open') {
      return;
    }
    // The task's own status may have moved on already (a human ran `aziz
    // task update` in the same window) -- `updateTaskStatus` enforces the
    // real transition table and throws `CompanyConflictError`/
    // `CompanyValidationError` rather than silently overwriting a status
    // this poll's snapshot no longer matches; `tick()`'s per-task try/catch
    // is what makes that safe to just skip.
    const actor = { name: this.options.agent, kind: 'agent' as const };
    if (outcome === 'merged') {
      await this.options.company.updateTaskStatus(
        actor,
        task.id,
        'done',
        `PR #${String(ref.number)} fusionnee`,
      );
      await this.options.journal.append({
        ts: new Date().toISOString(),
        agent: this.options.agent,
        type: 'task.completed_by_merge',
        data: { taskId: task.id, pr: ref.url },
      });
    } else {
      await this.options.company.updateTaskStatus(
        actor,
        task.id,
        'blocked',
        `PR #${String(ref.number)} fermee sans fusion`,
      );
    }
  }

  private async fetchPr(ref: PrReference): Promise<GitHubPullState> {
    const provider = this.options.tokenProvider;
    if (provider === null) {
      throw new Error('no GitHub credential available');
    }
    const { token } = await provider.getInstallationToken();
    const response = await this.fetchImpl(
      `https://api.github.com/repos/${ref.owner}/${ref.repo}/pulls/${String(ref.number)}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'aziz-agent-host',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub returned ${String(response.status)} for PR ${ref.url}`);
    }
    const body = (await response.json()) as { merged?: unknown; state?: unknown };
    return {
      merged: body.merged === true,
      state: body.state === 'closed' ? 'closed' : 'open',
    };
  }
}
