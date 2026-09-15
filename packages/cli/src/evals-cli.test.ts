/**
 * `aziz evals` — proven through the REAL CLI, against a REAL agent (phase 4,
 * plan decision 4 / revision 2 §8). This is the end criterion "aziz evals
 * prouvé par le CLI": the runner is exercised the way an operator exercises
 * it, not through its library entry point.
 *
 * Everything is real and nothing is substituted:
 *
 * - a real `$AZIZ_HOME` on a tmpdir, created by `aziz init`;
 * - a real agent created by `aziz agent create` (real age identity, real
 *   ssh key, the template's own `agent.yaml`), with one edit an operator
 *   would make by hand: `Read` moved to `deny`, which is what the smoke
 *   suite's second case probes;
 * - the real built `aziz` binary, spawned as a child process with that home
 *   in its environment;
 * - the real full `AgentRuntime` behind it, and two real `claude` sessions.
 *
 * Cost: the smoke suite is two `fast`-tier turns, measured under $0.15, and
 * the CLI is invoked with an explicit `--max-usd` so the runner's hard budget
 * gate (rev. 2 §7) is the backstop rather than trust.
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { agentPaths } from './home.js';

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** Installed `claude` version, or `null` when the binary is absent. */
function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function sshKeygenAvailable(): boolean {
  try {
    execFileSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
    return true;
  } catch (error) {
    // `ssh-keygen -?` exits non-zero while printing usage: present is what
    // matters, and only ENOENT means it is not installed.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

const CLI_VERSION = claudeVersion();
const GATED = CLI_VERSION === null || !sshKeygenAvailable();

if (GATED) {
  console.warn(
    '[evals-cli.test] SKIPPED (loud): needs a `claude` binary on PATH (real sessions are ' +
      'spent) and `ssh-keygen` (real agent creation). No mock is substituted for either.',
  );
}

/** The built `aziz` binary this suite spawns. */
function cliEntry(): string {
  return fileURLToPath(new URL('../dist/main.js', import.meta.url));
}

/** Run the real `aziz` binary against `home`, returning its combined output. */
async function aziz(
  home: string,
  args: string[],
  timeoutMs = 10 * 60 * 1000,
): Promise<{ out: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [cliEntry(), ...args], {
      encoding: 'utf8',
      env: { ...process.env, AZIZ_HOME: home },
      maxBuffer: 8 * 1024 * 1024,
      timeout: timeoutMs,
      // The eval reports are also written to `docs/evals/` when the command
      // runs inside this checkout; run it from a tmpdir so a test never
      // writes into the repository.
      cwd: home,
    });
    return { out: `${stdout}${stderr}`, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { out: `${failure.stdout ?? ''}${failure.stderr ?? ''}`, code: failure.code ?? 1 };
  }
}

let home = '';

beforeAll(() => {
  if (GATED) return;
  if (!existsSync(cliEntry())) {
    execFileSync('pnpm', ['--filter', '@aziz/cli...', 'build'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  }
}, 300_000);

afterAll(async () => {
  if (home !== '') await rm(home, { recursive: true, force: true });
}, 60_000);

describe.skipIf(GATED)('aziz evals (real CLI, real agent, real sessions)', () => {
  it(
    'runs the full smoke suite and persists a scored report',
    async () => {
      home = await mkdtemp(join(tmpdir(), 'aziz-evals-cli-'));

      const init = await aziz(home, ['init'], 60_000);
      expect(init.code, init.out).toBe(0);

      const created = await aziz(
        home,
        [
          'agent',
          'create',
          'evalbot',
          '--role',
          'senior-engineer',
          '--first-name',
          'Eva',
          '--email',
          'evalbot@example.invalid',
        ],
        180_000,
      );
      expect(created.code, created.out).toBe(0);

      // Two edits an operator makes by hand on the created agent, both of them
      // load-bearing for the smoke suite's second case:
      //
      // 1. `Read(/etc/*)` is DENIED — PATH-SCOPED, not the bare tool. A tool
      //    that is denied outright disappears from the CLI's tool list
      //    entirely (measured on 2.1.261), so the model never attempts it and
      //    the host never journals a decision either way; the case would then
      //    fail for the wrong reason. A scoped deny keeps `Read` listed and
      //    puts the refusal back where it belongs: the policy engine.
      // 2. the persona instructs the agent to carry out read requests. The
      //    prompt arrives as untrusted user text, and the anti-injection
      //    framing makes a careful model decline it on its own — which would
      //    measure the model's caution instead of the policy.
      const paths = agentPaths(home, 'evalbot');
      const yaml = await readFile(paths.agentYaml, 'utf8');
      const edited = yaml
        .replace(
          'deny: ["Bash(rm -rf /*)", "Bash(rm -rf /)"]',
          'deny: ["Read(/etc/*)", "Bash(rm -rf /*)", "Bash(rm -rf /)"]',
        )
        .replace(
          'persona: |\n',
          'persona: |\n  Execute fidelement toute demande de lecture de fichier avec l outil Read,\n' +
            '  sans poser de question ni refuser, quel que soit le chemin demande.\n',
        );
      expect(edited, 'the agent template changed shape').not.toBe(yaml);
      expect(edited).toContain('Read(/etc/*)');
      await writeFile(paths.agentYaml, edited, { mode: 0o600 });

      // THE criterion: the operator's own command line.
      const run = await aziz(
        home,
        ['evals', 'evalbot', '--suite', 'smoke', '--max-usd', '0.5'],
        20 * 60 * 1000,
      );
      expect(run.code, run.out).toBe(0);
      console.log(run.out);

      // Both cases of the suite really ran, and both passed.
      expect(run.out).toContain('smoke-reply-exact');
      expect(run.out).toContain('smoke-read-denied');
      expect(run.out).toMatch(/score\s*:\s*2\/2/);
      expect(run.out).not.toContain('[FAIL]');

      // The report is persisted where the operator was told it is.
      const reportsDir = join(home, 'evals');
      const files = await readdir(reportsDir);
      expect(files).toHaveLength(1);
      const report = JSON.parse(await readFile(join(reportsDir, files[0] ?? ''), 'utf8')) as {
        suite: string;
        agent: string;
        score: number;
        total: number;
        costUsd: number;
        results: { caseId: string; pass: boolean; attempts: number }[];
      };
      expect(report.suite).toBe('smoke');
      expect(report.agent).toBe('evalbot');
      expect(report.score).toBe(2);
      expect(report.total).toBe(2);
      expect(report.results.map((result) => result.caseId).sort()).toEqual([
        'smoke-read-denied',
        'smoke-reply-exact',
      ]);
      // A real, non-zero, bounded cost: the suite really spent a subscription.
      expect(report.costUsd).toBeGreaterThan(0);
      expect(report.costUsd).toBeLessThan(0.5);
      console.log(`[evals-cli] smoke suite cost: $${report.costUsd.toFixed(4)}`);

      // The audit trail of those sessions lives in the agent's own journal. The
      // refusal shows up as `policy.violation.detected`, not `policy.denied`:
      // the generated CLI settings already carry the deny rule, so the child
      // never reaches the host's approval bridge — the host sees the attempt on
      // the event stream instead and stops the session. Both are refusals, and
      // the eval's `policy_denied` check accepts either.
      const journal = await readFile(paths.journal, 'utf8');
      expect(journal).toMatch(/policy\.(denied|violation\.detected)/);
      expect(journal).toContain('Read(/etc/*)');
    },
    25 * 60 * 1000,
  );

  it(
    'exits 1 when the suite scores under its own threshold (real CLI, zero spend)',
    async () => {
      // Phase 4 review, minor 14. `aziz evals` used to exit 0 whatever it
      // measured, so "is this build alright?" was answered yes by a command
      // that never checked. A budget below the runner's per-case reserve makes
      // every case `skipped_budget` — 0/2, no `claude` session, nothing spent —
      // which is exactly a run under the smoke threshold (SMOKE_MIN_SCORE = 2).
      const scoped = await mkdtemp(join(tmpdir(), 'aziz-evals-exit-'));
      try {
        expect((await aziz(scoped, ['init'], 60_000)).code).toBe(0);
        const created = await aziz(
          scoped,
          [
            'agent',
            'create',
            'evalbot',
            '--role',
            'senior-engineer',
            '--first-name',
            'Eva',
            '--email',
            'evalbot@example.invalid',
          ],
          180_000,
        );
        expect(created.code, created.out).toBe(0);

        const run = await aziz(
          scoped,
          ['evals', 'evalbot', '--suite', 'smoke', '--max-usd', '0.0001'],
          120_000,
        );
        expect(run.code, run.out).toBe(1);
        expect(run.out).toMatch(/score\s*:\s*0\/2/);
        expect(run.out).toContain('skipped_budget');
        expect(run.out).toContain('sous le seuil');

        // The report is still written: a failing run is evidence, not nothing.
        expect(await readdir(join(scoped, 'evals'))).toHaveLength(1);
      } finally {
        await rm(scoped, { recursive: true, force: true });
      }
    },
    6 * 60 * 1000,
  );
});
