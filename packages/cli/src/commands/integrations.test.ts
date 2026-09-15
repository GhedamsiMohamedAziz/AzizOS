/**
 * Real tests for `@aziz/cli`'s integrations admin actions (phase 8): a real
 * `agent.yaml` + real age-encrypted vault on a real temp `$AZIZ_HOME`, no
 * mocks. The GitHub/Slack PING is a REAL network call, gated on
 * connectivity / real credentials in the test environment -- it skips
 * loudly rather than being faked when neither is available.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { generateAgeIdentity } from '../identity.js';
import { renderAgentYaml } from '../templates.js';
import {
  checkIntegration,
  connectGitHub,
  disconnectIntegration,
  listIntegrations,
} from './integrations.js';

const run = promisify(execFile);

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-integrations-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Write a real, valid `agent.yaml` + a real age identity for `name` directly to disk (no ssh-keygen needed). */
async function writeAgent(name: string): Promise<void> {
  const paths = agentPaths(azizHome, name);
  await mkdir(paths.identityDir, { recursive: true });
  await mkdir(paths.stateDir, { recursive: true });
  await generateAgeIdentity(paths.ageKey);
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

/** Whether outbound network to GitHub's real API looks reachable. Used only to skip loudly, never to fake success. */
async function githubApiReachable(): Promise<boolean> {
  try {
    await run('git', ['ls-remote', '--exit-code', 'https://github.com/octocat/Hello-World.git'], {
      timeout: 15_000,
    });
    return true;
  } catch {
    return false;
  }
}

describe('listIntegrations: a virgin agent has everything disconnected', () => {
  it('reports github/slack disconnected and claude unset', async () => {
    await writeAgent('leo');
    const result = await listIntegrations(azizHome, 'leo');
    expect(result.github).toEqual({ connected: false, mode: null });
    expect(result.slack).toEqual({ connected: false });
    expect(result.claude).toEqual({ configDir: null });
  });

  it('throws for an unknown agent', async () => {
    await expect(listIntegrations(azizHome, 'ghost')).rejects.toThrow('introuvable');
  });
});

describe('connectGitHub / disconnectIntegration: a fake but well-formed PAT', () => {
  it('connects (vault.has becomes true, mode becomes "pat"), then disconnects', async () => {
    await writeAgent('leo');

    const connected = await connectGitHub(
      azizHome,
      'leo',
      'ghp_0000000000000000000000000000000000',
    );
    expect(connected.ok).toBe(true);

    const afterConnect = await listIntegrations(azizHome, 'leo');
    expect(afterConnect.github.connected).toBe(true);
    expect(afterConnect.github.mode).toBe('pat');

    const disconnected = await disconnectIntegration(azizHome, 'leo', 'github');
    expect(disconnected.ok).toBe(true);

    const afterDisconnect = await listIntegrations(azizHome, 'leo');
    expect(afterDisconnect.github.connected).toBe(false);
  });

  it('refuses a malformed PAT and leaves the vault untouched', async () => {
    await writeAgent('leo');
    const result = await connectGitHub(azizHome, 'leo', 'not-a-real-token');
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();

    const after = await listIntegrations(azizHome, 'leo');
    expect(after.github.connected).toBe(false);
  });
});

describe('checkIntegration: github (real network, GATED)', () => {
  it('pings the real GitHub API with a fake PAT and reports 401, persisted to state/integrations-status.json', async () => {
    if (!(await githubApiReachable())) {
      console.warn(
        'SKIP (loud): no network reachability to api.github.com, so the real ' +
          'checkIntegration end-to-end test cannot run. No fake ping is substituted.',
      );
      return;
    }

    await writeAgent('leo');
    await connectGitHub(azizHome, 'leo', 'ghp_0000000000000000000000000000000000');

    const result = await checkIntegration(azizHome, 'leo', 'github');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('401');

    const paths = agentPaths(azizHome, 'leo');
    const status = JSON.parse(await readFile(paths.integrationsStatus, 'utf8')) as {
      github?: { ok: boolean; detail: string; at: string };
    };
    expect(status.github?.ok).toBe(false);
    expect(status.github?.detail).toContain('401');

    const afterCheck = await listIntegrations(azizHome, 'leo');
    expect(afterCheck.github.lastCheck?.ok).toBe(false);
  }, 20_000);

  it('reports a clear (non-network) refusal when nothing is connected', async () => {
    await writeAgent('leo');
    const result = await checkIntegration(azizHome, 'leo', 'github');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('coffre');
  });
});

const hasSlackTokens = Boolean(process.env.SLACK_BOT_TOKEN) && Boolean(process.env.SLACK_APP_TOKEN);

describe.runIf(hasSlackTokens)('checkIntegration: slack (real tokens from env, GATED)', () => {
  it('pings the real Slack API with the real bot token and reports ok + team', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const { loadAgentVault } = await import('../identity.js');
    const vault = await loadAgentVault(paths);
    await vault.set('SLACK_BOT_TOKEN', process.env.SLACK_BOT_TOKEN ?? '');
    await vault.set('SLACK_APP_TOKEN', process.env.SLACK_APP_TOKEN ?? '');

    const result = await checkIntegration(azizHome, 'leo', 'slack');
    expect(result.ok).toBe(true);

    const afterCheck = await listIntegrations(azizHome, 'leo');
    expect(afterCheck.slack.team).toBeDefined();
  }, 20_000);
});

if (!hasSlackTokens) {
  console.warn(
    'SKIP (loud): SLACK_BOT_TOKEN/SLACK_APP_TOKEN not set in the test environment -- ' +
      'the real checkIntegration(slack) end-to-end test cannot run.',
  );
}
