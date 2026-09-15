/**
 * The policy the host actually enforces (phase 3, revision 2 §3/§5).
 *
 * `effectivePolicy` is proven exhaustively in `@aziz/core`; what is proven
 * here is the wiring: that {@link AgentRuntime} applies the autonomy level
 * ONCE and enforces the result everywhere, and that the phase-3 protected
 * paths (`company.sqlite`, `azizd-*`, the other agents' directories) really
 * end up in the non-negotiable `deny` tier.
 *
 * No `claude` binary and no session: the runtime is constructed but never
 * started, so this suite runs everywhere and costs nothing.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { evaluatePolicy, parseAgentConfig } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { makeAgent, testAgentYaml } from '../test/fixtures.js';
import { resolveForeignAgentDirs } from './host-config.js';
import { AgentRuntime, type AgentRuntimeOptions } from './runtime.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A constructed (never started) runtime over a real agent directory. */
async function build(
  level: 'full' | 'guarded' | 'supervised',
  askOnlyFor: string[],
  extra: Partial<AgentRuntimeOptions> = {},
): Promise<AgentRuntime> {
  const yaml = testAgentYaml({
    // Two explicit `gh` prefixes rather than one `Bash(gh:*)`: a rule strictly
    // wider than an `ask_only_for` motif is refused at load time (threat model
    // H8 -- Claude Code's own settings let `allow` outrank `ask`, so the wider
    // rule would have made the motif decorative).
    auto: ['Read', 'Bash(gh pr list:*)', 'Bash(gh pr merge:*)', 'Write', 'mcp__aziz__*'],
    ask: [],
    deny: ['Bash(rm -rf /*)'],
    ask_timeout: '30m',
  })
    .replace('  level: guarded', `  level: ${level}`)
    .replace('  ask_only_for: []', `  ask_only_for: ${JSON.stringify(askOnlyFor)}`);
  const agent = await makeAgent(yaml);
  dirs.push(agent.dir);
  return new AgentRuntime({ ...agent.options, config: parseAgentConfig(yaml), ...extra });
}

describe('AgentRuntime enforces the level-adjusted policy', () => {
  it('leaves the authored policy alone at level full', async () => {
    const runtime = await build('full', []);
    const policy = runtime.enforcedPolicy();
    expect(policy.auto).toContain('Bash(gh pr merge:*)');
    expect(evaluatePolicy(policy, 'Bash', { command: 'gh pr merge 3' }).decision).toBe('auto');
  });

  it('forces an ask_only_for motif to ask at level guarded', async () => {
    const runtime = await build('guarded', ['Bash(gh pr merge:*)']);
    const policy = runtime.enforcedPolicy();
    expect(evaluatePolicy(policy, 'Bash', { command: 'gh pr merge 3' }).decision).toBe('ask');
    // Everything else the agent was trusted with still runs on its own.
    expect(evaluatePolicy(policy, 'Bash', { command: 'gh pr list' }).decision).toBe('auto');
  });

  it('demotes everything but the read-only tools at level supervised', async () => {
    const runtime = await build('supervised', []);
    const policy = runtime.enforcedPolicy();
    expect(evaluatePolicy(policy, 'Read', { file_path: '/repo/x.ts' }).decision).toBe('auto');
    expect(evaluatePolicy(policy, 'Write', { file_path: '/repo/x.ts' }).decision).toBe('ask');
    expect(evaluatePolicy(policy, 'Bash', { command: 'gh pr list' }).decision).toBe('ask');
    // The bridge must never be demoted, or answering an ask would need an ask.
    expect(policy.auto).toContain('mcp__aziz__*');
    expect(evaluatePolicy(policy, 'mcp__aziz__approve').decision).toBe('auto');
  });

  it('keeps deny above every level and every motif', async () => {
    for (const level of ['full', 'guarded', 'supervised'] as const) {
      const runtime = await build(level, ['Bash(rm -rf /*)']);
      expect(
        evaluatePolicy(runtime.enforcedPolicy(), 'Bash', { command: 'rm -rf /' }).decision,
      ).toBe('deny');
    }
  });
});

describe('AgentRuntime protected paths (revision 2 §3)', () => {
  it('denies the company database and the daemon audit files', async () => {
    const runtime = await build('full', [], { azizHome: '/srv/aziz' });
    const policy = runtime.enforcedPolicy();

    for (const file of [
      '/srv/aziz/company.sqlite',
      '/srv/aziz/company.sqlite-wal',
      '/srv/aziz/azizd-audit.ndjson',
      '/srv/aziz/azizd-hmac.key',
    ]) {
      expect(evaluatePolicy(policy, 'Read', { file_path: file }).decision).toBe('deny');
      expect(evaluatePolicy(policy, 'Bash', { command: `cat ${file}` }).decision).toBe('deny');
    }
  });

  it("denies another agent's directory entirely, workspace included", async () => {
    const runtime = await build('full', [], { extraProtectedPaths: ['/srv/aziz/agents/mia'] });
    const policy = runtime.enforcedPolicy();

    expect(
      evaluatePolicy(policy, 'Read', { file_path: '/srv/aziz/agents/mia/secrets.age' }).decision,
    ).toBe('deny');
    expect(
      evaluatePolicy(policy, 'Read', { file_path: '/srv/aziz/agents/mia/workspace/notes.md' })
        .decision,
    ).toBe('deny');
    expect(
      evaluatePolicy(policy, 'Bash', { command: 'cp /srv/aziz/agents/mia/identity/age.key /tmp/k' })
        .decision,
    ).toBe('deny');
  });

  it('adds nothing when the agent lives outside an AZIZ_HOME', async () => {
    const runtime = await build('full', []);
    expect(runtime.enforcedPolicy().deny.join('\n')).not.toContain('company.sqlite');
  });
});

describe('resolveForeignAgentDirs', () => {
  it('lists the other agents and never the agent itself', async () => {
    const home = await mkdtemp(join(tmpdir(), 'aziz-home-'));
    dirs.push(home);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(home, 'agents', 'leo'), { recursive: true });
    await mkdir(join(home, 'agents', 'mia'), { recursive: true });
    await mkdir(join(home, 'agents', 'zoe'), { recursive: true });

    expect(await resolveForeignAgentDirs(home, 'leo')).toEqual([
      join(home, 'agents', 'mia'),
      join(home, 'agents', 'zoe'),
    ]);
  });

  it('returns nothing for a missing home, an unset home, or a blank one', async () => {
    expect(await resolveForeignAgentDirs(undefined, 'leo')).toEqual([]);
    expect(await resolveForeignAgentDirs('   ', 'leo')).toEqual([]);
    expect(await resolveForeignAgentDirs('/definitely/not/here', 'leo')).toEqual([]);
  });
});

describe('AgentRuntime without a company', () => {
  it('makes the autonomy tick a no-op instead of failing', async () => {
    const runtime = await build('guarded', []);
    await expect(runtime.autonomyTick()).resolves.toBeUndefined();
  });
});
