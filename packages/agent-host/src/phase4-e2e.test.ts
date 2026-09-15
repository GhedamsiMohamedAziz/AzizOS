/**
 * Phase 4, lot E — the billed end-to-end that proves the `ship-feature`
 * PLAYBOOK really drives a real piece of work.
 *
 * Nothing is simulated: a real company task in a real SQLite company, a real
 * playbook read from this repository's own `playbooks/` directory, a real
 * `AgentRuntime` (policy, MCP servers, approval gate, hash-chained journal), a
 * real `claude` session, a real clone of
 * `GhedamsiMohamedAziz/aziz-test-playground`, and a real pull request on it.
 *
 * What it asserts, in one run:
 *
 * 1. the autonomy loop resolves the task's `playbook: ship-feature` reference
 *    against the frozen registry the RUNTIME loaded (the wiring under test),
 *    and journals the steps it injected (`playbook.injected`);
 * 2. the method really reached the model: the prompt sitting in the agent's
 *    own inbox contains the playbook's step titles and its exit criteria;
 * 3. a real pull request exists, on a dedicated branch, carrying the one file
 *    the task asked for.
 *
 * Cost control (plan rev. 2, §13 — this lot's budget is ~2 $ in total): ONE
 * session, `max_turns` 12, a hard `per_task` cap of 1 $ the host passes to the
 * CLI as `--max-budget-usd`, and a demand deliberately kept minimal (one text
 * file) so what is measured is the METHOD, not the model's cleverness.
 *
 * Cleanup: the PR is closed with its branch, the branch is force-deleted if it
 * survived, and everything is named `aziz-e2e-*` so a run that dies mid-way
 * leaves recognisable debris rather than silent junk.
 */

