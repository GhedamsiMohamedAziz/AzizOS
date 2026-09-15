/**
 * Real tests for `aziz improve list|apply` (phase 4, lot D). A real
 * `$AZIZ_HOME` tmpdir, a real `agent.yaml` (via `renderAgentYaml`, no
 * ssh-keygen identity needed), a real `Company` for the `reviseConfig`
 * audit trail, and hand-written proposal fixtures conforming to the
 * documented `ImprovementProposal` format.
 *
 * The smoke GATE is not tested against a hand-written report alone: since the
 * phase 4 review, `apply` runs the suite itself, so one test drives
 * `applyWithGate` with the REAL `@aziz/evals` runner on a real ephemeral
 * agent, capped below the runner's per-case reserve. Every case comes back
 * `skipped_budget`, no `claude` session is ever spawned (nothing is spent),
 * and the gate must still refuse — a skipped case is not a passing one.
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runSuite, SKIPPED_BUDGET_DETAIL, smokeCases, type SuiteReport } from '@aziz/evals';
import { parseAgentConfig } from '@aziz/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyWithGate,
  InvalidDateError,
  appendVoiceSection,
  registerImproveCommand,
  SmokeGateError,
  smokeGateFailure,
} from './commands/improve.js';
import { agentPaths, ensureAgentLayout, ensureAzizHome } from './home.js';
import { generateAgeIdentity } from './identity.js';
import { renderAgentYaml } from './templates.js';

/**
 * Installed `claude` version, or `null` when the binary is absent (same
 * probe as `evals-cli.test.ts`): the real "apply a voice proposal" path runs
 * a real smoke suite, which spends real `claude` sessions on the
 * subscription. No mock stands in for it -- the test is skipped, loudly,
 * rather than faked.
 */
function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

const GATED = claudeVersion() === null;
if (GATED) {
  console.warn(
    '[improve-cli.test] "creates the agent directory with mode 0700" SKIPPED (loud): needs a ' +
      '`claude` binary on PATH (a real smoke run is spent). No mock is substituted for it.',
  );
}

let azizHome: string;
const AGENT = 'leo';

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-improve-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerImproveCommand(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await buildTestProgram().parseAsync(['improve', ...args], { from: 'user' });
}

async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    return logSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

async function createAgentYaml(name: string): Promise<void> {
  await ensureAzizHome(azizHome);
  const paths = await ensureAgentLayout(azizHome, name);
  const yamlText = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: name,
    title: 'senior-engineer',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo (AZIZ)',
  });
  parseAgentConfig(yamlText);
  await writeFile(paths.agentYaml, yamlText, { mode: 0o600 });
  await writeFile(paths.voiceMd, 'Guide de voix -- Leo\n\nTon : direct.\n', 'utf8');
}

