import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { resolveClaudeConfigDir } from '@aziz/agent-host';
import { DirectVaultBroker, loadGitHubAuthFromVault, parseAgentConfig, readLock } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths } from './home.js';
import { loadAgentVault } from './identity.js';
import { buildProgram } from './main.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

/**
 * The `claude` binary gates the real `aziz deploy` lifecycle test: the
 * agent-host smoke-tests the CLI's hidden flags before it will start. Skips
 * loudly rather than substituting a fake host.
 */
function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    console.warn(
      'SKIP (loud): `claude` is not on PATH, so the real `aziz deploy --local` / `aziz stop` ' +
        'lifecycle test cannot run. No fake host is substituted.',
    );
    return false;
  }
}

/** Poll `predicate` until it is true or `timeoutMs` elapses. */
async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function pathReadable(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * True once `needle` is present in the file at `path`.
 *
 * The distinction this exists to enforce: a journal FILE appearing is not the
 * event a test is waiting for. `agent-host` creates `audit.ndjson` and writes
 * several boot lines (`github.identity.missing`, ...) before appending
 * `host.started` at the very end of `start()`, so a `waitFor(pathReadable)`
 * followed by a `toContain('host.started')` reads a real, non-empty journal
 * that simply has not got there yet -- which is exactly how this suite failed
 * under load. Wait for the LINE.
 */
async function fileContains(path: string, needle: string): Promise<boolean> {
  try {
    return (await readFile(path, 'utf8')).includes(needle);
  } catch {
    return false;
  }
}

/** Signal 0 probes for the process's existence without touching it. */
function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return Promise.resolve(true);
  } catch {
    return Promise.resolve(false);
  }
}

async function tail(path: string): Promise<string> {
  try {
    return (await readFile(path, 'utf8')).slice(-2000);
  } catch {
    return '(no log)';
  }
}

/** The built agent-host entry point the deploy/chat paths spawn. */
function agentHostEntry(): string {
  return join(
    dirname(createRequire(import.meta.url).resolve('@aziz/agent-host/package.json')),
    'dist',
    'main.js',
  );
}

/** The built `aziz` binary, spawned for real by the stdin-secret test. */
function cliEntry(): string {
  return fileURLToPath(new URL('../dist/main.js', import.meta.url));
}

/**
 * Vitest's 5 s default is not a budget this file's work fits in.
 *
 * Almost every test here calls `createLeo()`, which runs the REAL
 * `aziz agent create`: a real age key pair, a real `ssh-keygen` ed25519 key,
 * a real vault written to disk. That is hundreds of milliseconds of genuine
 * cryptography on an idle machine and several seconds on a busy one, before
 * the test has asserted anything. Tests were therefore failing with "Test
 * timed out in 5000ms" under parallel load -- not because anything raced, but
 * because the budget described a suite that mocks its key generation, and
 * this one deliberately does not.
 *
 * This raises the BUDGET only. It is not a substitute for waiting on real
 * events: every wait in this file is still a bounded poll on a real signal
 * (a journalled line, a vanished pidfile, a dead pid), never a fixed sleep.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      sshKeygenAvailable = false;
    }
  }
  // The deploy path spawns the built agent-host entry point, not the sources.
  const entry = agentHostEntry();
  if (!existsSync(entry)) {
    execFileSync('pnpm', ['--filter', '@aziz/agent-host...', 'build'], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      stdio: 'inherit',
    });
  }
  // Same for the CLI's own dist: the stdin-secret test spawns the real binary.
  if (!existsSync(cliEntry())) {
    execFileSync('pnpm', ['--filter', '@aziz/cli...', 'build'], {
      cwd: fileURLToPath(new URL('../../../', import.meta.url)),
      stdio: 'inherit',
    });
  }
}, 180_000);

let azizHome: string;

beforeEach(async () => {
  // `realpath`: since threat model H7, `resolveAzizHome` canonicalises the
  // root it returns (a non-canonical `$AZIZ_HOME` produced `deny` rules that
  // no longer matched the paths actually opened -- M9). On macOS `os.tmpdir()`
  // is `/var/folders/...`, a symlink to `/private/var/folders/...`, so a test
  // that keeps the uncanonical spelling compares its own paths against the
  // canonical ones the CLI writes and loses on the prefix, not on the
  // behaviour.
  azizHome = await realpath(await mkdtemp(join(tmpdir(), 'aziz-cli-')));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  // No retry: the deploy tests start a REAL detached agent-host inside this
  // home, and `aziz stop` (`stopAgentHost`) now returns only once that
  // process is really gone -- a dead process writes nothing, so there is no
  // window left for the `ENOTEMPTY` this used to retry around.
  await rm(azizHome, { recursive: true, force: true });
});

/** Run the real `aziz` commander program (in-process, via its public parseAsync API). */
async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

