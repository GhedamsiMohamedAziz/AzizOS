import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';

import { parseAgentConfig, withPeerAgents } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths, pathExists } from '../home.js';
import { buildProgram } from '../main.js';
import { findPeerAsymmetries, InvalidTeamFileError, parseTeamFile, slackAuthTest } from './team.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      sshKeygenAvailable = false;
    }
  }
});

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-team-cli-'));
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

const VALID_TEAM_YAML = `
team:
  - name: sam
    template: engineer
    first_name: Sam
    email: sam@example.com
  - name: casey
    template: pm
    first_name: Casey
    email: casey@example.com
`;

describe('parseTeamFile', () => {
  it('parses a valid team.yaml', () => {
    const team = parseTeamFile(VALID_TEAM_YAML);
    expect(team.team).toHaveLength(2);
    expect(team.team[0]).toEqual({
      name: 'sam',
      template: 'engineer',
      first_name: 'Sam',
      email: 'sam@example.com',
    });
    expect(team.channels).toEqual([]);
  });

  it('parses optional channels', () => {
    const team = parseTeamFile(`${VALID_TEAM_YAML}\nchannels: [C0123, C0456]\n`);
    expect(team.channels).toEqual(['C0123', 'C0456']);
  });

  it('rejects a missing team key', () => {
    expect(() => parseTeamFile('channels: []\n')).toThrow(InvalidTeamFileError);
  });

  it('rejects an empty team list', () => {
    expect(() => parseTeamFile('team: []\n')).toThrow(/liste non vide/);
  });

  it('rejects an unknown template', () => {
    const bad = VALID_TEAM_YAML.replace('template: pm', 'template: cfo');
    expect(() => parseTeamFile(bad)).toThrow(/inconnu/);
  });

  it('rejects a member missing a required field', () => {
    const bad = VALID_TEAM_YAML.replace('email: casey@example.com', '');
    expect(() => parseTeamFile(bad)).toThrow(/email/);
  });
});

describe('aziz team create', () => {
  it('is a no-op plan under --dry-run: nothing is created', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['team', 'create', '--file', file, '--dry-run']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('sam');
    expect(output).toContain('sera cree');
    expect(await pathExists(agentPaths(azizHome, 'sam').agentYaml)).toBe(false);
  });

  it('creates every member from its template, with the right profile', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    await run(['team', 'create', '--file', file, '--yes']);

    const sam = parseAgentConfig(await readFile(agentPaths(azizHome, 'sam').agentYaml, 'utf8'));
    expect(sam.profile).toBe('execution');
    expect(sam.identity.first_name).toBe('Sam');

    const casey = parseAgentConfig(await readFile(agentPaths(azizHome, 'casey').agentYaml, 'utf8'));
    expect(casey.profile).toBe('conversation');
    expect(casey.identity.first_name).toBe('Casey');
  });

  it('is idempotent: a second run skips an existing member without touching its files', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    await run(['team', 'create', '--file', file, '--yes']);
    const before = await readFile(agentPaths(azizHome, 'sam').agentYaml, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['team', 'create', '--file', file, '--yes']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    const after = await readFile(agentPaths(azizHome, 'sam').agentYaml, 'utf8');
    expect(after).toBe(before);
    expect(output).toContain('deja present');
  });

  it('writes team.yaml "channels:" into every member\'s slack.channels (findings review §6)', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, `${VALID_TEAM_YAML}\nchannels: [C0123, C0456]\n`, 'utf8');

    await run(['team', 'create', '--file', file, '--yes']);

    const sam = parseAgentConfig(await readFile(agentPaths(azizHome, 'sam').agentYaml, 'utf8'));
    expect(sam.slack.channels).toEqual(['C0123', 'C0456']);
    const casey = parseAgentConfig(await readFile(agentPaths(azizHome, 'casey').agentYaml, 'utf8'));
    expect(casey.slack.channels).toEqual(['C0123', 'C0456']);
  });

  it('leaves slack.channels untouched when team.yaml has no "channels:"', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    await run(['team', 'create', '--file', file, '--yes']);

    const sam = parseAgentConfig(await readFile(agentPaths(azizHome, 'sam').agentYaml, 'utf8'));
    expect(sam.slack.channels).toEqual([]);
  });

  it(
    'without --dry-run or --yes, prints the plan and waits for an interactive confirmation ' +
      '(findings review §11)',
    async () => {
      if (!sshKeygenAvailable) return;
      const file = join(azizHome, 'team.yaml');
      await writeFile(file, VALID_TEAM_YAML, 'utf8');

      const stdin = new PassThrough();
      const originalStdin = process.stdin;
      Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      try {
        const promise = run(['team', 'create', '--file', file]);
        // Give `confirmOrAbort` a tick to print the plan and start reading.
        await new Promise((resolve) => setTimeout(resolve, 20));
        stdin.write('n\n');
        await expect(promise).rejects.toThrow(/annule/);
      } finally {
        logSpy.mockRestore();
        Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
      }

      // Refused: nothing was created.
      expect(await pathExists(agentPaths(azizHome, 'sam').agentYaml)).toBe(false);
    },
  );

  it('creates the team when the interactive confirmation is accepted', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    const stdin = new PassThrough();
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const promise = run(['team', 'create', '--file', file]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      stdin.write('y\n');
      await promise;
    } finally {
      logSpy.mockRestore();
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
    }

    expect(await pathExists(agentPaths(azizHome, 'sam').agentYaml)).toBe(true);
  });
});

