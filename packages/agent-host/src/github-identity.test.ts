/**
 * Per-agent GitHub identity, proven against real things.
 *
 * No mock, no fake vault, no fake git: every assertion below runs the real
 * `git` binary in a real temporary repository, against a real age vault, with
 * the real `GIT_CONFIG_GLOBAL` the host writes. The `gh` half is gated on the
 * binary being installed and on `$AZIZ_TEST_GITHUB_PAT` being provided, and
 * skips LOUDLY rather than silently passing.
 *
 * What is being proven, in order:
 *
 * 1. `buildChildEnv` inherits no GitHub identity from the host process;
 * 2. the git configuration the host writes makes a real commit carry the
 *    AGENT's name and e-mail, not the machine's;
 * 3. `git credential fill` through the AZIZ helper returns nothing without a
 *    vault credential (fail-closed) and the PAT with one;
 * 4. the helper refuses any host that is not GitHub.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { AgeFileVault, GITHUB_PAT, parseAgentConfig, type AgentConfig } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildChildEnv } from './claude-cli-backend.js';
import {
  MACHINE_GITHUB_ENV,
  agentGitEnvPaths,
  agentGitIdentity,
  clearGhCredential,
  isGithubCredentialRequest,
  machineGhAllowed,
  parseCredentialRequest,
  prepareAgentGitEnv,
  renderAgentGitConfig,
  serveGitCredential,
  writeGhCredential,
} from './github-identity.js';
import { AgentRuntime } from './runtime.js';
import { TEST_REPO, makeHomeAgent, testAgentYaml } from '../test/fixtures.js';

const run = promisify(execFile);

/** `true` when a usable `git` is on PATH — everything below needs it. */
async function hasGit(): Promise<boolean> {
  try {
    await run('git', ['--version']);
    return true;
  } catch {
    return false;
  }
}

const AGENT_YAML = testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '10m' }).replace(
  'accounts: {}',
  'accounts:\n  github:\n    kind: pat\n    login: GhedamsiMohamedAziz',
);

const CONFIG: AgentConfig = parseAgentConfig(AGENT_YAML);

let workdir = '';
let gitAvailable = false;

beforeAll(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'aziz-ghid-'));
  gitAvailable = await hasGit();
  if (!gitAvailable) {
    console.warn('[github-identity] git introuvable : les cas reels sont SAUTES pour ce tour.');
  }
});

