/**
 * `aziz git-credential` contre un vrai `$AZIZ_HOME` : un vrai répertoire
 * d'agent, un vrai coffre age, un vrai `HostSocketServer` écoutant sur une
 * vraie socket Unix, et une vraie chaîne HMAC. Rien n'est simulé — tout
 * l'intérêt de la commande est que le credential sorte du coffre et que l'acte
 * soit inscrit, donc les deux doivent être observés pour de vrai.
 *
 * Ce qui change avec le lot « dette structurelle » (ADR-0018 §4) : l'acte n'est
 * plus consigné par le helper lui-même dans un sidecar NDJSON, il est ENVOYÉ à
 * l'hôte, unique écrivain de la chaîne, par une trame opérateur `audit_note`.
 * Les tests le prouvent donc sur la chaîne, `journal.verify()` compris — ce
 * qu'un sidecar ne pouvait par construction pas montrer.
 *
 * L'hôte est un vrai `HostSocketServer` et non un `deployLocal` complet : le
 * fait à prouver est que la trame traverse la vraie socket avec le vrai jeton
 * OPÉRATEUR et que l'écrivain de la chaîne l'inscrit. `AgentRuntime.onAuditNote`
 * est exactement l'`append` branché ci-dessous, et faire dépendre ce test d'une
 * session `claude` le rendrait ignoré sur toute machine sans abonnement, pour
 * ne rien prouver de plus.
 */

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HostSocketServer, type HostSocketHandlers } from '@aziz/agent-host';
import { AgeFileVault, FileEventJournal, GITHUB_PAT } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths } from '../home.js';
import { runGitCredentialHelper } from './git-credential.js';

const AGENT = 'testbot';
const PAT = 'ghp_vaultheldtokenfortests1234567890';