/**
 * Create agent "leo" via the real CLI (real age keys, real `ssh-keygen`).
 * Returns `false` (after a noisy `console.warn`) when `ssh-keygen` is not on
 * `PATH` -- callers must bail out rather than silently skip the assertions.
 */
async function createLeo(): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn(
      'SKIP: ssh-keygen not found on PATH -- cannot exercise `aziz agent create` (real key generation required, no mocks)',
    );
    return false;
  }
  await run([
    'agent',
    'create',
    'leo',
    '--role',
    'senior-engineer',
    '--first-name',
    'Leo',
    '--email',
    'leo@example.com',
  ]);
  return true;
}

describe('aziz init', () => {
  it('creates $AZIZ_HOME/config.json', async () => {
    await run(['init']);

    const raw = await readFile(join(azizHome, 'config.json'), 'utf8');
    const config = JSON.parse(raw) as { version: number; createdAt: string };
    expect(config.version).toBe(1);
    expect(typeof config.createdAt).toBe('string');

    const stats = await stat(azizHome);
    expect(stats.mode & 0o777).toBe(0o700);
  });

  it('is idempotent: a second run does not overwrite config.json', async () => {
    await run(['init']);
    const before = await readFile(join(azizHome, 'config.json'), 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run(['init']);
    const after = await readFile(join(azizHome, 'config.json'), 'utf8');
    expect(after).toBe(before);
  });
});

describe('aziz agent create', () => {
  it('generates a complete, valid agent from real primitives (no mocks)', async () => {
    if (!(await createLeo())) return;

    const paths = agentPaths(azizHome, 'leo');

    const agentYamlText = await readFile(paths.agentYaml, 'utf8');
    const config = parseAgentConfig(agentYamlText);
    expect(config.name).toBe('leo');
    expect(config.identity.first_name).toBe('Leo');
    expect(config.identity.email).toBe('leo@example.com');

    const agentYamlStats = await stat(paths.agentYaml);
    expect(agentYamlStats.mode & 0o777).toBe(0o600);

    const voiceMd = await readFile(paths.voiceMd, 'utf8');
    expect(voiceMd).toContain('Leo');

    const manifest = await readFile(paths.slackManifest, 'utf8');
    expect(manifest).toContain('socket_mode_enabled: true');

    const ageKeyStats = await stat(paths.ageKey);
    expect(ageKeyStats.mode & 0o777).toBe(0o600);
    const ageKeyText = (await readFile(paths.ageKey, 'utf8')).trim();
    expect(ageKeyText).toMatch(/^AGE-SECRET-KEY-1/);

    const recipient = (await readFile(paths.ageRecipient, 'utf8')).trim();
    expect(recipient).toMatch(/^age1/);

    const gitPublicKey = await readFile(paths.gitKeyPublic, 'utf8');
    expect(gitPublicKey).toMatch(/^ssh-ed25519 /);

    const avatarStats = await stat(paths.avatarSvg);
    expect(avatarStats.isFile()).toBe(true);
    const avatarSvg = await readFile(paths.avatarSvg, 'utf8');
    expect(avatarSvg).toContain('<svg');
  });
});

describe('aziz connect claude', () => {
  it('leaves a freshly created agent on the inherited subscription login', async () => {
    if (!(await createLeo())) return;

    const config = parseAgentConfig(await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8'));
    // No accounts.claude at all -> the host resolves CLAUDE_CONFIG_DIR to '',
    // i.e. the user's own login. `aziz chat` / `aziz deploy` work on this
    // agent as created; pointing it at an unauthenticated directory was what
    // made every new agent answer "Not logged in".
    expect(config.accounts.claude).toBeUndefined();
    expect(resolveClaudeConfigDir(config)).toBe('');
  });

  it('creates a 0700 config dir, records it, and prints the manual login command', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['connect', 'claude', 'leo']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    const configDir = join(paths.root, 'claude-config');
    expect((await stat(configDir)).mode & 0o777).toBe(0o700);

    const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    expect(config.accounts.claude?.config_dir).toBe(configDir);
    expect(resolveClaudeConfigDir(config)).toBe(configDir);
    expect((await stat(paths.agentYaml)).mode & 0o777).toBe(0o600);

    // A `/login` is an interactive OAuth flow: the command cannot do it, so
    // it must hand the human the exact line to run.
    expect(output).toContain(`CLAUDE_CONFIG_DIR=${configDir} claude /login`);
  });

  it('honours an explicit --config-dir', async () => {
    if (!(await createLeo())) return;
    const custom = join(azizHome, 'elsewhere', 'leo-claude');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['connect', 'claude', 'leo', '--config-dir', custom]);
    logSpy.mockRestore();

    expect((await stat(custom)).mode & 0o777).toBe(0o700);
    const config = parseAgentConfig(await readFile(agentPaths(azizHome, 'leo').agentYaml, 'utf8'));
    expect(config.accounts.claude?.config_dir).toBe(custom);
  });

  it('rejects an unknown agent', async () => {
    await run(['init']);
    await expect(run(['connect', 'claude', 'nobody'])).rejects.toThrow(/introuvable/);
  });
});

