/**
 * `/api/github/prs` must never borrow the machine's GitHub identity.
 *
 * Before this lot, an agent whose vault held no GitHub credential still got a
 * PR list: the route shelled out to `gh auth token` and read the repository
 * through the founder's own account. This suite pins the replacement — a real
 * `$AZIZ_HOME` with a real agent and a real (empty) age vault, and an
 * `identity: 'missing'` answer with no process spawned at all.
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgeFileVault } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildGithubPrs } from './dashboard-server.js';

let home = '';

const AGENT_YAML = `version: 2
name: AGENT_NAME
role: engineer
tier: standard
identity:
  first_name: Test
  handle: testbot
  display_name: Test Bot
  title: Ingenieure
  bio: "Agent IA"
  email: testbot@example.com
  timezone: Europe/Paris
  language: fr
  git:
    name: Test Bot
persona: "Reponds en une phrase."
packs: { method: [], roles: [], quality: [], humanize: [], local: [] }
accounts: {}
mcp: {}
workspace:
  repos: ["GhedamsiMohamedAziz/aziz-test-playground"]
  volume: testbot-workspace
slack:
  channels: []
  allow_users: []
  listen: [dm]
  peer_agents: []
  peer_exchange_limit: 6
autonomy:
  level: guarded
  ask_only_for: []
  self_assign: []
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  auto: []
  ask: []
  deny: []
  ask_timeout: 10m
  ask_timeouts: []
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: off
  workflows: off
  skill_acquisition: off
  account_request: off
  self_improvement: off
memory:
  backend: builtin-sqlite
  scopes: [tasks]
  nightly_retro: "0 3 * * *"
playbooks: []
rhythm: { heartbeat: 5m, schedule: [], watch: [] }
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: 4
  budget_usd:
    per_task: 0.5
    per_day: 5
    per_month: 50
`;

/** A real agent with a real, EMPTY vault: no GitHub credential anywhere. */
async function makeAgentWithoutGithub(name: string): Promise<void> {
  const root = join(home, 'agents', name);
  for (const dir of [root, join(root, 'identity'), join(root, 'state')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(root, 'agent.yaml'), AGENT_YAML.replace('AGENT_NAME', name), {
    mode: 0o600,
  });
  const { identity } = await AgeFileVault.generateIdentity();
  await writeFile(join(root, 'identity', 'age.key'), `${identity}\n`, { mode: 0o600 });
  const vault = AgeFileVault.create({ filePath: join(root, 'secrets.age'), identity });
  // A vault that exists and holds something UNRELATED: "empty file" must not
  // be what makes this pass.
  await vault.set('SLACK_BOT_TOKEN', 'xoxb-not-a-github-credential');
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-ghprs-'));
});

afterEach(async () => {
  if (home !== '') await rm(home, { recursive: true, force: true });
});

describe('/api/github/prs sans identite GitHub', () => {
  it("repond identity: 'missing' plutot que d'emprunter le jeton de la machine", async () => {
    await makeAgentWithoutGithub('nogithub');

    const response = await buildGithubPrs(home, 'nogithub');

    expect(response.available).toBe(false);
    expect(response.identity).toBe('missing');
    expect(response.prs).toEqual([]);
    expect(response.repo).toBe('GhedamsiMohamedAziz/aziz-test-playground');
    // The wording the operator reads must name the fix, and must no longer
    // mention the machine's `gh auth token`.
    expect(response.reason).toContain('aziz connect github');
    expect(response.reason).not.toContain('gh auth token');
  });

  it("n'appelle jamais `gh auth token` : la reponse arrive meme si `gh` est present et connecte", async () => {
    // If the route still shelled out, a machine WITH a logged-in `gh` (this
    // developer's laptop, and the CI runner that has one) would answer with a
    // PR list instead of `identity: 'missing'`. Reporting whether `gh` is
    // authenticated here makes the case honest either way.
    const ghAuthenticated = await new Promise<boolean>((resolve) => {
      execFile('gh', ['auth', 'token'], (error, stdout) => {
        resolve(error === null && stdout.trim().length > 0);
      });
    });
    if (!ghAuthenticated) {
      console.warn(
        '[github-prs] `gh` absent ou deconnecte : le cas passe, mais il ne prouve pas ' +
          "l'absence de repli sur cette machine. Relancez avec un `gh auth login`.",
      );
    }

    await makeAgentWithoutGithub('nogithub2');
    const response = await buildGithubPrs(home, 'nogithub2');
    expect(response.identity).toBe('missing');
    expect(response.prs).toEqual([]);
  });
});