const AGENT_YAML = `version: 2
name: ${AGENT}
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
accounts:
  github:
    kind: pat
    login: GhedamsiMohamedAziz
mcp: {}
workspace:
  repos: []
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

let home = '';

/** Lay out `$AZIZ_HOME/agents/<AGENT>` the way the `aziz` CLI does. */
async function makeAgent(secrets: Record<string, string> = {}): Promise<void> {
  const paths = agentPaths(home, AGENT);
  for (const dir of [paths.root, paths.identityDir, paths.stateDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(paths.agentYaml, AGENT_YAML, { mode: 0o600 });
  const { identity } = await AgeFileVault.generateIdentity();
  await writeFile(paths.ageKey, `${identity}\n`, { mode: 0o600 });
  const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
  for (const [key, value] of Object.entries(secrets)) {
    await vault.set(key, value);
  }
}

/**
 * Un VRAI hôte pour cet agent : la chaîne HMAC qu'il possède, sa socket Unix,
 * ses deux jetons. `onAuditNote` y est branché exactement comme
 * `AgentRuntime.onAuditNote` le branche — un `append` sur la chaîne, par
 * l'unique écrivain.
 */
async function startHost(): Promise<{
  journal: FileEventJournal;
  operatorToken: string;
  modelToken: string;
  stop: () => Promise<void>;
}> {
  const paths = agentPaths(home, AGENT);
  const journal = FileEventJournal.create({
    filePath: paths.journal,
    hmacKey: randomBytes(32),
  });
  const modelToken = randomBytes(16).toString('hex');
  const operatorToken = randomBytes(16).toString('hex');
  await writeFile(paths.operatorToken, `${operatorToken}\n`, { mode: 0o600 });
  await writeFile(paths.hostToken, `${modelToken}\n`, { mode: 0o600 });

  const refuse = (kind: string) => (): Promise<never> =>
    Promise.reject(new Error(`handler ${kind} non sollicite par ce test`));
  const handlers = {
    onAuditNote: async (request: { type: string; data: Record<string, unknown> }) => {
      await journal.append({
        ts: new Date().toISOString(),
        agent: AGENT,
        type: request.type,
        data: request.data,
      });
      return { ok: true };
    },
  } as unknown as Record<string, unknown>;
  for (const kind of [
    'onSlackReply',
    'onSlackReact',
    'onSlackStatus',
    'onMailSend',
    'onApprove',
    'onMemoryNote',
    'onMemoryRecall',
    'onMemoryForget',
    'onTaskUpdate',
    'onTaskNote',
    'onSkillAcquire',
    'onAccountRequest',
    'onWorkflowAsk',
    'onWorkflowReply',
    'onWorkflowApproval',
    'onApprovalsList',
    'onApprovalsResolve',
  ] as (keyof HostSocketHandlers)[]) {
    handlers[kind] = refuse(kind);
  }

  const server = new HostSocketServer({
    socketPath: paths.socket,
    modelToken,
    operatorToken,
    handlers: handlers as unknown as HostSocketHandlers,
  });
  await server.start();
  return { journal, operatorToken, modelToken, stop: () => server.stop() };
}

/** Les `git.credential.served` de la chaîne, dans l'ordre. */
async function servedEvents(): Promise<Record<string, unknown>[]> {
  const raw = await readFile(agentPaths(home, AGENT).journal, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as { type: string; data: Record<string, unknown> })
    .filter((event) => event.type === 'git.credential.served')
    .map((event) => event.data);
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-gitcred-'));
});

afterEach(async () => {
  if (home !== '') await rm(home, { recursive: true, force: true });
});

const GET = 'protocol=https\nhost=github.com\npath=owner/repo.git\n\n';

describe('aziz git-credential, hote vivant', () => {
  it("ne rend rien quand l'agent n'a aucune identite GitHub, et l'hote le journalise", async () => {
    await makeAgent();
    const host = await startHost();
    try {
      expect(await runGitCredentialHelper(home, AGENT, 'get', GET)).toBe('');

      const served = await servedEvents();
      expect(served).toHaveLength(1);
      expect(served[0]).toMatchObject({
        served: false,
        reason: 'no_identity',
        host: 'github.com',
        operation: 'get',
      });
      // La preuve que le sidecar n'avait pas : la ligne est DANS la chaine, et
      // la chaine se verifie toujours.
      expect(await host.journal.verify()).toBeNull();
    } finally {
      await host.stop();
    }
  });

  it('rend le PAT du coffre et ne le journalise jamais', async () => {
    await makeAgent({ [GITHUB_PAT]: PAT });
    const host = await startHost();
    try {
      const output = await runGitCredentialHelper(home, AGENT, 'get', GET);
      expect(output).toBe(`username=x-access-token\npassword=${PAT}\n`);

      const journal = await readFile(agentPaths(home, AGENT).journal, 'utf8');
      expect(journal).not.toContain(PAT);
      expect(journal).toContain('git.credential.served');
      expect(await servedEvents()).toEqual([
        { served: true, host: 'github.com', reason: 'ok', operation: 'get' },
      ]);
      expect(await host.journal.verify()).toBeNull();
    } finally {
      await host.stop();
    }
  });

  it('refuse un hote qui n est pas GitHub', async () => {
    await makeAgent({ [GITHUB_PAT]: PAT });
    const host = await startHost();
    try {
      const output = await runGitCredentialHelper(
        home,
        AGENT,
        'get',
        'protocol=https\nhost=gitlab.example.com\n\n',
      );
      expect(output).toBe('');

      const journal = await readFile(agentPaths(home, AGENT).journal, 'utf8');
      expect(journal).not.toContain(PAT);
      expect((await servedEvents())[0]).toMatchObject({ served: false, reason: 'not_github' });
    } finally {
      await host.stop();
    }
  });

  it("n'ecrit plus aucun sidecar a cote du journal", async () => {
    await makeAgent({ [GITHUB_PAT]: PAT });
    const host = await startHost();
    try {
      await runGitCredentialHelper(home, AGENT, 'get', GET);
      const stateDir = agentPaths(home, AGENT).stateDir;
      const entries = await (await import('node:fs/promises')).readdir(stateDir);
      expect(entries).not.toContain('git-credential.ndjson');
    } finally {
      await host.stop();
    }
  });

  it('refuse la trame audit_note presentee avec le jeton MODELE', async () => {
    // Le helper lit `state/operator.token`. Ce test dit pourquoi : le jeton
    // MODELE, lui, voyage dans l'environnement du processus `claude`
    // (`AZIZ_HOST_TOKEN`), et un modele capable d'emettre `audit_note`
    // ecrirait ce qu'il veut dans sa propre piste d'audit.
    await makeAgent({ [GITHUB_PAT]: PAT });
    const host = await startHost();
    try {
      const { defaultSendHostFrame } = await import('./approvals.js');
      await expect(
        defaultSendHostFrame(
          agentPaths(home, AGENT).socket,
          {
            kind: 'audit_note',
            type: 'git.credential.served',
            data: { served: true },
            token: host.modelToken,
          },
          5_000,
        ),
      ).rejects.toThrow(/interdite sur ce jeton/);
      expect(await servedEvents()).toEqual([]);
    } finally {
      await host.stop();
    }
  });
});

describe('aziz git-credential invoque par un VRAI git', () => {
  // La preuve de bout en bout : c'est `git` lui-même qui lance le helper, comme
  // il le fait dans `state/gitconfig`, pendant qu'un hôte tourne. Ce qui est
  // vérifié est ce qu'aucun sidecar ne pouvait montrer : après un vrai
  // `git credential fill`, la chaîne HMAC de l'agent porte l'événement ET se
  // vérifie toujours (`journal.verify() === null`), c'est-à-dire qu'un second
  // processus n'y a pas écrit derrière l'hôte.
  //
  // Pas de session `claude` ici : rien dans ce trajet n'en a besoin. Un vrai
  // `git`, une vraie socket, une vraie chaîne suffisent, et le test tourne donc
  // partout au lieu d'être ignoré sur une machine sans abonnement.
  const cliEntry = fileURLToPath(new URL('../../dist/main.js', import.meta.url));

  beforeAll(() => {
    if (!existsSync(cliEntry)) {
      execFileSync('pnpm', ['--filter', '@aziz/cli...', 'build'], {
        cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
        stdio: 'inherit',
      });
    }
  }, 300_000);

  it('sert le credential a git, et la chaine se verifie apres coup', async () => {
    if (!existsSync(cliEntry)) return;
    await makeAgent({ [GITHUB_PAT]: PAT });
    const host = await startHost();
    try {
      const helper = `!${JSON.stringify(process.execPath)} ${JSON.stringify(cliEntry)} git-credential ${AGENT} --home ${JSON.stringify(home)}`;
      const git = spawn(
        'git',
        ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'credential', 'fill'],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      git.stdin.end(GET);
      const stdout = await new Promise<string>((resolve, reject) => {
        let out = '';
        git.stdout.setEncoding('utf8');
        git.stdout.on('data', (chunk: string) => (out += chunk));
        git.once('error', reject);
        git.once('close', () => resolve(out));
      });

      expect(stdout).toContain('username=x-access-token');
      expect(stdout).toContain(`password=${PAT}`);

      const served = await servedEvents();
      expect(served).toHaveLength(1);
      expect(served[0]).toMatchObject({ served: true, host: 'github.com' });
      expect(await host.journal.verify()).toBeNull();
    } finally {
      await host.stop();
    }
  }, 60_000);
});

describe('aziz git-credential, hote absent', () => {
  it("sert le credential, perd l'evenement, et le DIT sur stderr", async () => {
    // Le helper hors session (`aziz connect check`, un `git` lance a la main) :
    // il n'y a aucun hote a qui parler. Ce n'est pas une action d'agent, donc
    // il n'y a rien a auditer -- mais la perte est rendue visible plutot que
    // silencieuse, et surtout on n'ouvre pas un second journal pour elle.
    await makeAgent({ [GITHUB_PAT]: PAT });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const output = await runGitCredentialHelper(home, AGENT, 'get', GET);
      expect(output).toBe(`username=x-access-token\npassword=${PAT}\n`);
      const written = errSpy.mock.calls.map((call) => String(call[0])).join('');
      expect(written).toContain('git-credential: hôte absent, non journalisé');
      expect(written).not.toContain(PAT);
    } finally {
      errSpy.mockRestore();
    }
    expect(await servedEvents()).toEqual([]);
  });

  it("rend vide pour un agent inconnu plutot que d'echouer au milieu d'un push", async () => {
    expect(await runGitCredentialHelper(home, 'nobody', 'get', GET)).toBe('');
  });
});
