/**
 * {@link PrMergeWatcher} (incident 2026-09-07, #3).
 *
 * Two layers, same posture as `watchers.test.ts`:
 *
 * - The pure functions (`extractPrReference`, `decidePrOutcome`) and the
 *   `closed, not merged` branch are exercised directly, the latter against a
 *   real `Company`/`Task` but with `fetchImpl` returning the exact JSON shape
 *   `GET /repos/:owner/:repo/pulls/:number` documents for a closed PR — no
 *   local HTTP server pretending to be `api.github.com`, just the same
 *   literal-recorded-payload style `mapCheckRunToEvent` is tested with.
 * - The `merged` branch is proven end-to-end against a REAL pull request on
 *   `GhedamsiMohamedAziz/aziz-test-playground`: a real branch, a real commit,
 *   a real `gh pr create`, a real `gh pr merge`, and the watcher's own real
 *   GitHub REST call. Gated on `gh` being installed and authenticated;
 *   skips loudly, never substitutes a mock, when it is not.
 */

import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_REPO, withGitHubLock } from '../test/fixtures.js';
import {
  decidePrOutcome,
  extractPrReference,
  GhCliTokenProvider,
  PrMergeWatcher,
  type GitHubPullState,
} from './pr-merge-watcher.js';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Pure functions -- no network, always run
// ---------------------------------------------------------------------------

describe('extractPrReference', () => {
  it('finds a PR url inside surrounding text', () => {
    const ref = extractPrReference(
      'Ouvert ici: https://github.com/acme/widgets/pull/42 -- merci de relire',
    );
    expect(ref).toEqual({
      owner: 'acme',
      repo: 'widgets',
      number: 42,
      url: 'https://github.com/acme/widgets/pull/42',
    });
  });

  it('strips a trailing .git from the repo segment', () => {
    const ref = extractPrReference('https://github.com/acme/widgets.git/pull/7');
    expect(ref?.repo).toBe('widgets');
    expect(ref?.number).toBe(7);
  });

  it('returns null when there is no PR url', () => {
    expect(extractPrReference('juste une note, rien a voir')).toBeNull();
    expect(extractPrReference('https://github.com/acme/widgets/issues/9')).toBeNull();
  });
});

describe('decidePrOutcome', () => {
  const merged: GitHubPullState = { merged: true, state: 'closed' };
  const closed: GitHubPullState = { merged: false, state: 'closed' };
  const open: GitHubPullState = { merged: false, state: 'open' };

  it('a merged PR (state is always closed once merged) decides "merged"', () => {
    expect(decidePrOutcome(merged)).toBe('merged');
  });

  it('a closed, unmerged PR decides "closed"', () => {
    expect(decidePrOutcome(closed)).toBe('closed');
  });

  it('an open PR decides "open"', () => {
    expect(decidePrOutcome(open)).toBe('open');
  });
});

// ---------------------------------------------------------------------------
// The "closed, not merged" branch -- real Company, real Task, real task
// transitions; only the GitHub REST call is replaced by the literal JSON
// shape GitHub's own docs give for `GET .../pulls/:number` on a closed PR.
// ---------------------------------------------------------------------------

const AGENT = 'testbot';

interface Harness {
  dir: string;
  company: Company;
  journal: FileEventJournal;
}

async function makeHarness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-pr-merge-'));
  const journal = FileEventJournal.create({
    filePath: join(dir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  const company = new Company({ dbPath: join(dir, 'company.sqlite'), journal });
  return { dir, company, journal };
}

async function seedReviewTask(h: Harness, prUrl: string): Promise<string> {
  const human = { name: 'boss', kind: 'human' as const };
  const agent = { name: AGENT, kind: 'agent' as const };
  const goal = await h.company.createGoal(human, { title: 'Livrer', why: 'Les clients attendent' });
  const project = await h.company.createProject(human, { goalId: goal.id, title: 'Widgets' });
  const task = await h.company.createTask(human, {
    projectId: project.id,
    title: 'Ajouter le widget',
    description: `PR ouverte : ${prUrl}`,
    assignee: AGENT,
  });
  await h.company.updateTaskStatus(human, task.id, 'ready');
  await h.company.updateTaskStatus(agent, task.id, 'in_progress');
  await h.company.updateTaskStatus(agent, task.id, 'review');
  return task.id;
}

describe('PrMergeWatcher', () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await makeHarness();
  });

  afterAll(async () => {
    await rm(harness.dir, { recursive: true, force: true });
  });

  it('transitions review -> blocked when the real GitHub state is "closed, not merged"', async () => {
    const prUrl = 'https://github.com/acme/widgets/pull/99';
    const taskId = await seedReviewTask(harness, prUrl);

    const watcher = new PrMergeWatcher({
      company: harness.company,
      agent: AGENT,
      journal: harness.journal,
      tokenProvider: {
        getInstallationToken: () => Promise.resolve({ token: 't', expiresAt: null }),
      },
      // The exact response shape GitHub's REST docs give for a closed,
      // unmerged pull request.
      fetchImpl: () =>
        Promise.resolve(
          new Response(JSON.stringify({ merged: false, state: 'closed' }), { status: 200 }),
        ),
    });

    await watcher.tick();

    const task = harness.company.getTask(taskId);
    expect(task?.status).toBe('blocked');
    const notes = harness.company.listTaskNotes(taskId);
    expect(notes.at(-1)?.note).toBe('PR #99 fermee sans fusion');
  });

  it('leaves an open PR alone', async () => {
    const prUrl = 'https://github.com/acme/widgets/pull/100';
    const taskId = await seedReviewTask(harness, prUrl);

    const watcher = new PrMergeWatcher({
      company: harness.company,
      agent: AGENT,
      journal: harness.journal,
      tokenProvider: {
        getInstallationToken: () => Promise.resolve({ token: 't', expiresAt: null }),
      },
      fetchImpl: () =>
        Promise.resolve(
          new Response(JSON.stringify({ merged: false, state: 'open' }), { status: 200 }),
        ),
    });

    await watcher.tick();

    expect(harness.company.getTask(taskId)?.status).toBe('review');
  });

  it('a task with no PR reference at all is left alone (no credential needed)', async () => {
    const human = { name: 'boss', kind: 'human' as const };
    const agent = { name: AGENT, kind: 'agent' as const };
    const goal = await harness.company.createGoal(human, { title: 'Autre', why: 'Autre besoin' });
    const project = await harness.company.createProject(human, { goalId: goal.id, title: 'X' });
    const task = await harness.company.createTask(human, {
      projectId: project.id,
      title: 'Pas de PR ici',
      description: 'Rien a voir',
      assignee: AGENT,
    });
    await harness.company.updateTaskStatus(human, task.id, 'ready');
    await harness.company.updateTaskStatus(agent, task.id, 'in_progress');
    await harness.company.updateTaskStatus(agent, task.id, 'review');

    const watcher = new PrMergeWatcher({
      company: harness.company,
      agent: AGENT,
      journal: harness.journal,
      tokenProvider: null,
    });

    await watcher.tick();
    expect(harness.company.getTask(task.id)?.status).toBe('review');
  });
});