describe('aziz connect slack', () => {
  it('refuses a wrongly formatted bot token', async () => {
    if (!(await createLeo())) return;
    await expect(
      run(['connect', 'slack', 'leo', '--bot-token', 'not-a-token', '--app-token', 'xapp-1-real']),
    ).rejects.toThrow(/xoxb-/);
  });

  it('refuses a wrongly formatted app token', async () => {
    if (!(await createLeo())) return;
    await expect(
      run(['connect', 'slack', 'leo', '--bot-token', 'xoxb-real', '--app-token', 'nope']),
    ).rejects.toThrow(/xapp-/);
  });

  it('stores well-formatted tokens in the agent vault, re-readable afterwards', async () => {
    if (!(await createLeo())) return;
    await run([
      'connect',
      'slack',
      'leo',
      '--bot-token',
      'xoxb-test-bot-token',
      '--app-token',
      'xapp-test-app-token',
    ]);

    const paths = agentPaths(azizHome, 'leo');
    const vault = await loadAgentVault(paths);
    await expect(vault.get('SLACK_BOT_TOKEN')).resolves.toBe('xoxb-test-bot-token');
    await expect(vault.get('SLACK_APP_TOKEN')).resolves.toBe('xapp-test-app-token');

    const secretsAgeText = await readFile(paths.secretsAge);
    expect(secretsAgeText.toString('utf8')).not.toContain('xoxb-test-bot-token');
  });
});

describe('aziz connect account', () => {
  it('stores a third-party token under ACCOUNT_<APP>_TOKEN, the only namespace the broker lists', async () => {
    if (!(await createLeo())) return;
    await run(['connect', 'account', 'leo', 'notion', '--token', 'secret_notarealtoken']);

    const paths = agentPaths(azizHome, 'leo');
    const vault = await loadAgentVault(paths);
    await expect(vault.get('ACCOUNT_NOTION_TOKEN')).resolves.toBe('secret_notarealtoken');

    // ...and the broker really reports it, from the real vault.
    const accounts = await new DirectVaultBroker(vault).listAccounts('agent:leo');
    expect(accounts.map((account) => account.app)).toEqual(['notion']);
  });

  it('leaves the agent infrastructure keys out of the broker inventory', async () => {
    if (!(await createLeo())) return;
    // `aziz connect slack` writes the agent's own mouth, not a broker account.
    await run([
      'connect',
      'slack',
      'leo',
      '--bot-token',
      'xoxb-notarealtoken',
      '--app-token',
      'xapp-notarealtoken',
    ]);

    const vault = await loadAgentVault(agentPaths(azizHome, 'leo'));
    expect(await new DirectVaultBroker(vault).listAccounts('agent:leo')).toEqual([]);
  });

  it('refuses an app name that could not be a vault key', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'account', 'leo', 'Not An App', '--token', 'x'])).rejects.toThrow(
      /nom d application invalide/,
    );
  });

  it('requires a token', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'account', 'leo', 'notion'])).rejects.toThrow(/--token/);
  });
});

