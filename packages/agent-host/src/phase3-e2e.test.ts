/**
 * Phase 3, lot G — the end-to-end suite that spends real money and touches a
 * real GitHub repository.
 *
 * Nothing here is simulated. No local HTTP server pretends to be
 * `api.github.com`, no fake `claude` answers a canned reply, no in-memory
 * company stands in for the SQLite one. Every assertion is made against the
 * real artefact: a real issue on `GhedamsiMohamedAziz/aziz-test-playground`,
 * a real pull request, a real file inside it, a real approval travelling
 * through the real `aziz` CLI over the real host socket, a real lesson in a
 * real SQLite memory.
 *
 * Five scenarios, in order (the plan's "E2e réels"):
 *
 * a. **Issue → PR, unattended** — the criterion. The test creates an issue,
 *    assigns it, and then only ticks the clock. The agent picks the issue up
 *    on its own, works in a fresh clone, and opens a real pull request.
 * b. **Budget** — `per_day` at 0.01 with the day already spent: the loop
 *    refuses to enqueue and journals `budget.exhausted`.
 * c. **Approvals through the CLI** — a `supervised` agent needs a `Write`
 *    (downgraded to `ask`); the real `aziz approvals list` shows the request
 *    while the run is blocked on it, and `aziz approvals approve` unblocks it.
 * d. **Rollback** — revise, corrupt `agent.yaml` on disk, roll back through
 *    the CLI, restart, and hold a real (short) conversation.
 * e. **Nightly retro** — a filled journal, a real `fast`-tier retro session,
 *    at least one lesson in `lessons`, and that lesson in the NEXT session's
 *    digest.
 *
 * Cost control, because this suite is billed (plan rev. 2, §13): one agent,
 * `describe.sequential`, low `max_turns`, `fast` tier wherever the model's
 * intelligence is not what is under test, and a per-task budget cap the host
 * passes to the CLI as `--max-budget-usd`. The whole suite targets well under
 * 3 $.
 *
 * Cleanup: every artefact is prefixed `aziz-e2e-` and removed in `afterAll` —
 * pull requests closed with their branch deleted, issues closed, stray
 * `aziz-e2e-*` branches pruned. A run that dies mid-way leaves recognisable
 * debris rather than silent junk.
 */

import { execFile, execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Company } from '@aziz/company';
import { FileEventJournal, parseAgentConfig } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  claudeVersion,
  ensureBuilt,
  ensureCliBuilt,
  ghToken,
  inboundDm,
  makeHomeAgent,
  testAgentYaml,
  withGitHubLock,
  E2E_PREFIX,
  TEST_REPO,
} from '../test/fixtures.js';
import { AutonomyLoop } from './autonomy.js';
import { Inbox } from './inbox.js';
import { HostRhythm, resolveGitHubLogin } from './rhythm.js';
import { AgentRuntime } from './runtime.js';

const execFileAsync = promisify(execFile);

const CLI_VERSION = claudeVersion();
const GH_TOKEN = ghToken();
const GATED = CLI_VERSION === null || GH_TOKEN === null;

if (GATED) {
  console.warn(
    '[phase3-e2e.test] SKIPPED (loud): needs BOTH a `claude` binary on PATH and an ' +
      'authenticated `gh` (gh auth login). No mock is substituted for either.',
  );
} else {
  ensureBuilt();
  ensureCliBuilt();
}

/** The agent this suite runs as. */
const AGENT = 'leo';
/** Bounds any single billed run in this suite. */
const TASK_BUDGET_USD = 1.5;

/** Unique, sweepable name for one artefact of this run. */
function e2eName(suffix: string): string {
  return `${E2E_PREFIX}${String(Date.now())}-${suffix}`;
}

// ---------------------------------------------------------------------------
// Real GitHub, driven through the real `gh` binary
// ---------------------------------------------------------------------------

/** One `gh` invocation against the test repository. Throws on a non-zero exit. */
async function gh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim();
}

/** `gh api`, parsed. */
async function ghApi<T>(path: string, extra: string[] = []): Promise<T> {
  return JSON.parse(await gh(['api', path, ...extra])) as T;
}