describe('findPeerAsymmetries (findings review §3)', () => {
  it('reports a peer declared one-sided, and stays silent once both sides agree', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');
    await run(['team', 'create', '--file', file, '--yes']);

    const samPaths = agentPaths(azizHome, 'sam');
    const caseyPaths = agentPaths(azizHome, 'casey');
    const samYaml = await readFile(samPaths.agentYaml, 'utf8');
    const withPeer = withPeerAgents(samYaml, [{ name: 'casey', user_id: 'U0CASEY456' }]);
    await writeFile(samPaths.agentYaml, withPeer, { mode: 0o600 });

    const samConfig = parseAgentConfig(withPeer);
    const asymmetriesBefore = await findPeerAsymmetries(
      azizHome,
      'sam',
      samConfig.slack.peer_agents,
    );
    expect(asymmetriesBefore).toEqual([{ agent: 'sam', peer: 'casey' }]);

    // casey declares sam back: no more asymmetry.
    const caseyYaml = await readFile(caseyPaths.agentYaml, 'utf8');
    await writeFile(
      caseyPaths.agentYaml,
      withPeerAgents(caseyYaml, [{ name: 'sam', user_id: 'U0SAM123' }]),
      { mode: 0o600 },
    );
    const asymmetriesAfter = await findPeerAsymmetries(
      azizHome,
      'sam',
      samConfig.slack.peer_agents,
    );
    expect(asymmetriesAfter).toEqual([]);
  });
});

describe('aziz team link', () => {
  it('skips members with no Slack token yet, and reports 0 linked', async () => {
    if (!sshKeygenAvailable) return;
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');
    await run(['team', 'create', '--file', file, '--yes']);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['team', 'link', '--file', file]);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('pas de jeton Slack');
    expect(output).toContain('0/2 agents lies');
  });

  it('skips a member that was never created', async () => {
    const file = join(azizHome, 'team.yaml');
    await writeFile(file, VALID_TEAM_YAML, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['team', 'link', '--file', file]);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('introuvable');
  });
});

describe('slackAuthTest', () => {
  const realToken = process.env['AZIZ_E2E_SLACK_BOT_TOKEN'];

  it.skipIf(realToken === undefined || realToken === '')(
    'returns a real user id from a real Slack bot token (e2e, no mock)',
    async () => {
      const { userId } = await slackAuthTest(realToken as string);
      expect(userId).toMatch(/^U[A-Z0-9]+$/);
    },
  );

  if (realToken === undefined || realToken === '') {
    it('SKIP (loud): AZIZ_E2E_SLACK_BOT_TOKEN not set, cannot exercise the real auth.test call', () => {
      console.warn(
        'SKIP: set AZIZ_E2E_SLACK_BOT_TOKEN to a real xoxb- token to exercise slackAuthTest ' +
          'against the real Slack API. No fake Slack server is substituted.',
      );
      expect(true).toBe(true);
    });
  }

  it('rejects an obviously invalid token with a real network round-trip', async () => {
    await expect(slackAuthTest('xoxb-not-a-real-token')).rejects.toThrow(/auth.test a echoue/);
  });
});
