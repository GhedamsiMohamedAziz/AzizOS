/**
 * Real tests for {@link patchAgentPolicy} / {@link testAgentPolicy} (feature
 * blitz, iteration 4): a real `agent.yaml` on a real temp `$AZIZ_HOME`, the
 * real `@aziz/core` engine, no mocks. Fixtures are written directly with
 * `renderAgentYaml` (the exact template `aziz agent create` uses) rather than
 * through the full CLI, so these tests don't need `ssh-keygen` on PATH.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { renderAgentYaml } from '../templates.js';
import { buildProgram } from '../main.js';
import { nonNegotiableDenyRules, patchAgentPolicy, testAgentPolicy } from './policy.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-policy-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Write a real, valid `agent.yaml` for `name` directly to disk (no ssh-keygen needed). */
async function writeAgent(name: string): Promise<void> {
  const paths = agentPaths(azizHome, name);
  await mkdir(paths.root, { recursive: true });
  const yaml = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: 'leo',
    title: 'Ingenieur',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo Bot',
  });
  await writeFile(paths.agentYaml, yaml, 'utf8');
}

/** Fake `writeConfig`, exactly `admin-actions.ts`'s `writeAgentConfig` minus the .bak/atomic ceremony. */
function fakeWriteConfig(azizHomeArg: string) {
  return async (agent: string, yaml: string): Promise<{ ok: boolean; error?: string }> => {
    const paths = agentPaths(azizHomeArg, agent);
    await writeFile(paths.agentYaml, yaml, 'utf8');
    return { ok: true };
  };
}

describe('patchAgentPolicy: add/remove roundtrip', () => {
  it('adds and removes rules, re-reading the written agent.yaml to verify', async () => {
    await writeAgent('leo');
    const before = await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8');
    expect(before).toContain('auto: ["Read", "Grep", "Glob", "Task", "mcp__azizco__task_update"]');

    const result = await patchAgentPolicy(
      azizHome,
      'leo',
      { addAuto: ['Bash(npm test:*)'], removeAsk: ['Write'], addDeny: ['Bash(curl *)'] },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(true);
    expect(result.added).toEqual(
      expect.arrayContaining(['auto:Bash(npm test:*)', 'deny:Bash(curl *)']),
    );
    expect(result.removed).toEqual(expect.arrayContaining(['ask:Write']));

    const after = await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8');
    expect(after).not.toBe(before);
    const { parseAgentConfig } = await import('@aziz/core');
    const config = parseAgentConfig(after);
    expect(config.policy.auto).toContain('Bash(npm test:*)');
    expect(config.policy.ask).not.toContain('Write');
    expect(config.policy.deny).toContain('Bash(curl *)');
    // Untouched tiers survive verbatim.
    expect(config.policy.ask).toContain('Bash(*)');
  });

  it('replaces ask_timeout and ask_timeouts wholesale', async () => {
    await writeAgent('leo');
    const result = await patchAgentPolicy(
      azizHome,
      'leo',
      {
        setAskTimeout: '45m',
        setAskTimeouts: [{ match: 'Bash(*)', timeout: '10m' }],
      },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(true);
    const { parseAgentConfig } = await import('@aziz/core');
    const config = parseAgentConfig(await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8'));
    expect(config.policy.ask_timeout).toBe('45m');
    expect(config.policy.ask_timeouts).toEqual([{ match: 'Bash(*)', timeout: '10m' }]);
  });
});

describe('patchAgentPolicy: lint refuses a malformed rule without writing', () => {
  it('returns the exact PolicyRuleError message and leaves the file untouched', async () => {
    await writeAgent('leo');
    const before = await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8');

    const result = await patchAgentPolicy(
      azizHome,
      'leo',
      { addAuto: ['Bash(rm -rf /'] },
      fakeWriteConfig(azizHome),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('malformed policy rule');
    expect(result.error).toContain('unbalanced "("');

    const after = await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8');
    expect(after).toBe(before);
  });
});

describe('patchAgentPolicy: refuses to remove a non-negotiable deny rule', () => {
  it("returns { ok: false, error: 'règle protégée' } and leaves the file untouched", async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const protectedRule = nonNegotiableDenyRules(paths.root)[0]!;
    const before = await readFile(paths.agentYaml, 'utf8');

    const result = await patchAgentPolicy(
      azizHome,
      'leo',
      { removeDeny: [protectedRule] },
      fakeWriteConfig(azizHome),
    );
    expect(result).toEqual({ ok: false, error: 'règle protégée', added: [], removed: [] });
    expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);
  });
});

describe('testAgentPolicy: exact decisions from the real engine', () => {
  it('decides auto for an allowed tool', async () => {
    await writeAgent('leo');
    const result = await testAgentPolicy(azizHome, 'leo', 'Read', 'some/file.ts');
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('auto');
  });

  it('decides ask for a tool only in policy.ask', async () => {
    await writeAgent('leo');
    // guarded autonomy forces "Bash(gh pr merge:*)" to ask regardless -- use
    // a plain "ask" tier match instead to test the base tier alone.
    const result = await testAgentPolicy(azizHome, 'leo', 'Write', 'foo.txt');
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('ask');
  });

  it('decides deny for a denied Bash command', async () => {
    await writeAgent('leo');
    const result = await testAgentPolicy(azizHome, 'leo', 'Bash', 'rm -rf /');
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('Bash(rm -rf /*)');
  });

  it('decomposes "a && b" and applies the most restrictive decision (deny wins)', async () => {
    await writeAgent('leo');
    // "npm test" alone falls through to "ask" (Bash(*) is in policy.ask);
    // combined with a denied segment via "&&", the whole command is denied.
    const result = await testAgentPolicy(azizHome, 'leo', 'Bash', 'npm test && rm -rf /');
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('deny');
  });

  it('evaluates against the EFFECTIVE policy (autonomy.level applied), not the raw policy block', async () => {
    await writeAgent('leo');
    // The template's autonomy.level is "guarded" with
    // ask_only_for: ["Bash(git push --force:*)", ...] -- effectivePolicy
    // folds those into "ask", so this must still decide "ask" (never "auto").
    const result = await testAgentPolicy(azizHome, 'leo', 'Bash', 'git push --force origin main');
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('ask');
  });

  it('reports an error for an unknown agent instead of throwing', async () => {
    const result = await testAgentPolicy(azizHome, 'does-not-exist', 'Read', undefined);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('introuvable');
  });
});

describe('aziz policy test (CLI)', () => {
  it('prints the decision for a real agent, reusing testAgentPolicy verbatim', async () => {
    await writeAgent('leo');
    const program = buildProgram();
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (msg: unknown) => {
      logs.push(String(msg));
    };
    const prevHome = process.env.AZIZ_HOME;
    process.env.AZIZ_HOME = azizHome;
    try {
      await program.parseAsync(['policy', 'test', 'leo', 'Bash', 'rm -rf /'], { from: 'user' });
    } finally {
      console.log = originalLog;
      if (prevHome === undefined) delete process.env.AZIZ_HOME;
      else process.env.AZIZ_HOME = prevHome;
    }
    expect(logs.join('\n')).toContain('deny');
    expect(logs.join('\n')).toContain('Bash(rm -rf /*)');
  });
});