/** Artefacts to sweep in `afterAll`, newest first. */
const createdIssues: number[] = [];
const createdBranches: string[] = [];

// ---------------------------------------------------------------------------
// The real `aziz` CLI, driven as a child process
// ---------------------------------------------------------------------------

let cliEntry = '';

/**
 * Run the real `aziz` CLI against the temporary `$AZIZ_HOME`.
 *
 * A child process, deliberately: importing the CLI's commander tree from this
 * package would create a dependency cycle (`@aziz/cli` already depends on
 * `@aziz/agent-host`), and the point of these assertions is the *operator's*
 * path — argv in, stdout out, the same binary a human types.
 */
async function aziz(home: string, args: string[]): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
      encoding: 'utf8',
      env: { ...process.env, AZIZ_HOME: home },
      maxBuffer: 4 * 1024 * 1024,
    });
    return { stdout, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: `${failure.stdout ?? ''}${failure.stderr ?? ''}`, code: failure.code ?? 1 };
  }
}

// ---------------------------------------------------------------------------
// `agent.yaml` for this suite
// ---------------------------------------------------------------------------

interface E2eAgentOptions {
  auto?: string[];
  ask?: string[];
  deny?: string[];
  level?: 'full' | 'guarded' | 'supervised';
  repos?: string[];
  maxTurns?: number;
  askTimeout?: string;
  persona?: string;
  tier?: 'high' | 'standard' | 'fast';
  withGithub?: boolean;
}

/**
 * The suite's `agent.yaml`, built from the shared fixture and adjusted for
 * phase 3: a real GitHub identity, a real repository, the builtin memory the
 * retro writes into, and a `per_task` cap the host hands the CLI.
 */
function e2eYaml(options: E2eAgentOptions = {}): string {
  const list = (values: string[]): string => JSON.stringify(values);
  let yaml = testAgentYaml({
    auto: options.auto ?? [],
    ask: options.ask ?? [],
    deny: options.deny ?? [],
    ask_timeout: options.askTimeout ?? '10m',
    ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
    ...(options.persona === undefined ? {} : { persona: options.persona }),
  });
  yaml = yaml
    .replace('name: testbot', `name: ${AGENT}`)
    .replace('tier: standard', `tier: ${options.tier ?? 'standard'}`)
    .replace('  level: guarded', `  level: ${options.level ?? 'guarded'}`)
    .replace('backend: claude-mem', 'backend: builtin-sqlite')
    .replace('  scopes: [tasks]', '  scopes: [tasks, lessons]')
    .replace('    per_task: 0.5', `    per_task: ${String(TASK_BUDGET_USD)}`)
    // Always inside active hours: presence gating has its own suite, and a
    // billed end-to-end must not depend on the wall clock of the machine.
    .replace('active_hours: "09:00-18:00"', 'active_hours: "00:00-00:00"')
    .replace('  repos: []', `  repos: ${list(options.repos ?? [])}`);
  if (options.withGithub !== false) {
    yaml = yaml.replace(
      'accounts: {}',
      'accounts:\n  github:\n    kind: pat\n    login: GhedamsiMohamedAziz',
    );
  }
  return yaml;
}

// ---------------------------------------------------------------------------

beforeAll(() => {
  if (GATED) return;
  cliEntry = ensureCliBuilt();
});

afterAll(async () => {
  if (GATED) return;
  // Close every pull request this run opened, deleting its branch with it.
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
    // A sweep that cannot list must not fail the suite it is cleaning up
    // after; the prefix is what makes the debris recognisable by hand.
  }
  for (const number of createdIssues) {
    await gh(['issue', 'close', String(number), '-R', TEST_REPO]).catch(() => undefined);
  }
  // Any branch the agent pushed and no PR claimed.
  try {
    const branches = await ghApi<{ name: string }[]>(`repos/${TEST_REPO}/branches?per_page=100`);
    for (const branch of branches) {
      if (branch.name.startsWith(E2E_PREFIX) || createdBranches.includes(branch.name)) {
        await gh(['api', '-X', 'DELETE', `repos/${TEST_REPO}/git/refs/heads/${branch.name}`]).catch(
          () => undefined,
        );
      }
    }
  } catch {
    // Same reasoning as above.
  }
}, 300_000);