describe('aziz connect github', () => {
  it('refuses a wrongly formatted PAT', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'github', 'leo', '--pat', 'not-a-pat'])).rejects.toThrow(
      /ghp_|github_pat_/,
    );
  });

  it('accepts every prefix GitHub mints for a user credential', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');

    // `gho_` is the one `gh auth token` hands back, so refusing it locked out
    // the operator's own already-authenticated credential (phase 5, demo).
    for (const token of [
      'ghp_reallookingtoken1234',
      'github_pat_reallookingtoken1234',
      'gho_reallookingtoken1234',
    ]) {
      await run(['connect', 'github', 'leo', '--pat', token]);
      await expect((await loadAgentVault(paths)).get('GITHUB_PAT')).resolves.toBe(token);
    }

    const vault = await loadAgentVault(paths);
    await expect(vault.get('GITHUB_PAT')).resolves.toBe('gho_reallookingtoken1234');
    // The kind is recorded so the runtime knows which identity to build.
    const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    expect(config.accounts.github?.kind).toBe('pat');
  });

  it('requires either --pat or a complete --app', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'github', 'leo'])).rejects.toThrow(/--pat|--app/);
    await expect(run(['connect', 'github', 'leo', '--app', '--app-id', '1234'])).rejects.toThrow(
      /--installation-id/,
    );
  });

  it('refuses a --private-key file that is not a PEM private key', async () => {
    if (!(await createLeo())) return;
    const notAKey = join(azizHome, 'not-a-key.pem');
    await writeFile(notAKey, 'ceci n est pas une cle\n', 'utf8');
    await expect(
      run([
        'connect',
        'github',
        'leo',
        '--app',
        '--app-id',
        '1234',
        '--installation-id',
        '5678',
        '--private-key',
        notAKey,
      ]),
    ).rejects.toThrow(/BEGIN RSA PRIVATE KEY/);
  });

  it('stores a real GitHub App key in the vault and its coordinates in agent.yaml', async () => {
    if (!(await createLeo())) return;
    // A real RSA key, generated here: the same shape GitHub hands out.
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const pemPath = join(azizHome, 'leo-app.pem');
    await writeFile(pemPath, privateKey, { mode: 0o600 });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run([
      'connect',
      'github',
      'leo',
      '--app',
      '--app-id',
      '1234',
      '--installation-id',
      '5678',
      '--private-key',
      pemPath,
    ]);
    logSpy.mockRestore();

    const paths = agentPaths(azizHome, 'leo');
    const vault = await loadAgentVault(paths);
    await expect(vault.get('GITHUB_APP_PRIVATE_KEY')).resolves.toBe(privateKey);

    const yamlText = await readFile(paths.agentYaml, 'utf8');
    const config = parseAgentConfig(yamlText);
    expect(config.accounts.github?.kind).toBe('app');
    expect(config.accounts.github?.app_id).toBe('1234');
    expect(config.accounts.github?.installation_id).toBe('5678');
    // The key itself never touches the configuration.
    expect(yamlText).not.toContain('PRIVATE KEY');

    // And the vault holds it encrypted, exactly like every other secret.
    const secretsAge = await readFile(paths.secretsAge);
    expect(secretsAge.toString('utf8')).not.toContain('BEGIN RSA PRIVATE KEY');

    // The provider the runtime will build resolves from this vault alone.
    const provider = await loadGitHubAuthFromVault(vault, config.accounts.github);
    expect(provider).not.toBeNull();
  });
});