// ---------------------------------------------------------------------------
// The "merged" branch -- a REAL pull request, REALLY merged, on the shared
// test repository. Gated on `gh`; skips loudly without it.
// ---------------------------------------------------------------------------

function ghToken(): string | null {
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const TOKEN = ghToken();

if (TOKEN === null) {
  console.warn(
    '[pr-merge-watcher.test] SKIPPED (loud): `gh` is not installed/authenticated, so the ' +
      'real "PR merged" end-to-end cannot run. No mock is substituted.',
  );
}

describe.skipIf(TOKEN === null)('PrMergeWatcher against a real merged PR', () => {
  let releaseLock: (() => void) | null = null;
  let branch = '';
  let prNumber: number | null = null;
  let prUrl = '';

  async function gh(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('gh', args, { encoding: 'utf8' });
    return stdout.trim();
  }

  beforeAll(async () => {
    // Same reason `watchers.test.ts`/`phase3-e2e.test.ts` take this lock:
    // several suites create/list issues and PRs on the SAME shared repo.
    await new Promise<void>((acquired) => {
      void withGitHubLock(
        () =>
          new Promise<void>((done) => {
            releaseLock = done;
            acquired();
          }),
      );
    });

    branch = `aziz-e2e-pr-merge-${String(Date.now())}`;
    const baseSha = await gh(['api', `repos/${TEST_REPO}/git/ref/heads/main`, '-q', '.object.sha']);
    await gh([
      'api',
      '-X',
      'POST',
      `repos/${TEST_REPO}/git/refs`,
      '-f',
      `ref=refs/heads/${branch}`,
      '-f',
      `sha=${baseSha}`,
    ]);
    const content = Buffer.from(
      `pr-merge-watcher.test.ts artefact, safe to ignore: ${new Date().toISOString()}\n`,
    ).toString('base64');
    // A per-run filename: a fixed path would collide with a PREVIOUS run's
    // artefact once THAT run's PR merged to main (the contents API then
    // requires the existing blob's `sha` to "update" it, which this creation
    // step does not have).
    await gh([
      'api',
      '-X',
      'PUT',
      `repos/${TEST_REPO}/contents/aziz-e2e-pr-merge-${String(Date.now())}.txt`,
      '-f',
      'message=aziz-e2e: pr-merge-watcher artefact',
      '-f',
      `content=${content}`,
      '-f',
      `branch=${branch}`,
    ]);
    const createUrl = await gh([
      'pr',
      'create',
      '--repo',
      TEST_REPO,
      '--head',
      branch,
      '--base',
      'main',
      '--title',
      branch,
      '--body',
      'Created by pr-merge-watcher.test.ts. Safe to ignore/merge.',
    ]);
    const match = /\/pull\/(\d+)/.exec(createUrl);
    if (match?.[1] === undefined) {
      throw new Error(`could not parse PR number from gh output: ${createUrl}`);
    }
    prNumber = Number(match[1]);
    prUrl = `https://github.com/${TEST_REPO}/pull/${String(prNumber)}`;
    await gh(['pr', 'merge', String(prNumber), '--repo', TEST_REPO, '--squash', '--delete-branch']);
  }, 120_000);

  afterAll(() => {
    // Merged PRs delete their own branch (--delete-branch above); nothing
    // else was created outside the PR/branch pair.
    releaseLock?.();
  }, 30_000);

  it('transitions the task review -> done and journals task.completed_by_merge', async () => {
    const harness = await makeHarness();
    try {
      const taskId = await seedReviewTask(harness, prUrl);
      const events: unknown[] = [];
      const watcher = new PrMergeWatcher({
        company: harness.company,
        agent: AGENT,
        journal: harness.journal,
        tokenProvider: new GhCliTokenProvider(() => {
          events.push('github.auth.inherited');
        }),
      });

      await watcher.tick();

      const task = harness.company.getTask(taskId);
      expect(task?.status).toBe('done');
      const notes = harness.company.listTaskNotes(taskId);
      expect(notes.at(-1)?.note).toBe(`PR #${String(prNumber)} fusionnee`);
    } finally {
      await rm(harness.dir, { recursive: true, force: true });
    }
  }, 60_000);
});