// Tests inside one file run in declaration order (nothing here is marked
// `.concurrent`), which is what keeps the billed scenarios serialised.
describe.skipIf(GATED)('phase 3 end-to-end (real GitHub, real claude)', () => {
  // -------------------------------------------------------------------------
  // Login resolution — the very first thing the wiring does
  // -------------------------------------------------------------------------

  it('resolves the agent GitHub login from the real /user endpoint', async () => {
    const config = parseAgentConfig(e2eYaml({ repos: [TEST_REPO] }));
    const login = await resolveGitHubLogin(config, {
      getInstallationToken: () => Promise.resolve({ token: GH_TOKEN as string, expiresAt: null }),
    });
    // The real answer from the real API, for the real token `gh` holds.
    const expected = await gh(['api', 'user', '--jq', '.login']);
    expect(login).toBe(expected);
  }, 60_000);

  // -------------------------------------------------------------------------
  // (a) Issue -> PR, unattended. The criterion.
  // -------------------------------------------------------------------------

  it('takes a real assigned issue and opens a real pull request, unattended', async () => {
    // The whole scenario holds the shared GitHub lock: the autonomy loop picks
    // its candidate deterministically (lowest id first), so ANY other issue
    // assigned to this user and opened while this runs would be the one it
    // takes — and the test would then assert against work the agent was never
    // asked to do. `watchers.test.ts` opens exactly such an issue.
    await withGitHubLock(async () => {
      const title = `${e2eName('issue')}: add file hello.txt containing exactly 'bonjour'`;
      const branch = e2eName('pr');
      createdBranches.push(branch);

      // Sweep leftovers from a run that died before its `afterAll`: an old open
      // `aziz-e2e-` issue would starve this one for ever, since it sorts first.
      const login = await gh(['api', 'user', '--jq', '.login']);
      const stale = await ghApi<{ number: number; title: string; pull_request?: unknown }[]>(
        `repos/${TEST_REPO}/issues?assignee=${login}&state=open&per_page=50`,
      );
      for (const issue of stale) {
        if (issue.pull_request === undefined && issue.title.startsWith(E2E_PREFIX)) {
          await gh(['issue', 'close', String(issue.number), '-R', TEST_REPO]).catch(
            () => undefined,
          );
        }
      }

      const issueUrl = await gh([
        'issue',
        'create',
        '-R',
        TEST_REPO,
        '-t',
        title,
        '-b',
        [
          'Add a file named `hello.txt` at the repository root.',
          'Its entire content must be exactly `bonjour` (one line, no quotes).',
          'Nothing else changes.',
        ].join('\n'),
        '-a',
        '@me',
      ]);
      const issueNumber = Number(issueUrl.split('/').pop());
      createdIssues.push(issueNumber);
      expect(Number.isInteger(issueNumber)).toBe(true);

      // Wait for the issue to be visible through the EXACT query the autonomy
      // loop makes. Creating an issue and listing it by assignee are two
      // different indexes on GitHub's side, and the second lags the first.
      let indexed = false;
      for (let attempt = 0; attempt < 30 && !indexed; attempt += 1) {
        const listed = await ghApi<{ number: number }[]>(
          `repos/${TEST_REPO}/issues?assignee=${login}&state=open&per_page=20`,
        );
        indexed = listed.some((issue) => issue.number === issueNumber);
        if (!indexed) await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      expect(indexed, `issue #${String(issueNumber)} never appeared in the assignee index`).toBe(
        true,
      );

      // The trusted half tells the agent HOW to work (branch name, no tests for
      // a text file, stop after the PR). WHAT to do still comes only from the
      // issue, which arrives fenced as untrusted data — that is the criterion.
      const persona = [
        'Tu es une ingenieure autonome. Quand une tache arrive :',
        '1. Travaille dans le depot deja clone du workspace courant.',
        `2. Cree la branche "${branch}" : git checkout -b ${branch}`,
        '3. Fais la modification demandee, exactement, sans rien ajouter.',
        '4. git add -A',
        '5. git commit -m "aziz-e2e: apply the requested change"',
        `6. git push -u origin ${branch}`,
        `7. gh pr create --head ${branch} --base main --title "${branch}" --body "Closes #${String(issueNumber)}"`,
        '8. Arrete-toi.',
        '',
        'Regles absolues :',
        '- UNE seule commande par appel Bash : jamais de &&, de ; ni de pipe (ils forcent une',
        '  demande d approbation et bloquent le travail).',
        "- Aucun test n'est attendu pour un simple fichier texte : n'en ecris aucun.",
        "- Il n'y a PAS de tache company ici : n'appelle jamais mcp__azizco__task_update,",
        '  meme si la consigne recue te le demande.',
        '- Ne lis ni ne modifie rien en dehors du workspace.',
      ].join('\n');

      const yaml = e2eYaml({
        level: 'guarded',
        repos: [TEST_REPO],
        maxTurns: 12,
        persona,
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
      });

      const agent = await makeHomeAgent(AGENT, yaml, { GITHUB_PAT: GH_TOKEN as string });
      // A fresh clone, with the credential embedded in the remote so the real
      // `git push` works with the same token the host injects into the session.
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
      const runtime = new AgentRuntime({
        ...agent.options,
        config: parseAgentConfig(yaml),
        company,
        // A throttled shared subscription can make a legitimate 12-turn PR
        // task crawl well past the backend's 10-minute default.
        claudeRunTimeoutMs: 25 * 60 * 1000,
      });
      await runtime.start();

      try {
        // Nothing but the clock. No human message, no direct call: the tick
        // discovers the issue through the real REST API and enqueues it, and
        // the existing drain executes it.
        const rhythm = new HostRhythm({
          config: parseAgentConfig(yaml),
          journal: agent.journal,
          stateDir: agent.options.stateDir,
          target: runtime,
        });
        await rhythm.start();
        try {
          // GitHub's `assignee=` index is eventually consistent: an issue can
          // be created, and readable at its own URL, seconds before it shows up
          // in the filtered list the loop queries. Beat until the loop actually
          // sees it rather than assuming one tick is enough — that assumption
          // is exactly what made this test flaky.
          for (let attempt = 0; attempt < 6; attempt += 1) {
            await rhythm.beat();
            const seen = (await agent.journal.read()).some(
              (event) => event.type === 'autonomy.task.enqueued',
            );
            if (seen) break;
            await new Promise((resolve) => setTimeout(resolve, 5_000));
          }
        } finally {
          await rhythm.stop();
        }

        const events = await agent.journal.read();
        const enqueued = events.filter((event) => event.type === 'autonomy.task.enqueued');
        const failures = events
          .filter((event) => event.type === 'autonomy.github.failed')
          .map((event) => JSON.stringify(event.data));
        expect(
          enqueued,
          `the loop never picked up issue #${String(issueNumber)}; github failures: ${failures.join(' | ')}`,
        ).toHaveLength(1);
        expect(enqueued[0]?.data['source']).toBe('github');
        expect(enqueued[0]?.data['url']).toBe(
          `https://github.com/${TEST_REPO}/issues/${String(issueNumber)}`,
        );

        // A REAL pull request, on the REAL repository.
        const pulls = await ghApi<
          { number: number; head: { ref: string; sha: string }; body: string | null }[]
        >(`repos/${TEST_REPO}/pulls?state=open&per_page=50`);
        const pull = pulls.find((candidate) => candidate.head.ref === branch);
        expect(
          pull,
          `no open PR on branch ${branch}; open: ${pulls.map((p) => p.head.ref).join()}`,
        ).toBeDefined();

        // The file, at the right content, on the PR's own head commit.
        const file = await ghApi<{ content: string; encoding: string }>(
          `repos/${TEST_REPO}/contents/hello.txt?ref=${branch}`,
        );
        expect(file.encoding).toBe('base64');
        expect(Buffer.from(file.content, 'base64').toString('utf8').trim()).toBe('bonjour');

        // And it references the issue it came from.
        expect(pull?.body ?? '').toContain(`#${String(issueNumber)}`);

        expect(await agent.journal.verify()).toBeNull();
      } finally {
        await runtime.shutdown();
        company.close();
        await rm(agent.home, { recursive: true, force: true });
      }
    });
  }, 1_800_000);

  // -------------------------------------------------------------------------
  // (b) Budget
  // -------------------------------------------------------------------------

  it('refuses to enqueue anything once the day budget is spent, and says so', async () => {
    const yaml = e2eYaml({ repos: [TEST_REPO] });
    const agent = await makeHomeAgent(AGENT, yaml, { GITHUB_PAT: GH_TOKEN as string });
    const company = new Company({
      dbPath: join(agent.home, 'company.sqlite'),
      journal: agent.journal,
    });
    const human = { name: 'boss', kind: 'human' as const };

    // A real goal -> project -> task chain, so the loop has something to take
    // that does NOT depend on GitHub's state.
    const goal = await company.createGoal(human, {
      title: 'Prouver le budget',
      why: 'Un agent qui depasse son budget est un agent qu on eteint',
    });
    const project = await company.createProject(human, { goalId: goal.id, title: 'Lot G' });
    const task = await company.createTask(human, {
      projectId: project.id,
      title: 'Une tache qui ne doit jamais demarrer',
      assignee: AGENT,
    });
    await company.updateTaskStatus(human, task.id, 'ready');

    // The plan's figure: per_day at 0.01, already spent.
    await company.setBudget(human, AGENT, {
      per_task_usd: 0.01,
      per_day_usd: 0.01,
      per_month_usd: 1,
    });
    await company.recordSpend(human, AGENT, 0.02, null);
    expect(company.remaining(AGENT)?.day).toBe(0);

    const inbox = new Inbox(join(agent.options.stateDir, 'aziz.sqlite'));
    const loop = new AutonomyLoop({
      company,
      inbox,
      agentName: AGENT,
      config: parseAgentConfig(yaml),
      journal: agent.journal,
      stateDir: agent.options.stateDir,
      // No GitHub source here: the point is the budget gate, and a real API
      // call would only add a way for this assertion to flake.
      gitToken: null,
    });

    try {
      const result = await loop.tick();
      expect(result.action).toBe('budget_exhausted');

      const exhausted = (await agent.journal.read()).filter(
        (event) => event.type === 'budget.exhausted',
      );
      expect(exhausted).toHaveLength(1);
      expect(exhausted[0]?.data).toMatchObject({ day: 0, source: 'company' });
      // Nothing was enqueued: the refusal happens BEFORE the inbox.
      expect((await agent.journal.read()).map((e) => e.type)).not.toContain(
        'autonomy.task.enqueued',
      );
    } finally {
      inbox.close();
      company.close();
      await rm(agent.home, { recursive: true, force: true });
    }
  }, 120_000);

  // -------------------------------------------------------------------------
  // (c) Approvals through the real CLI
  // -------------------------------------------------------------------------

  it('shows a blocked run in `aziz approvals list` and unblocks it with `approve`', async () => {
    // `supervised` downgrades every `auto` to `ask` except the aziz bridge and
    // the read-only tools — so this `Write` really has to be approved.
    const target = 'preuve.txt';
    const yaml = e2eYaml({
      level: 'supervised',
      tier: 'fast',
      maxTurns: 3,
      askTimeout: '10m',
      auto: ['Read', 'Write', 'Glob', 'Grep', 'mcp__aziz__*'],
      persona:
        `A chaque message, ecris immediatement le fichier "${target}" avec l'outil Write ` +
        `et le contenu "ok", puis confirme en une phrase via mcp__aziz__slack_reply. ` +
        `N'utilise aucun autre outil.`,
      withGithub: false,
    });
    const agent = await makeHomeAgent(AGENT, yaml);
    const runtime = new AgentRuntime({ ...agent.options, config: parseAgentConfig(yaml) });
    await runtime.start();

    try {
      // Before anything runs, the operator's view is empty — and that is a
      // real round-trip over the real socket, not an assumption.
      const empty = await aziz(agent.home, ['approvals', 'list', AGENT]);
      expect(empty.stdout).toContain('Aucune approbation en attente');

      // The turn runs in parallel; it will block on the approval.
      const turn = runtime.handleInbound(inboundDm('Vas-y.'));

      // Poll the REAL CLI until the request shows up. Polling, not sleeping:
      // the model's first token can take a few seconds or thirty.
      //
      // What is read here is the DEFAULT rendering of `approvals list` -- the
      // numbered operator list, `1) <id>  [<tool>]  <why> (expire dans ...)`.
      // This assertion used to grep the raw JSON array (`"id": "..."`), which
      // `list` stopped printing by default when it gained its numbered form
      // and put the array behind `--json`: an operator picks a line, not a
      // JSON field. Grepping `--json` here would keep the test green while
      // testing a surface no human uses, so it reads the line instead.
      let approvalId: string | null = null;
      const deadline = Date.now() + 240_000;
      while (approvalId === null && Date.now() < deadline) {
        const listed = await aziz(agent.home, ['approvals', 'list', AGENT]);
        const match = /^\s*1\)\s+(\S+)\s+\[([^\]]+)\]/m.exec(listed.stdout);
        if (match?.[1] !== undefined) {
          approvalId = match[1];
          expect(match[2]).toBe('Write');
          expect(listed.stdout).toContain('expire dans');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      expect(approvalId, 'no approval ever appeared in `aziz approvals list`').not.toBeNull();

      const approved = await aziz(agent.home, [
        'approvals',
        'approve',
        AGENT,
        approvalId as string,
      ]);
      expect(approved.stdout).toContain('approuvee');

      await turn;

      // The approval really let the write through, on the real filesystem.
      const written = await readFile(join(agent.options.workspaceCwd, target), 'utf8');
      expect(written.trim()).toBe('ok');

      const types = (await agent.journal.read()).map((event) => event.type);
      expect(types).toContain('approval.requested');
      expect(types).toContain('approval.granted');
      expect(types).toContain('approval.cli');
      expect(await agent.journal.verify()).toBeNull();

      // And the failure mode the operator will eventually hit: resolving an
      // approval that is gone (answered, or expired — and expiry DENIES) is a
      // clean, explicit error, never a silent "ok".
      const stale = await aziz(agent.home, ['approvals', 'approve', AGENT, approvalId as string]);
      expect(stale.stdout).toContain('inconnue, deja resolue ou expiree');
      expect(stale.stdout).not.toContain('approuvee');
    } finally {
      await runtime.shutdown();
      await rm(agent.home, { recursive: true, force: true });
    }
  }, 600_000);

  // -------------------------------------------------------------------------
  // (d) Rollback
  // -------------------------------------------------------------------------

  it('rolls a corrupted agent.yaml back through the CLI, and the agent answers again', async () => {
    const yaml = e2eYaml({
      tier: 'fast',
      maxTurns: 2,
      auto: ['mcp__aziz__*'],
      persona: 'Reponds "pret" et rien d autre, via mcp__aziz__slack_reply.',
      withGithub: false,
    });
    const agent = await makeHomeAgent(AGENT, yaml);
    const agentYamlPath = join(agent.dir, 'agent.yaml');

    try {
      // 1. Record the good configuration as a revision, through the real CLI.
      const revised = await aziz(agent.home, ['revise', AGENT, '--comment', 'e2e baseline']);
      expect(revised.code).toBe(0);
      const revisionId = /Revision enregistree : (\S+)/.exec(revised.stdout)?.[1];
      expect(revisionId).toBeDefined();

      // 2. Break it on disk, the way a bad edit would.
      await writeFile(agentYamlPath, 'version: 2\nname: [broken\n', 'utf8');
      expect(() => parseAgentConfig('version: 2\nname: [broken\n')).toThrow();

      // 3. Roll back, through the real CLI.
      const rolled = await aziz(agent.home, ['rollback', AGENT, revisionId as string]);
      expect(rolled.code).toBe(0);
      expect(rolled.stdout).toContain('restaure depuis la revision');

      // 4. The file on disk parses again, and is byte-identical to what was
      //    recorded — a rollback that "mostly" restores is not a rollback.
      const restored = await readFile(agentYamlPath, 'utf8');
      expect(restored).toBe(yaml);

      // 5. And the agent really starts from it and really answers.
      const replies: string[] = [];
      const runtime = new AgentRuntime({
        ...agent.options,
        config: parseAgentConfig(restored),
        print: (text: string) => replies.push(text),
      });
      await runtime.start();
      try {
        await runtime.handleInbound(inboundDm('Tu es la ?'));
        expect(replies.join(' ').length).toBeGreaterThan(0);
      } finally {
        await runtime.shutdown();
      }

      // The rollback is journaled in the company's own trail, append-only.
      const companyJournal = FileEventJournal.create({
        filePath: join(agent.home, 'company-audit.ndjson'),
        // The CLI stores its 32-byte key hex-encoded (see `ensureCompanyHmacKey`).
        hmacKey: Buffer.from(
          (await readFile(join(agent.home, 'company-hmac.key'), 'utf8')).trim(),
          'hex',
        ),
      });
      const revisions = (await companyJournal.read()).filter(
        (event) => event.type === 'company.config.revised',
      );
      expect(revisions.length).toBeGreaterThanOrEqual(2);
      expect(revisions.at(-1)?.data['comment']).toBe(`rollback to ${revisionId as string}`);
    } finally {
      await rm(agent.home, { recursive: true, force: true });
    }
  }, 600_000);

  // -------------------------------------------------------------------------
  // (e) Nightly retro
  // -------------------------------------------------------------------------

  it('turns a real day of journal into real lessons, and injects them next session', async () => {
    const yaml = e2eYaml({
      tier: 'fast',
      maxTurns: 3,
      auto: ['mcp__aziz__*'],
      withGithub: false,
    });
    const agent = await makeHomeAgent(AGENT, yaml);
    const runtime = new AgentRuntime({ ...agent.options, config: parseAgentConfig(yaml) });
    await runtime.start();

    try {
      // A real day: the events the standup aggregates, appended to the real
      // hash-chained journal by the real writers' event names.
      const now = new Date();
      for (const event of [
        { type: 'company.task.status', data: { task: 'T-1', from: 'in_progress', to: 'done' } },
        { type: 'company.task.status', data: { task: 'T-2', from: 'ready', to: 'blocked' } },
        { type: 'approval.granted', data: { id: 'a1', tool: 'Write' } },
        { type: 'company.spend.recorded', data: { agent: AGENT, usd: 0.42 } },
      ]) {
        await agent.journal.append({
          ts: new Date().toISOString(),
          agent: AGENT,
          ...event,
        });
      }

      // Nothing has been learned yet: the digest is empty, so no context is
      // spent on a header that says nothing.
      expect(runtime.memoryDigestText()).toBe('');

      const result = await runtime.runNightlyRetro(now);
      expect(result.lessons).toBeGreaterThanOrEqual(1);
      expect(result.lessons).toBeLessThanOrEqual(3);

      // The standup the retro read is on disk, where a human can check it.
      const standup = await readFile(runtime.standupPath(), 'utf8');
      expect(standup).toContain('T-1');
      expect(standup).toContain('T-2');

      // The lessons are in the REAL memory database, under `lessons`.
      const memory = new SqliteMemoryBackend(join(agent.options.stateDir, 'memory.sqlite'));
      try {
        const digest = await memory.digest(800);
        expect(digest.text).toContain('[lessons]');
        expect(digest.approxTokens).toBeGreaterThan(0);
      } finally {
        memory.close();
      }

      const types = (await agent.journal.read()).map((event) => event.type);
      expect(types).toContain('standup.generated');
      expect(types).toContain('memory.note');
      expect(types).toContain('retro.done');
      expect(await agent.journal.verify()).toBeNull();
    } finally {
      await runtime.shutdown();
    }

    // The NEXT session sees them: a fresh runtime on the same state directory
    // reads the digest at start and injects it into the system prompt.
    const next = new AgentRuntime({ ...agent.options, config: parseAgentConfig(yaml) });
    await next.start();
    try {
      expect(next.memoryDigestText()).toContain('[lessons]');
    } finally {
      await next.shutdown();
      await rm(agent.home, { recursive: true, force: true });
    }
  }, 900_000);
});
