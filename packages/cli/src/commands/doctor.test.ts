import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { withPeerAgents } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths } from '../home.js';
import { buildProgram } from '../main.js';
import { runDoctor } from './doctor.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;
let claudeAvailable = true;

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      sshKeygenAvailable = false;
    }
  }
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
  } catch {
    claudeAvailable = false;
  }
});

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-doctor-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

describe('runDoctor', () => {
  it('rejects an unknown agent', async () => {
    await expect(runDoctor(azizHome, 'nobody')).rejects.toThrow(/introuvable/);
  });

  it('fails an execution agent with no GitHub credentials', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);

    const report = await runDoctor(azizHome, 'sam');
    expect(report.profile).toBe('execution');
    expect(report.canExecute).toBe(false);
    const githubCheck = report.checks.find((c) => c.message.includes('GitHub'));
    expect(githubCheck?.status).toBe('fail');
  });

  it('passes an execution agent once GitHub is connected (claude CLI present)', async () => {
    if (!sshKeygenAvailable || !claudeAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);
    await run(['connect', 'github', 'sam', '--pat', 'ghp_reallookingtoken1234']);

    const report = await runDoctor(azizHome, 'sam');
    expect(report.canExecute).toBe(true);
    expect(report.checks.every((c) => c.status !== 'fail')).toBe(true);
  });

  it('warns (does not fail) an execution agent whose budgets meet the hard floor but not the expected threshold (findings review §10)', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);
    await run(['connect', 'github', 'sam', '--pat', 'ghp_reallookingtoken1234']);

    // The `engineer` template ships max_turns_per_task=80, budget_usd.per_task=4
    // -- already the expected execution profile. Lower it to the hard
    // floor (30/1$, still executable, but below what an execution profile
    // is really expected to run with) to exercise the `warn` band.
    const paths = agentPaths(azizHome, 'sam');
    const yaml = await readFile(paths.agentYaml, 'utf8');
    await writeFile(
      paths.agentYaml,
      yaml
        .replace('max_turns_per_task: 80', 'max_turns_per_task: 30')
        .replace('per_task: 4', 'per_task: 1'),
      { mode: 0o600 },
    );

    const report = await runDoctor(azizHome, 'sam');
    const budgetCheck = report.checks.find((c) => c.message.includes('Budgets'));
    expect(budgetCheck?.status).toBe('warn');
    // On a runner without the `claude` binary (CI), doctor legitimately
    // fails its claude-on-PATH check — that failure is the product working,
    // not what this budget-band test is about.
    const nonClaudeChecks = report.checks.filter((c) => !c.message.includes('`claude`'));
    expect(nonClaudeChecks.every((c) => c.status !== 'fail')).toBe(true);
  });

  it('fails an execution agent below the hard floor (findings review §10)', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);
    const paths = agentPaths(azizHome, 'sam');
    const yaml = await readFile(paths.agentYaml, 'utf8');
    await writeFile(
      paths.agentYaml,
      yaml.replace('max_turns_per_task: 80', 'max_turns_per_task: 5'),
      { mode: 0o600 },
    );

    const report = await runDoctor(azizHome, 'sam');
    const budgetCheck = report.checks.find((c) => c.message.includes('Budgets'));
    expect(budgetCheck?.status).toBe('fail');
  });

  it('warns about asymmetric peer_agents for an execution agent (findings review §3)', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);
    await run([
      'agent',
      'create',
      'robin',
      '--template',
      'problem-solver',
      '--first-name',
      'Robin',
      '--email',
      'robin@example.com',
    ]);
    const samPaths = agentPaths(azizHome, 'sam');
    const samYaml = await readFile(samPaths.agentYaml, 'utf8');
    // sam declares robin as a peer, but robin does NOT declare sam back.
    const withPeer = withPeerAgents(samYaml, [{ name: 'robin', user_id: 'U0ROBIN99' }]);
    expect(withPeer).not.toBe(samYaml);
    await writeFile(samPaths.agentYaml, withPeer, { mode: 0o600 });

    const report = await runDoctor(azizHome, 'sam');
    const peerCheck = report.checks.find((c) => c.message.includes('peer_agents'));
    expect(peerCheck?.status).toBe('warn');
    expect(peerCheck?.message).toContain('robin');
  });

  it('never fails a conversation agent for missing GitHub', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'casey',
      '--template',
      'pm',
      '--first-name',
      'Casey',
      '--email',
      'casey@example.com',
    ]);

    const report = await runDoctor(azizHome, 'casey');
    expect(report.profile).toBe('conversation');
    expect(report.canExecute).toBe(true);
  });
});

describe('aziz doctor', () => {
  it('exits non-zero for an execution agent that cannot execute', async () => {
    if (!sshKeygenAvailable) return;
    await run([
      'agent',
      'create',
      'sam',
      '--template',
      'engineer',
      '--first-name',
      'Sam',
      '--email',
      'sam@example.com',
    ]);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const before = process.exitCode;
    process.exitCode = undefined;
    await run(['doctor', 'sam']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    const exitCode = process.exitCode;
    process.exitCode = before;
    logSpy.mockRestore();

    expect(output).toContain('[FAIL]');
    expect(exitCode).toBe(1);
  });
});