import { execFile, execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

import { Company } from '@aziz/company';
import { applySqlitePragmas, parseAgentConfig } from '@aziz/core';
import { afterAll, describe, expect, it } from 'vitest';

import {
  claudeVersion,
  ensureBuilt,
  ghToken,
  makeHomeAgent,
  testAgentYaml,
  withGitHubLock,
  E2E_PREFIX,
  TEST_REPO,
} from '../test/fixtures.js';
import { loadPlaybookRegistry } from './playbooks.js';
import { AgentRuntime } from './runtime.js';

const execFileAsync = promisify(execFile);

const CLI_VERSION = claudeVersion();
const GH_TOKEN = ghToken();
const GATED = CLI_VERSION === null || GH_TOKEN === null;

if (GATED) {
  console.warn(
    '[phase4-e2e.test] SKIPPED (loud): needs BOTH a `claude` binary on PATH and an ' +
      'authenticated `gh` (gh auth login). No mock is substituted for either.',
  );
} else {
  ensureBuilt();
}

/** The agent this suite runs as. */
const AGENT = 'leo';

/** Hard per-task cap handed to the CLI. One session, one dollar. */
const TASK_BUDGET_USD = 1;

/** This repository's own playbooks — the product content under test. */
const REPO_PLAYBOOKS_DIR = new URL('../../../playbooks', import.meta.url).pathname;

/** Branch this run works on; also what `afterAll` sweeps. */
const BRANCH = `${E2E_PREFIX}${String(Date.now())}-ship`;

async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

async function ghApi<T>(path: string): Promise<T> {
  return JSON.parse(await gh(['api', path])) as T;
}

/**
 * `node:sqlite`'s `DatabaseSyncOptions.readOnly` works on the pinned Node
 * runtime but is not in this repo's `@types/node` yet. Widening the option
 * type locally is the same one-line, reviewable move `dashboard-server.ts`
 * already makes, rather than bumping `@types/node` repo-wide.
 */
type DatabaseSyncOptionsWithReadOnly = ConstructorParameters<typeof DatabaseSync>[1] & {
  readOnly?: boolean;
};

/** The text of one inbox row, read straight from the agent's real SQLite. */
function inboxText(sqlitePath: string, messageId: string): string {
  const options: DatabaseSyncOptionsWithReadOnly = { readOnly: true };
  const db = new DatabaseSync(sqlitePath, options);
  // Every opener of a shared sqlite file in this codebase applies the same
  // busy-timeout pragma; a bare `new DatabaseSync` is documented as a bug.
  applySqlitePragmas(db, { readOnly: true });
  try {
    const row = db.prepare('SELECT text FROM messages WHERE id = ?').get(messageId) as
      { text: string } | undefined;
    return row?.text ?? '';
  } finally {
    db.close();
  }
}

afterAll(async () => {
  if (GATED) return;
  try {
    const open = await ghApi<{ number: number; head: { ref: string } }[]>(
      `repos/${TEST_REPO}/pulls?state=open&per_page=50`,
    );
    for (const pull of open) {
      if (pull.head.ref.startsWith(E2E_PREFIX)) {
        await gh(['pr', 'close', String(pull.number), '-R', TEST_REPO, '-d']).catch(
          () => undefined,
        );
      }
    }
  } catch {
    // A sweep that cannot list must not fail the suite it cleans up after.
  }
  try {
    const branches = await ghApi<{ name: string }[]>(`repos/${TEST_REPO}/branches?per_page=100`);
    for (const branch of branches) {
      if (branch.name.startsWith(E2E_PREFIX)) {
        await gh(['api', '-X', 'DELETE', `repos/${TEST_REPO}/git/refs/heads/${branch.name}`]).catch(
          () => undefined,
        );
      }
    }
  } catch {
    // Same reasoning.
  }
}, 300_000);

describe.skipIf(GATED)('phase 4 end-to-end: the ship-feature playbook, for real', () => {
  it(
    'drives a real PR from a company task carrying `playbook: ship-feature`',
    async () => {
      // The shared repository lock: this run pushes a branch and opens a PR on
      // the same repository the phase-3 suite works in.
      await withGitHubLock(async () => {
        // The persona is the TRUSTED half: how to work, never what to do. The
        // "what" arrives only through the task's description, fenced as
        // untrusted data, and the METHOD only through the playbook.
        const persona = [
          'Tu es une ingenieure autonome. Tu suis la methode du playbook injecte, dans l ordre.',
          `Travaille dans le depot deja clone du workspace courant, sur la branche "${BRANCH}"`,
          `(git checkout -b ${BRANCH}).`,
          'Ouvre la pull request avec :',
          `gh pr create --head ${BRANCH} --base main --title "${BRANCH}" --body "aziz-e2e ship-feature"`,
          '',
          'Regles absolues :',
          '- UNE seule commande par appel Bash : jamais de &&, de ; ni de pipe.',
          '- L etape Tests du playbook n a pas de test automatise a produire pour un simple',
          '  fichier texte : verifie le contenu du fichier et passe a la suite.',
          '- Ne lis ni ne modifie rien en dehors du workspace.',
          '- Arrete-toi des que la PR est ouverte et la tache mise a jour.',
        ].join('\n');

        let yaml = testAgentYaml({
          maxTurns: 12,
          persona,
          // Only the company source: this run must not pick up a GitHub issue
          // another suite left behind.
          selfAssign: ['company:tasks:assigned'],
          auto: [
            'Read',
            'Write',
            'Edit',
            'Glob',
            'Grep',
            'Bash(git *)',
            'Bash(gh pr create*)',
            'mcp__azizco__*',
            'mcp__aziz__*',
          ],
          ask: [],
          deny: ['WebFetch', 'WebSearch', 'Bash(curl *)', 'Bash(rm -rf *)', 'Bash(sudo *)'],
          ask_timeout: '10m',
        });
        yaml = yaml
          .replace('name: testbot', `name: ${AGENT}`)
          .replace('    per_task: 0.5', `    per_task: ${String(TASK_BUDGET_USD)}`)
          .replace('active_hours: "09:00-18:00"', 'active_hours: "00:00-00:00"')
          .replace('  repos: []', `  repos: ${JSON.stringify([TEST_REPO])}`)
          .replace(
            'accounts: {}',
            'accounts:\n  github:\n    kind: pat\n    login: GhedamsiMohamedAziz',
          );
        const config = parseAgentConfig(yaml);

        const agent = await makeHomeAgent(AGENT, yaml, { GITHUB_PAT: GH_TOKEN as string });
        // A fresh clone, with the credential embedded in the remote so the real
        // `git push` uses the same token the host injects into the session.
        const workspace = agent.options.workspaceCwd;
        execFileSync(
          'git',
          [
            'clone',
            '--depth',
            '1',
            `https://x-access-token:${GH_TOKEN as string}@github.com/${TEST_REPO}.git`,
            workspace,
          ],
          { stdio: 'ignore' },
        );
        execFileSync('git', ['-C', workspace, 'config', 'user.email', 'leo@example.com']);
        execFileSync('git', ['-C', workspace, 'config', 'user.name', 'Leo E2E']);

        const company = new Company({
          dbPath: join(agent.home, 'company.sqlite'),
          journal: agent.journal,
        });
        const human = { name: 'boss', kind: 'human' as const };
        const goal = await company.createGoal(human, {
          title: `${E2E_PREFIX}goal`,
          why: 'Prouver que le playbook ship-feature pilote un vrai travail.',
        });
        const project = await company.createProject(human, {
          goalId: goal.id,
          title: `${E2E_PREFIX}project`,
        });
        const task = await company.createTask(human, {
          projectId: project.id,
          title: `${E2E_PREFIX}ship feature.txt`,
          // The MINIMAL demand, plus the playbook reference the loop extracts.
          description: [
            'Add a file named `feature.txt` at the repository root, containing exactly `ok`.',
            'Open a pull request for it, following the playbook.',
            '',
            'playbook: ship-feature',
          ].join('\n'),
          assignee: AGENT,
        });
        await company.updateTaskStatus(human, task.id, 'ready');

        const runtime = new AgentRuntime({
          ...agent.options,
          config,
          company,
          // The wiring this suite exists to prove: the runtime loads the
          // product's playbooks and hands them, frozen, to the autonomy loop.
          playbooksDir: REPO_PLAYBOOKS_DIR,
          // A throttled shared subscription can make a legitimate 12-turn task
          // crawl well past the backend's 10-minute default.
          claudeRunTimeoutMs: 25 * 60 * 1000,
        });
        await runtime.start();

        try {
          // (1) The loop takes the task and resolves its playbook.
          await runtime.autonomyTick();

          const afterTick = await agent.journal.read();
          const loaded = afterTick.find((event) => event.type === 'playbooks.loaded');
          expect(loaded?.data['names']).toContain('ship-feature');

          const injected = afterTick.find((event) => event.type === 'playbook.injected');
          expect(injected, 'the runtime never injected a playbook into the task').toBeDefined();
          expect(injected?.data['name']).toBe('ship-feature');

          const enqueued = afterTick.filter((event) => event.type === 'autonomy.task.enqueued');
          expect(enqueued).toHaveLength(1);
          const messageId = String(enqueued[0]?.data['messageId']);

          // (2) The METHOD really reached the prompt. Read from the agent's own
          // inbox database — the exact text the runtime hands to `claude`.
          const prompt = inboxText(agent.options.stateDir + '/aziz.sqlite', messageId);
          const registry = await loadPlaybookRegistry(REPO_PLAYBOOKS_DIR);
          const playbook = registry.get('ship-feature');
          expect(playbook).toBeDefined();
          for (const step of playbook?.steps ?? []) {
            expect(prompt).toContain(step.title);
            expect(prompt).toContain(step.exit_criteria);
          }
          expect(prompt).toContain('playbook_method');
          // The demand itself is still fenced as untrusted external content.
          expect(prompt).toContain('external_content');

          // (3) The billed part: one real session, one real pull request.
          await runtime.drainInbox();

          const events = await agent.journal.read();
          const usage = events.filter((event) => event.type === 'session.usage');
          const spent = usage.reduce(
            (total, event) => total + Number(event.data['costUsd'] ?? 0),
            0,
          );
          console.log(`[phase4-e2e] cost of the ship-feature run: $${spent.toFixed(4)}`);
          expect(spent).toBeLessThanOrEqual(TASK_BUDGET_USD * 1.5);

          const pulls = await ghApi<{ number: number; head: { ref: string }; html_url: string }[]>(
            `repos/${TEST_REPO}/pulls?state=open&per_page=50`,
          );
          const pull = pulls.find((candidate) => candidate.head.ref === BRANCH);
          expect(
            pull,
            `no open PR on branch ${BRANCH}; open: ${pulls.map((p) => p.head.ref).join()}`,
          ).toBeDefined();
          console.log(`[phase4-e2e] pull request: ${pull?.html_url ?? '(none)'}`);

          const file = await ghApi<{ content: string; encoding: string }>(
            `repos/${TEST_REPO}/contents/feature.txt?ref=${BRANCH}`,
          );
          expect(file.encoding).toBe('base64');
          expect(Buffer.from(file.content, 'base64').toString('utf8').trim()).toBe('ok');

          // The audit chain survived a real, unattended, playbook-driven run.
          expect(await agent.journal.verify()).toBeNull();
        } finally {
          await runtime.shutdown();
          company.close();
          await rm(agent.home, { recursive: true, force: true });
        }
      });
    },
    45 * 60 * 1000,
  );
});