describe('aziz connect claude --oauth-token', () => {
  it('refuses a token that is not a `claude setup-token` one', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'claude', 'leo', '--oauth-token', 'xoxb-nope'])).rejects.toThrow(
      /sk-ant-oat/,
    );
  });

  it('stores the subscription token in the vault, leaving agent.yaml untouched', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['connect', 'claude', 'leo', '--oauth-token', 'sk-ant-oat01-abcdef']);
    logSpy.mockRestore();

    const vault = await loadAgentVault(paths);
    await expect(vault.get('CLAUDE_OAUTH_TOKEN')).resolves.toBe('sk-ant-oat01-abcdef');
    // The token flow is not the config-dir flow: nothing is rewritten.
    expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);
  });
});

/**
 * Secrets must not have to travel through `argv` (readable by any local user
 * via `ps`/`/proc/<pid>/cmdline`, and kept forever in the shell history).
 * Every check below uses REAL files in a REAL tmpdir, and the stdin form is
 * exercised by really spawning the built `aziz` binary and writing to its
 * stdin — no mock, no fake process.
 */
describe('aziz connect: secrets par fichier et par stdin', () => {
  /** Write a secret to a real 0600 file, with the trailing newline a here-doc leaves. */
  async function secretFile(basename: string, value: string): Promise<string> {
    const path = join(azizHome, basename);
    await writeFile(path, `${value}\n`, { mode: 0o600 });
    return path;
  }

  it('lit les deux jetons Slack depuis de vrais fichiers (et retire le \\n final)', async () => {
    if (!(await createLeo())) return;
    const bot = await secretFile('bot.token', 'xoxb-from-file');
    const app = await secretFile('app.token', 'xapp-from-file');

    await run(['connect', 'slack', 'leo', '--bot-token-file', bot, '--app-token-file', app]);

    const vault = await loadAgentVault(agentPaths(azizHome, 'leo'));
    await expect(vault.get('SLACK_BOT_TOKEN')).resolves.toBe('xoxb-from-file');
    await expect(vault.get('SLACK_APP_TOKEN')).resolves.toBe('xapp-from-file');
  });

  it('lit le PAT GitHub depuis un vrai fichier', async () => {
    if (!(await createLeo())) return;
    const patFile = await secretFile('gh.pat', 'ghp_fromfile1234567890');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['connect', 'github', 'leo', '--pat-file', patFile]);
    logSpy.mockRestore();

    const vault = await loadAgentVault(agentPaths(azizHome, 'leo'));
    await expect(vault.get('GITHUB_PAT')).resolves.toBe('ghp_fromfile1234567890');
  });

  it('lit le jeton Claude depuis un vrai fichier, et valide toujours son format', async () => {
    if (!(await createLeo())) return;
    const good = await secretFile('claude.token', 'sk-ant-oat01-fromfile');
    const bad = await secretFile('claude-bad.token', 'xoxb-nope');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['connect', 'claude', 'leo', '--oauth-token-file', good]);
    logSpy.mockRestore();

    const vault = await loadAgentVault(agentPaths(azizHome, 'leo'));
    await expect(vault.get('CLAUDE_OAUTH_TOKEN')).resolves.toBe('sk-ant-oat01-fromfile');

    await expect(run(['connect', 'claude', 'leo', '--oauth-token-file', bad])).rejects.toThrow(
      /sk-ant-oat/,
    );
  });

  it('refuse la forme inline ET la forme fichier ensemble', async () => {
    if (!(await createLeo())) return;
    const patFile = await secretFile('gh2.pat', 'ghp_fromfile1234567890');
    await expect(
      run(['connect', 'github', 'leo', '--pat', 'ghp_inline1234567890', '--pat-file', patFile]),
    ).rejects.toThrow(/exclusifs/);
  });

  it('refuse un fichier vide plutot que de stocker une chaine vide', async () => {
    if (!(await createLeo())) return;
    const empty = join(azizHome, 'empty.token');
    await writeFile(empty, '\n', { mode: 0o600 });
    await expect(run(['connect', 'github', 'leo', '--pat-file', empty])).rejects.toThrow(
      /aucune valeur/,
    );
  });

  it('exige un jeton Slack sous une forme ou l autre', async () => {
    if (!(await createLeo())) return;
    await expect(run(['connect', 'slack', 'leo', '--app-token', 'xapp-real'])).rejects.toThrow(
      /--bot-token/,
    );
  });

  it('refuse de lire deux secrets sur stdin (stdin ne se consomme qu une fois)', async () => {
    if (!(await createLeo())) return;
    await expect(
      run(['connect', 'slack', 'leo', '--bot-token-file', '-', '--app-token-file', '-']),
    ).rejects.toThrow(/stdin/);
  });

  it('lit le jeton sur stdin en spawnant reellement le binaire `aziz`', async () => {
    if (!(await createLeo())) return;

    const child = spawn(
      process.execPath,
      [cliEntry(), 'connect', 'claude', 'leo', '--oauth-token-file', '-'],
      {
        env: { ...process.env, AZIZ_HOME: azizHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin.write('sk-ant-oat01-viastdin\n');
    child.stdin.end();
    const code = await new Promise<number>((resolve) => {
      child.on('close', (value) => resolve(value ?? -1));
    });
    expect(`${String(code)} ${Buffer.concat(stderr).toString('utf8')}`).toBe('0 ');

    // Written by the real child process into the real vault on disk.
    const vault = await loadAgentVault(agentPaths(azizHome, 'leo'));
    await expect(vault.get('CLAUDE_OAUTH_TOKEN')).resolves.toBe('sk-ant-oat01-viastdin');
  }, 60_000);
});

describe('aziz status', () => {
  it('lists agents with valid config and stored secret names (never values)', async () => {
    if (!(await createLeo())) return;
    await run([
      'connect',
      'slack',
      'leo',
      '--bot-token',
      'xoxb-test-bot-token',
      '--app-token',
      'xapp-test-app-token',
    ]);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['status']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('leo');
    expect(output).toContain('valide');
    expect(output).toContain('SLACK_BOT_TOKEN');
    expect(output).toContain('SLACK_APP_TOKEN');
    expect(output).not.toContain('xoxb-test-bot-token');
    expect(output).toContain('non demarre');
  });

  it('reports a pidfile whose process is gone as stale, not as running', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');

    // A real, definitely-dead pid: spawn a process, wait for it to exit, then
    // write its pid. (A SIGKILLed host leaves exactly this behind.)
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = await new Promise<number>((resolve) => {
      dead.on('close', () => resolve(dead.pid ?? 0));
    });
    expect(deadPid).toBeGreaterThan(0);
    expect(await processAlive(deadPid)).toBe(false);
    await writeFile(paths.hostPid, `${String(deadPid)}\n`, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['status']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain('arrete (pid perime');
    expect(output).not.toContain(`demarre (pid ${String(deadPid)})`);
  });

  it('reports a live pidfile as started', async () => {
    if (!(await createLeo())) return;
    // This test process is alive by construction.
    await writeFile(agentPaths(azizHome, 'leo').hostPid, `${String(process.pid)}\n`, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['status']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();

    expect(output).toContain(`demarre (pid ${String(process.pid)})`);
  });

  it('reports no agents when none exist yet', async () => {
    await run(['init']);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['status']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('Aucun agent');
  });
});

describe('aziz chat', () => {
  it('rejects an unknown agent', async () => {
    await run(['init']);
    await expect(run(['chat', 'nobody'])).rejects.toThrow(/introuvable/);
  });
});

describe('aziz deploy --local / aziz stop', () => {
  it('refuses deploy without --local', async () => {
    if (!(await createLeo())) return;
    await expect(run(['deploy', 'leo'])).rejects.toThrow(/--local/);
  });

  it('rejects an unknown agent', async () => {
    await run(['init']);
    await expect(run(['deploy', 'nobody', '--local'])).rejects.toThrow(/introuvable/);
  });

  // Phase 6 plan revision 2 §2: two hosts writing the same HMAC-signed
  // journal would corrupt its hash chain, so a second `deploy --local` on an
  // agent whose host is already alive must be refused outright, before any
  // spawn. The pid is this test process itself -- real, genuinely alive,
  // the same trick the "started" status test above uses.
  it('refuses a double-start when the agent already has a live host', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, 'utf8');

    await expect(run(['deploy', 'leo', '--local'])).rejects.toThrow(/deja un hote actif/);
  });

  it('allows deploy --local once the previous host is confirmed dead (stale pidfile)', async () => {
    if (!claudeAvailable()) return;
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');

    const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = await new Promise<number>((resolve) => {
      dead.on('close', () => resolve(dead.pid ?? 0));
    });
    await writeFile(paths.hostPid, `${String(deadPid)}\n`, 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['deploy', 'leo', '--local']);
    logSpy.mockRestore();

    try {
      // Same rule as the lifecycle test below: wait for the `host.started`
      // LINE, not for the journal file to exist.
      const booted = await waitFor(() => fileContains(paths.journal, 'host.started'), 30_000);
      expect(booted, `agent-host never journaled host.started in ${paths.journal}`).toBe(true);
    } finally {
      // This test STARTS a real, detached host and used to leave it running:
      // it kept writing under `agents/leo/state` while `afterEach` recursively
      // removed the home, which is what produced the intermittent `ENOTEMPTY`
      // there. Reaping it here removes the writer instead of tolerating it.
      //
      // The signal goes to the pid `deploy` recorded, NOT through `aziz stop`:
      // `stop`'s behaviour against the pidfile this test deliberately poisoned
      // is the subject of its own tests, and borrowing it here would make this
      // clean-up depend on the very thing another test is pinning down. What
      // is waited on is the real process disappearing.
      const record = JSON.parse(await readFile(paths.deployJson, 'utf8')) as { pid: number };
      try {
        process.kill(record.pid, 'SIGTERM');
      } catch {
        // Already gone: nothing left to reap.
      }
      const reaped = await waitFor(async () => !(await processAlive(record.pid)), 60_000);
      expect(reaped, `the host this test started (pid ${String(record.pid)}) never exited`).toBe(
        true,
      );
    }
    // This test spawns a real detached host, waits for it to journal its boot
    // and then stops it for real: the two waits above are bounded at 30 s
    // each, so vitest's 5 s default was never a budget this test could live
    // inside -- it only ever passed because it used to give up on the host
    // early and leave it running.
  }, 150_000);

  it('reports nothing to stop when no pidfile exists', async () => {
    if (!(await createLeo())) return;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['stop', 'leo']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('rien a arreter');
  });

  it('traite un pidfile illisible comme un verrou orphelin, pas comme une panne', async () => {
    // Le contrat a changé avec `locks.ts` : un verrou dont le contenu n'est ni
    // un entier nu (ancien format) ni un enregistrement JSON ne DÉSIGNE
    // personne. Il n'y a donc rien à signaler et rien à arrêter, exactement
    // comme un pidfile absent — refuser tout `aziz stop` sur cet agent au motif
    // que le fichier est abîmé bloquait l'opérateur sur la seule commande qui
    // aurait pu réparer la situation.
    if (!(await createLeo())) return;
    await writeFile(agentPaths(azizHome, 'leo').hostPid, 'not-a-pid\n', 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['stop', 'leo']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('rien a arreter');
  });

  // Real process lifecycle: spawns the built agent-host and lets it run to
  // completion. Gated on the `claude` binary, whose hidden-flag smoke test
  // the host runs at start-up (no session is created, so this costs nothing).
  //
  // The agent has no Slack tokens, so the host comes up in chat mode against
  // the stdin `deploy` gives it (`/dev/null`): it boots for real — journal,
  // socket, pidfile — reaches EOF at once and shuts down. What is asserted
  // here is that it booted, and that it left NO pidfile behind: `aziz status`
  // and `aziz stop` read that file as ground truth, and a stale one both
  // reports a dead agent as running and points `stop` at a pid the system may
  // since have handed to somebody else.
  it.skipIf(!claudeAvailable())(
    'starts a real detached agent-host, which cleans up its own pidfile on exit',
    async () => {
      if (!(await createLeo())) return;
      const paths = agentPaths(azizHome, 'leo');

      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await run(['deploy', 'leo', '--local']);
      logSpy.mockRestore();

      const record = JSON.parse(await readFile(paths.deployJson, 'utf8')) as {
        agent: string;
        mode: string;
        status: string;
        pid: number;
      };
      expect(record).toMatchObject({ agent: 'leo', mode: 'local', status: 'started' });

      // The journal name is the host's (`audit.ndjson`), and `agentPaths`
      // agrees with it — they used to disagree. What proves the boot is the
      // `host.started` LINE, appended at the very end of `AgentRuntime.start`;
      // the file itself appears several boot events earlier (see
      // `fileContains`), so waiting on the file and then asserting on its
      // content is a race, and it lost regularly under load.
      const booted = await waitFor(() => fileContains(paths.journal, 'host.started'), 30_000);
      expect(
        booted,
        `agent-host never journaled host.started in ${paths.journal}; log:\n${await tail(paths.logFile)}`,
      ).toBe(true);

      // Since AZIZ_IDLE=1 is passed by deployLocal (2026-09-07), a Slack-less
      // host no longer exits on stdin EOF: it runs idle on its heartbeat
      // timer. It must still be alive now, and a real `aziz stop` must
      // terminate it and clean up its pidfile.
      expect(
        await processAlive(record.pid),
        `the idle host (pid ${String(record.pid)}) died before \`aziz stop\` could reach it; log:\n${await tail(paths.logFile)}`,
      ).toBe(true);
      const stopSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await run(['stop', 'leo']);
      stopSpy.mockRestore();
      const exited = await waitFor(async () => !(await processAlive(record.pid)), 60_000);
      expect(exited, `pid ${String(record.pid)} never exited after SIGTERM`).toBe(true);
      // The host unlinks its pidfile on the way out, AFTER the process is
      // gone: bounded poll, and 60 s because on a saturated machine the exit
      // handler is scheduled behind everything else.
      const pidfileGone = await waitFor(async () => !(await pathReadable(paths.hostPid)), 60_000);
      expect(
        pidfileGone,
        `${paths.hostPid} still there after the host exited; deployed pid ${String(record.pid)}, ` +
          `pidfile now ${JSON.stringify(await readFile(paths.hostPid, 'utf8').catch(() => null))}; ` +
          `log:\n${await tail(paths.logFile)}`,
      ).toBe(true);
    },
    150_000,
  );

  // Same host, but with a stdin it can block on, so it stays up long enough
  // to be stopped by a real `aziz stop` (a real SIGTERM to a real process).
  it.skipIf(!claudeAvailable())(
    'stops a running agent-host with SIGTERM and removes its pidfile',
    async () => {
      if (!(await createLeo())) return;
      const paths = agentPaths(azizHome, 'leo');

      const host = spawn(process.execPath, [agentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: paths.root },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      try {
        const started = await waitFor(() => pathReadable(paths.hostPid), 30_000);
        expect(started).toBe(true);
        const pid = (await readLock(paths.hostPid))?.record.pid ?? 0;
        expect(pid).toBe(host.pid);

        const stopSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await run(['stop', 'leo']);
        stopSpy.mockRestore();

        const exited = await waitFor(async () => !(await processAlive(pid)), 15_000);
        expect(exited).toBe(true);
        expect(await pathReadable(paths.hostPid)).toBe(false);
      } finally {
        host.kill('SIGKILL');
      }
    },
    90_000,
  );
});

describe('aziz binary entry point (main.ts, spawned for real)', () => {
  it('exits non-zero and prints the error to stderr on an unknown command', async () => {
    const child = spawn(process.execPath, [cliEntry(), 'this-command-does-not-exist'], {
      env: { ...process.env, AZIZ_HOME: azizHome },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    const code = await new Promise<number>((resolve) => {
      child.on('close', (value) => resolve(value ?? -1));
    });
    expect(code).not.toBe(0);
    expect(Buffer.concat(stderr).toString('utf8')).toContain('unknown command');
  });
});

describe('aziz logs', () => {
  it('reports no log file when the agent has not produced one', async () => {
    if (!(await createLeo())) return;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['logs', 'leo']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('Aucun log');
  });

  it('prints the log file contents when present', async () => {
    if (!(await createLeo())) return;
    const paths = agentPaths(azizHome, 'leo');
    await mkdir(paths.stateDir, { recursive: true });
    await writeFile(paths.logFile, 'ligne de log 1\nligne de log 2\n', 'utf8');

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await run(['logs', 'leo']);
    const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    logSpy.mockRestore();
    expect(output).toContain('ligne de log 1');
    expect(output).toContain('ligne de log 2');
  });
});