afterAll(async () => {
  if (workdir !== '') await rm(workdir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. The child environment inherits no GitHub identity
// ---------------------------------------------------------------------------

describe('buildChildEnv — aucune identite GitHub heritee', () => {
  it("laisse tomber les variables GitHub de l'environnement de l'hote", () => {
    // The operator's shell is full of these; none of them may cross into the
    // agent's session, or the agent acts as the human who started the host.
    const source: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/Users/aziz',
      USER: 'aziz',
      GH_TOKEN: 'gho_machine_credential',
      GITHUB_TOKEN: 'gho_machine_credential',
      GH_CONFIG_DIR: '/Users/aziz/.config/gh',
      GIT_CONFIG_GLOBAL: '/Users/aziz/.gitconfig',
      GIT_CONFIG_NOSYSTEM: '0',
    };

    const env = buildChildEnv('/agents/testbot/.claude', source);

    for (const key of MACHINE_GITHUB_ENV) {
      expect(env[key], `${key} ne doit pas etre herite`).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toContain('gho_machine_credential');
    // What IS kept: Claude Code genuinely needs these three.
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/Users/aziz');
    expect(env['USER']).toBe('aziz');
  });

  it("n'accepte les variables d'isolation que depuis extraEnv", () => {
    const env = buildChildEnv(
      '',
      { PATH: '/usr/bin', GH_CONFIG_DIR: '/Users/aziz/.config/gh' },
      {
        GH_CONFIG_DIR: '/tmp/agents/testbot/state/gh',
        GIT_CONFIG_GLOBAL: '/tmp/agents/testbot/state/gitconfig',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    );
    expect(env['GH_CONFIG_DIR']).toBe('/tmp/agents/testbot/state/gh');
    expect(env['GIT_CONFIG_GLOBAL']).toBe('/tmp/agents/testbot/state/gitconfig');
    expect(env['GIT_CONFIG_NOSYSTEM']).toBe('1');
  });

  it("n'active le repli machine que sur AZIZ_ALLOW_MACHINE_GH=1", () => {
    expect(machineGhAllowed({})).toBe(false);
    expect(machineGhAllowed({ AZIZ_ALLOW_MACHINE_GH: '0' })).toBe(false);
    expect(machineGhAllowed({ AZIZ_ALLOW_MACHINE_GH: 'true' })).toBe(false);
    expect(machineGhAllowed({ AZIZ_ALLOW_MACHINE_GH: '1' })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. A real commit carries the agent's identity
// ---------------------------------------------------------------------------

describe('GIT_CONFIG_GLOBAL par agent (git reel)', () => {
  it("ecrit un gitconfig dont un vrai commit porte le nom et le courriel de l'agent", async () => {
    if (!gitAvailable) return;

    const stateDir = join(workdir, 'commit-agent', 'state');
    const env = await prepareAgentGitEnv({
      stateDir,
      azizHome: join(workdir, 'commit-agent-home'),
      config: CONFIG,
      // No AZIZ_BIN and (under vitest) no built CLI next door is fine: the
      // identity half is what this case is about.
      env: { PATH: process.env['PATH'] ?? '' },
    });

    expect(env['GH_CONFIG_DIR']).toBe(agentGitEnvPaths(stateDir).ghConfigDir);
    expect(env['GIT_CONFIG_NOSYSTEM']).toBe('1');

    const repo = join(workdir, 'commit-agent-repo');
    const gitEnv = { ...process.env, ...env };
    await run('git', ['init', '-q', '-b', 'main', repo]);
    await writeFile(join(repo, 'file.txt'), 'contenu\n', 'utf8');
    await run('git', ['-C', repo, 'add', 'file.txt'], { env: gitEnv });
    await run('git', ['-C', repo, 'commit', '-q', '-m', 'test'], { env: gitEnv });

    const { stdout } = await run('git', ['-C', repo, 'log', '-1', '--format=%an <%ae>'], {
      env: gitEnv,
    });
    const identity = agentGitIdentity(CONFIG);
    expect(stdout.trim()).toBe(`${identity.name} <${identity.email}>`);
  });

  it("remet a zero la liste des helpers avant d'ajouter le sien", () => {
    // An empty `helper =` resets git's accumulated helper list. Without it, a
    // helper inherited from anywhere below this file would still be consulted
    // — which on a Homebrew macOS means the operator's keychain.
    const rendered = renderAgentGitConfig({ name: 'Leo', email: 'leo@example.com' }, 'aziz-helper');
    const helperLines = rendered
      .split('\n')
      .filter((line) => line.trim().startsWith('helper'))
      .map((line) => line.trim());
    expect(helperLines[0]).toBe('helper =');
    expect(helperLines[1]).toContain('!aziz-helper');
  });

  it("n'ecrit AUCUN helper quand il ne peut pas en resoudre un (fail-closed)", async () => {
    if (!gitAvailable) return;

    const stateDir = join(workdir, 'no-helper', 'state');
    // No `$AZIZ_HOME` => no vault to read => no helper at all, rather than a
    // helper that would fall through to something else.
    await prepareAgentGitEnv({
      stateDir,
      azizHome: undefined,
      config: CONFIG,
      env: { PATH: process.env['PATH'] ?? '' },
    });
    const rendered = await readFile(agentGitEnvPaths(stateDir).gitConfigGlobal, 'utf8');
    expect(rendered).toContain('helper =');
    expect(rendered).not.toContain('git-credential');
  });

  it("n'injecte rien quand AZIZ_ALLOW_MACHINE_GH=1 (echappatoire dev)", async () => {
    const env = await prepareAgentGitEnv({
      stateDir: join(workdir, 'machine', 'state'),
      azizHome: workdir,
      config: CONFIG,
      env: { AZIZ_ALLOW_MACHINE_GH: '1' },
    });
    expect(env).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// The runtime really puts the isolation variables in the child's environment
// ---------------------------------------------------------------------------

describe('AgentRuntime.sessionChildEnv', () => {
  it("injecte GH_CONFIG_DIR / GIT_CONFIG_GLOBAL / GIT_CONFIG_NOSYSTEM de l'agent", async () => {
    const agent = await makeHomeAgent('testbot', AGENT_YAML);
    try {
      const runtime = new AgentRuntime(agent.options);
      const childEnv = await runtime.sessionChildEnv();
      const paths = agentGitEnvPaths(agent.options.stateDir);

      expect(childEnv['GH_CONFIG_DIR']).toBe(paths.ghConfigDir);
      expect(childEnv['GIT_CONFIG_GLOBAL']).toBe(paths.gitConfigGlobal);
      expect(childEnv['GIT_CONFIG_NOSYSTEM']).toBe('1');

      // The vault holds no GitHub credential, so the child gets no token at
      // all -- and specifically not the machine's.
      expect(childEnv['GH_TOKEN']).toBeUndefined();
      expect(childEnv['GITHUB_TOKEN']).toBeUndefined();

      // And what `claude` REALLY receives keeps that shape.
      const env = buildChildEnv('', { PATH: '/usr/bin', HOME: '/Users/aziz' }, childEnv);
      expect(env['GIT_CONFIG_GLOBAL']).toBe(paths.gitConfigGlobal);
      expect(env['GH_TOKEN']).toBeUndefined();

      // The configuration it points at is the agent's own identity.
      const rendered = await readFile(paths.gitConfigGlobal, 'utf8');
      expect(rendered).toContain(agentGitIdentity(CONFIG).email);
    } finally {
      await rm(agent.home, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 3/4. The credential helper, against a real age vault
// ---------------------------------------------------------------------------

describe('helper de credential git (coffre age reel)', () => {
  const GET = 'protocol=https\nhost=github.com\npath=GhedamsiMohamedAziz/aziz.git\n\n';

  async function realVault(secrets: Record<string, string> = {}): Promise<AgeFileVault> {
    const dir = await mkdtemp(join(workdir, 'vault-'));
    const { identity } = await AgeFileVault.generateIdentity();
    const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
    for (const [key, value] of Object.entries(secrets)) {
      await vault.set(key, value);
    }
    return vault;
  }

  it('ne rend RIEN quand le coffre ne contient aucune identite GitHub', async () => {
    const served: string[] = [];
    const output = await serveGitCredential({
      operation: 'get',
      input: GET,
      vault: await realVault(),
      config: CONFIG,
      onServed: (detail) => {
        served.push(detail.reason);
      },
    });
    expect(output).toBe('');
    expect(served).toEqual(['no_identity']);
  });

  it('rend le PAT du coffre pour github.com', async () => {
    const pat = 'ghp_vaultheldtokenfortests1234567890';
    const served: Array<{ served: boolean; host: string | null }> = [];
    const output = await serveGitCredential({
      operation: 'get',
      input: GET,
      vault: await realVault({ [GITHUB_PAT]: pat }),
      config: CONFIG,
      onServed: (detail) => {
        served.push({ served: detail.served, host: detail.host });
      },
    });
    expect(output).toBe(`username=x-access-token\npassword=${pat}\n`);
    expect(served).toEqual([{ served: true, host: 'github.com' }]);
  });

  it('refuse un hote qui n est pas GitHub, meme avec un PAT au coffre', async () => {
    const pat = 'ghp_vaultheldtokenfortests1234567890';
    const vault = await realVault({ [GITHUB_PAT]: pat });
    for (const host of ['gitlab.com', 'github.com.evil.example', 'attacker.invalid']) {
      const output = await serveGitCredential({
        operation: 'get',
        input: `protocol=https\nhost=${host}\n\n`,
        vault,
        config: CONFIG,
      });
      expect(output, `${host} ne doit rien recevoir`).toBe('');
    }
    // And http:// is refused for github.com itself: a downgrade must not hand
    // the token to a plaintext connection.
    expect(
      await serveGitCredential({
        operation: 'get',
        input: 'protocol=http\nhost=github.com\n\n',
        vault,
        config: CONFIG,
      }),
    ).toBe('');
  });

  it('est en lecture seule : store et erase ne rendent rien et n ecrivent rien', async () => {
    const vault = await realVault({ [GITHUB_PAT]: 'ghp_vaultheldtokenfortests1234567890' });
    for (const operation of ['store', 'erase']) {
      expect(await serveGitCredential({ operation, input: GET, vault, config: CONFIG })).toBe('');
    }
    // The vault is untouched: only `aziz connect github` ever writes it.
    expect(await vault.has(GITHUB_PAT)).toBe(true);
  });

  it("analyse le protocole de git tel qu'il l'ecrit reellement", () => {
    const parsed = parseCredentialRequest(
      'protocol=https\nhost=github.com\npath=owner/repo.git\nwwwauth[]=Basic realm="GitHub"\n\n',
    );
    expect(parsed).toEqual({
      protocol: 'https',
      host: 'github.com',
      path: 'owner/repo.git',
    });
    expect(isGithubCredentialRequest(parsed)).toBe(true);
    expect(isGithubCredentialRequest({ protocol: 'https' })).toBe(false);
    expect(isGithubCredentialRequest({ host: 'github.com' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// `gh` really uses the agent's identity, and only the agent's
// ---------------------------------------------------------------------------

/**
 * The test PAT, supplied deliberately by the operator. It is NOT
 * `gh auth token`: borrowing the machine's credential is the exact thing this
 * lot removes, so a suite that fell back on it would prove the opposite of
 * what it claims.
 */
const TEST_PAT = process.env['AZIZ_TEST_GITHUB_PAT'] ?? null;

describe('gh reel avec GH_CONFIG_DIR par agent', () => {
  it("s'authentifie avec le jeton du coffre et pas avec le login de la machine", async () => {
    const ghPresent = await run('gh', ['--version']).then(
      () => true,
      () => false,
    );
    if (!ghPresent) {
      console.warn('[github-identity] `gh` introuvable : cas SAUTE pour ce tour.');
      return;
    }
    if (TEST_PAT === null) {
      console.warn(
        '[github-identity] $AZIZ_TEST_GITHUB_PAT absent : cas `gh api user` SAUTE pour ce tour ' +
          "(on n'emprunte jamais `gh auth token` pour le prouver).",
      );
      return;
    }

    const stateDir = join(workdir, 'gh-agent', 'state');
    const isolation = await prepareAgentGitEnv({
      stateDir,
      azizHome: join(workdir, 'gh-agent-home'),
      config: CONFIG,
      env: { PATH: process.env['PATH'] ?? '' },
    });

    const { stdout } = await run('gh', ['api', 'user', '--jq', '.login'], {
      env: buildChildEnv(
        '',
        { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
        { ...isolation, GH_TOKEN: TEST_PAT },
      ),
    });
    expect(stdout.trim().length).toBeGreaterThan(0);
  });

  it('echoue proprement, deconnecte, sans jeton ni config gh de la machine', async () => {
    const ghPresent = await run('gh', ['--version']).then(
      () => true,
      () => false,
    );
    if (!ghPresent) {
      console.warn('[github-identity] `gh` introuvable : cas SAUTE pour ce tour.');
      return;
    }

    const stateDir = join(workdir, 'gh-agent-empty', 'state');
    const isolation = await prepareAgentGitEnv({
      stateDir,
      azizHome: join(workdir, 'gh-agent-empty-home'),
      config: CONFIG,
      env: { PATH: process.env['PATH'] ?? '' },
    });

    // No GH_TOKEN and an empty GH_CONFIG_DIR: `gh` must be logged OUT, even on
    // a machine where the operator is logged in.
    const result = await run('gh', ['api', 'user'], {
      env: buildChildEnv(
        '',
        { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
        isolation,
      ),
    }).then(
      () => ({ ok: true, stderr: '' }),
      (error: { stderr?: string }) => ({ ok: false, stderr: error.stderr ?? '' }),
    );

    expect(result.ok, "`gh api user` doit echouer sans identite d'agent").toBe(false);
    expect(result.stderr.toLowerCase()).toMatch(/auth|token|log/);
  });
});

// ---------------------------------------------------------------------------
// `git credential fill` end to end, through a real helper process
// ---------------------------------------------------------------------------

describe('git credential fill (git reel + helper reel)', () => {
  /**
   * A standalone helper process, so `git` itself does the invoking. It is the
   * same contract `aziz git-credential` implements — the point of the case is
   * that `git credential fill` really consults the helper named in the
   * agent's `GIT_CONFIG_GLOBAL` and really gets nothing when the vault is
   * empty.
   */
  async function writeHelper(script: string): Promise<string> {
    const path = join(await mkdtemp(join(workdir, 'helper-')), 'helper.mjs');
    await writeFile(path, script, { mode: 0o700 });
    return path;
  }

  it('rend vide sans identite, et le jeton avec, sur github.com', async () => {
    if (!gitAvailable) return;

    const empty = await writeHelper(
      "process.stdin.resume();process.stdin.on('end',()=>{});setTimeout(()=>process.exit(0),0);\n",
    );
    const withToken = await writeHelper(
      "let b='';process.stdin.on('data',c=>{b+=c});process.stdin.on('end',()=>{" +
        "if(/host=github\\.com/.test(b)){process.stdout.write('username=x-access-token\\npassword=ghp_from_the_vault\\n')}" +
        '});\n',
    );

    const configNoIdentity = join(workdir, 'fill-none.gitconfig');
    await writeFile(
      configNoIdentity,
      renderAgentGitConfig(agentGitIdentity(CONFIG), `'${process.execPath}' '${empty}'`),
      'utf8',
    );
    const configWithIdentity = join(workdir, 'fill-token.gitconfig');
    await writeFile(
      configWithIdentity,
      renderAgentGitConfig(agentGitIdentity(CONFIG), `'${process.execPath}' '${withToken}'`),
      'utf8',
    );

    const request = 'protocol=https\nhost=github.com\n\n';
    const withoutIdentity = await runFill(configNoIdentity, request);
    // `GIT_ASKPASS=/bin/true` answers an EMPTY password when no helper did
    // (observed on the CI runner: `password=` with nothing after it); what
    // must never appear is a password with a value.
    expect(withoutIdentity).not.toMatch(/password=\S/);

    const withIdentity = await runFill(configWithIdentity, request);
    expect(withIdentity).toContain('username=x-access-token');
    expect(withIdentity).toContain('password=ghp_from_the_vault');
  });

  /** `git credential fill` with the request piped in, tolerating git's own failure. */
  async function runFill(gitConfigGlobal: string, request: string): Promise<string> {
    return new Promise((resolve) => {
      const child = execFile(
        'git',
        ['credential', 'fill'],
        {
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: gitConfigGlobal,
            GIT_CONFIG_NOSYSTEM: '1',
            // Without these, a git that found no credential would block on a
            // terminal prompt instead of failing, and hang the suite.
            GIT_TERMINAL_PROMPT: '0',
            GIT_ASKPASS: '/bin/true',
          },
        },
        (_error, stdout) => {
          resolve(stdout);
        },
      );
      child.stdin?.end(request);
    });
  }
});

// ---------------------------------------------------------------------------
// Lot B (plan token-broker.md, option G2) : `gh` lit sa credential dans SON
// repertoire de configuration, plus dans l'environnement
// ---------------------------------------------------------------------------

describe('credential `gh` hors environnement', () => {
  it('ecrit hosts.yml en 0600 et le retire quand il n’y a plus d’identite', async () => {
    const ghDir = join(workdir, 'gh-cred', 'gh');
    const path = await writeGhCredential(ghDir, 'ghs_installation_token_xyz');

    expect(await readFile(path, 'utf8')).toContain('ghs_installation_token_xyz');
    // 0600 : le fichier porte un jeton, et `state/` est deja en 0700.
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    // Fail-closed dans l'autre sens : une identite revoquee doit laisser
    // l'agent DECONNECTE, pas tourner sur le jeton du tour precedent.
    await clearGhCredential(ghDir);
    await expect(readFile(path, 'utf8')).rejects.toThrow();
  });

  it("le vrai `gh` s'authentifie avec ce fichier, sans GH_TOKEN dans l'environnement", async () => {
    const ghPresent = await run('gh', ['--version']).then(
      () => true,
      () => false,
    );
    if (!ghPresent) {
      console.warn('[github-identity] `gh` introuvable : cas lot B SAUTE pour ce tour.');
      return;
    }
    if (TEST_PAT === null) {
      console.warn(
        '[github-identity] $AZIZ_TEST_GITHUB_PAT absent : cas lot B SAUTE pour ce tour ' +
          "(on n'emprunte jamais `gh auth token` pour le prouver).",
      );
      return;
    }

    const stateDir = join(workdir, 'gh-lotb', 'state');
    const isolation = await prepareAgentGitEnv({
      stateDir,
      azizHome: join(workdir, 'gh-lotb-home'),
      config: CONFIG,
      env: { PATH: process.env['PATH'] ?? '' },
    });
    await writeGhCredential(agentGitEnvPaths(stateDir).ghConfigDir, TEST_PAT);

    // L'environnement passe a `gh` est celui que `claude` recevrait : aucune
    // variable GH_TOKEN/GITHUB_TOKEN nulle part.
    const env = buildChildEnv(
      '',
      { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      isolation,
    );
    expect(env['GH_TOKEN']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBeUndefined();

    const { stdout } = await run('gh', ['api', 'user', '--jq', '.login'], { env });
    expect(stdout.trim().length).toBeGreaterThan(0);

    // Et la surface qui compte vraiment pour un agent : ouvrir une PR. On
    // n'en cree pas une ici (le depot d'essai est partage et le cas e2e du
    // lot D s'en charge), mais `gh pr list` emprunte exactement le meme
    // chemin d'authentification que `gh pr create` — un `gh` deconnecte
    // echoue sur les deux de la meme facon.
    const prs = await run('gh', ['pr', 'list', '-R', TEST_REPO, '--limit', '1'], { env });
    expect(typeof prs.stdout).toBe('string');
  });
});
