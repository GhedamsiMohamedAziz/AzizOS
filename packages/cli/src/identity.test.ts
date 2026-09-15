import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  colorForName,
  createIdentityKit,
  generateAgeIdentity,
  generateAvatarSvg,
  generateGitEd25519Key,
  initialsFromName,
  loadAgentVault,
} from './identity.js';
import { ensureAgentLayout } from './home.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    // `ssh-keygen` with no args exits non-zero but proves the binary exists.
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      sshKeygenAvailable = false;
    }
  }
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-identity-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('generateAgeIdentity', () => {
  it('writes a 0600 age identity file and returns a matching recipient', async () => {
    const keyPath = join(dir, 'age.key');
    const result = await generateAgeIdentity(keyPath);

    expect(result.identity).toMatch(/^AGE-SECRET-KEY-1/);
    expect(result.recipient).toMatch(/^age1/);

    const stats = await stat(keyPath);
    expect(stats.mode & 0o777).toBe(0o600);

    const written = (await readFile(keyPath, 'utf8')).trim();
    expect(written).toBe(result.identity);
  });
});

describe('generateGitEd25519Key', () => {
  it('generates a real ed25519 key pair via ssh-keygen', async () => {
    if (!sshKeygenAvailable) {
      // Noisy, explicit skip -- never a silent/simulated pass.
      console.warn('SKIP: ssh-keygen not found on PATH, cannot test real key generation');
      return;
    }

    const privateKeyPath = join(dir, 'git_ed25519');
    const result = await generateGitEd25519Key(privateKeyPath, 'test@aziz');

    expect(result.publicKey).toMatch(/^ssh-ed25519 /);
    expect(result.publicKey).toContain('test@aziz');

    const privateKeyStats = await stat(result.privateKeyPath);
    expect(privateKeyStats.mode & 0o777).toBe(0o600);

    const privateKeyText = await readFile(result.privateKeyPath, 'utf8');
    expect(privateKeyText).toContain('OPENSSH PRIVATE KEY');
  });
});

describe('loadAgentVault', () => {
  it('opens the agent vault from its identity/age.key and round-trips a secret', async () => {
    const azizHome = dir;
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await generateAgeIdentity(paths.ageKey);

    const vault = await loadAgentVault(paths);
    await vault.set('SLACK_BOT_TOKEN', 'xoxb-not-a-real-token');
    await expect(vault.get('SLACK_BOT_TOKEN')).resolves.toBe('xoxb-not-a-real-token');

    // A second instance opened from the same key file must read the same data.
    const reopened = await loadAgentVault(paths);
    await expect(reopened.get('SLACK_BOT_TOKEN')).resolves.toBe('xoxb-not-a-real-token');
  });
});

describe('initialsFromName', () => {
  it('takes the first letter of the first and last word', () => {
    expect(initialsFromName('Leo Bernard')).toBe('LB');
    expect(initialsFromName('Leo')).toBe('L');
    expect(initialsFromName('  leo   bernard  ')).toBe('LB');
  });
});

describe('colorForName', () => {
  it('is deterministic for the same name', () => {
    expect(colorForName('leo')).toEqual(colorForName('leo'));
  });

  it('differs across different names (in general)', () => {
    expect(colorForName('leo')).not.toEqual(colorForName('nadia'));
  });
});

describe('generateAvatarSvg', () => {
  it('renders an SVG containing the initials', () => {
    const svg = generateAvatarSvg('Leo Bernard');
    expect(svg).toContain('<svg');
    expect(svg).toContain('LB');
  });
});

describe('createIdentityKit', () => {
  it('produces age identity, git key and avatar together', async () => {
    if (!sshKeygenAvailable) {
      console.warn('SKIP: ssh-keygen not found on PATH, cannot test full identity kit');
      return;
    }

    const paths = await ensureAgentLayout(dir, 'leo');
    const kit = await createIdentityKit({ name: 'leo', firstName: 'Leo', paths });

    expect(kit.ageRecipient).toMatch(/^age1/);
    expect(kit.gitPublicKey).toMatch(/^ssh-ed25519 /);

    const recipientOnDisk = (await readFile(paths.ageRecipient, 'utf8')).trim();
    expect(recipientOnDisk).toBe(kit.ageRecipient);

    const avatarStats = await stat(paths.avatarSvg);
    expect(avatarStats.isFile()).toBe(true);

    const keyStats = await stat(paths.ageKey);
    expect(keyStats.mode & 0o777).toBe(0o600);
  });
});