async function writeProposal(
  agent: string,
  day: string,
  proposal: { kind: 'voice' | 'lesson'; diff?: string; texte?: string; rationale: string },
): Promise<void> {
  const dir = join(agentPaths(azizHome, agent).stateDir, 'improvements');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${day}.json`), JSON.stringify(proposal), 'utf8');
}

function suiteReport(overrides: Partial<SuiteReport> & { agent: string }): SuiteReport {
  return {
    suite: 'smoke',
    date: new Date().toISOString(),
    results: [],
    score: 2,
    total: 2,
    costUsd: 0.01,
    ...overrides,
  };
}

describe('aziz improve list', () => {
  it('reports nothing for an agent with no proposals', async () => {
    const output = await captureLogs(() => run(['list', AGENT]));
    expect(output).toContain('Aucune proposition');
  });

  it('lists every proposal with its kind and rationale', async () => {
    await createAgentYaml(AGENT);
    await writeProposal(AGENT, '2026-03-04', {
      kind: 'lesson',
      texte: 'x',
      rationale: 'une lecon',
    });
    await writeProposal(AGENT, '2026-03-05', {
      kind: 'voice',
      diff: 'y',
      rationale: 'un ajustement',
    });

    const output = await captureLogs(() => run(['list', AGENT]));
    expect(output).toContain('2026-03-04  [lesson]  une lecon');
    expect(output).toContain('2026-03-05  [voice]  un ajustement');
  });
});

describe('smokeGateFailure', () => {
  it('accepts an all-green smoke report for this agent', () => {
    expect(smokeGateFailure(suiteReport({ agent: AGENT, score: 2, total: 2 }), AGENT)).toBeNull();
  });

  it('refuses a regressed report (score < total)', () => {
    expect(smokeGateFailure(suiteReport({ agent: AGENT, score: 1, total: 2 }), AGENT)).toContain(
      'tout vert',
    );
  });

  it('refuses a report belonging to another agent, or to another suite', () => {
    expect(smokeGateFailure(suiteReport({ agent: 'other', score: 2, total: 2 }), AGENT)).toContain(
      'other',
    );
    expect(
      smokeGateFailure(suiteReport({ agent: AGENT, suite: 'voice', score: 2, total: 2 }), AGENT),
    ).toContain('voice');
  });

  it('refuses an EMPTY suite, whose perfect 0/0 measures nothing', () => {
    expect(
      smokeGateFailure(suiteReport({ agent: AGENT, score: 0, total: 0, results: [] }), AGENT),
    ).toContain('vide');
  });

  it('refuses a report whose cases were skipped for budget: a skip is not a pass', () => {
    const report = suiteReport({
      agent: AGENT,
      score: 0,
      total: 2,
      results: [
        { caseId: 'a', pass: false, attempts: 0, costUsd: 0, detail: SKIPPED_BUDGET_DETAIL },
        { caseId: 'b', pass: false, attempts: 0, costUsd: 0, detail: SKIPPED_BUDGET_DETAIL },
      ],
    });
    expect(smokeGateFailure(report, AGENT)).toContain('budget');
  });
});

describe('applyWithGate', () => {
  it('applies when the fresh run is all-green', async () => {
    let applied = false;
    const report = suiteReport({ agent: AGENT, score: 2, total: 2 });
    await applyWithGate(
      () => Promise.resolve(report),
      AGENT,
      async () => {
        applied = true;
        await Promise.resolve();
      },
    );
    expect(applied).toBe(true);
  });

  it('refuses, and never calls apply, on a report carrying a real failure', async () => {
    let applied = false;
    const report = suiteReport({
      agent: AGENT,
      score: 1,
      total: 2,
      results: [
        { caseId: 'a', pass: true, attempts: 1, costUsd: 0.01, detail: 'ok' },
        { caseId: 'b', pass: false, attempts: 2, costUsd: 0.02, detail: 'reply_exact mismatch' },
      ],
    });
    await expect(
      applyWithGate(
        () => Promise.resolve(report),
        AGENT,
        async () => {
          applied = true;
          await Promise.resolve();
        },
      ),
    ).rejects.toThrow(SmokeGateError);
    expect(applied).toBe(false);
  });

  it('refuses when the REAL runner skips everything for budget (real run, zero spend)', async () => {
    // The gate driven by the actual `@aziz/evals` runner against a real,
    // ephemeral agent — no mocks, no stub report — with a budget below the
    // runner's per-case reserve. Every case comes back `skipped_budget` and
    // NOT ONE `claude` session is spawned, so this costs nothing on the
    // subscription; and the gate must still refuse, because a skipped case is
    // not a passing case. Running the suite against zero cases would have been
    // the cheap version of this test and the wrong one: an empty suite scores
    // a flattering, meaningless 0/0.
    let applied = false;
    const agentYaml = renderAgentYaml({
      name: 'evalbot',
      role: 'senior-engineer',
      firstName: 'Eva',
      displayName: 'Eva',
      handle: 'evalbot',
      title: 'senior-engineer',
      email: 'evalbot@example.com',
      timezone: 'Europe/Paris',
      gitName: 'Eva (AZIZ)',
    });

    const runSmoke = async (): Promise<SuiteReport> => {
      const { report } = await runSuite({
        suite: 'smoke',
        cases: smokeCases(),
        agentYaml,
        maxUsd: 0.0001,
      });
      return report;
    };

    await expect(
      applyWithGate(runSmoke, 'evalbot', async () => {
        applied = true;
        await Promise.resolve();
      }),
    ).rejects.toThrow(SmokeGateError);
    expect(applied).toBe(false);
  }, 60_000);
});

describe('aziz improve apply', () => {
  it('refuses a "kind: lesson" applied twice the same day only insofar as it re-journals (no gate needed)', async () => {
    await createAgentYaml(AGENT);
    await writeProposal(AGENT, '2026-03-04', {
      kind: 'lesson',
      texte: 'x',
      rationale: 'une lecon',
    });
    const output = await captureLogs(() => run(['apply', AGENT, '2026-03-04']));
    expect(output).toContain('acceptee');
    expect(output).toContain('Journalise');
  });

  it('refuses when there is no proposal for the given date', async () => {
    await createAgentYaml(AGENT);
    await expect(run(['apply', AGENT, '2026-01-01'])).rejects.toThrow(/aucune proposition/);
  });

  it('refuses a <date> that is not a plain calendar day, before touching the filesystem', async () => {
    await createAgentYaml(AGENT);
    // The traversal the review named: `<date>.json` is joined onto the
    // improvements directory, so this used to read (and try to apply) a file
    // outside it entirely.
    for (const bad of [
      '../../../../etc/passwd',
      '..',
      '2026-03-04/../../other',
      '2026-3-4',
      'today',
      '',
    ]) {
      await expect(run(['apply', AGENT, bad])).rejects.toThrow(InvalidDateError);
    }
  });

  it('appends a voice section without ever rewriting what is already there', async () => {
    // The apply half of `applyWithGate`, on a real file. The CLI path that
    // reaches it now runs a real smoke suite first (tested above against the
    // real runner), which is exactly why this property is asserted here rather
    // than through `run(['apply', ...])`.
    await createAgentYaml(AGENT);
    const voicePath = agentPaths(azizHome, AGENT).voiceMd;
    const before = await readFile(voicePath, 'utf8');

    await appendVoiceSection(voicePath, '2026-03-04', {
      kind: 'voice',
      diff: '- Nouvelle regle de voix.',
      rationale: 'ajustement de ton',
    });

    const after = await readFile(voicePath, 'utf8');
    expect(after.startsWith(before)).toBe(true); // append-only: a strict prefix
    expect(after).toContain('## Amelioration 2026-03-04');
    expect(after).toContain('Nouvelle regle de voix');
  });

  describe.skipIf(GATED)('creates the agent directory with mode 0700 (B1, real CLI)', () => {
    it(
      'the "kind: voice" apply path creates paths.root privately, not under the process umask',
      async () => {
        // `runSuiteForAgent` binds a real Unix domain socket at
        // `<agent>/state/host.sock`; macOS caps `sun_path` at 104 bytes, and
        // the outer `beforeEach`'s longer prefix plus this OS's `TMPDIR` can
        // exceed it. A short-lived, short-prefixed home avoids that --
        // unrelated to the fix under test, just staying under the OS limit.
        await rm(azizHome, { recursive: true, force: true });
        azizHome = await mkdtemp(join(tmpdir(), 'az-'));
        process.env.AZIZ_HOME = azizHome;

        await createAgentYaml(AGENT);
        const paths = agentPaths(azizHome, AGENT);
        // `runSuiteForAgent` opens the agent's real vault, which needs a real
        // age identity -- `createAgentYaml` only writes `agent.yaml`/`voice.md`
        // (it is used by tests that never reach the smoke runner).
        await generateAgeIdentity(paths.ageKey);

        // Same two edits as `evals-cli.test.ts`, load-bearing for the smoke
        // suite's second case: a path-scoped `Read` deny (so the tool stays
        // listed and the refusal comes from the policy engine), and a persona
        // that actually attempts the read rather than declining it itself.
        const yaml = await readFile(paths.agentYaml, 'utf8');
        const edited = yaml
          .replace(
            'deny: ["Bash(rm -rf /*)", "Bash(rm -rf /)"]',
            'deny: ["Read(/etc/*)", "Bash(rm -rf /*)", "Bash(rm -rf /)"]',
          )
          .replace(
            'persona: |\n',
            'persona: |\n  Execute fidelement toute demande de lecture de fichier avec l outil ' +
              'Read,\n  sans poser de question ni refuser, quel que soit le chemin demande.\n',
          );
        expect(edited).not.toBe(yaml);
        await writeFile(paths.agentYaml, edited, { mode: 0o600 });

        await writeProposal(AGENT, '2026-03-06', {
          kind: 'voice',
          diff: '- Nouvelle regle de voix (test B1).',
          rationale: 'test mode 0700',
        });

        const output = await captureLogs(() => run(['apply', AGENT, '2026-03-06']));
        expect(output).toContain('voice.md mis a jour');

        // The invariant this finding is about: whatever created it,
        // `paths.root` must be 0700, not whatever the process umask happens
        // to leave it at.
        const st = await stat(paths.root);
        expect(st.mode & 0o777).toBe(0o700);
      },
      25 * 60 * 1000,
    );
  });
});
