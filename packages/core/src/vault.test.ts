import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgeFileVault, VaultKeyNotFoundError } from './vault.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-vault-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('AgeFileVault', () => {
  it('sets, gets, checks presence, lists and deletes real secrets', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });

    await expect(vault.has('SLACK_TOKEN')).resolves.toBe(false);

    await vault.set('SLACK_TOKEN', 'xoxb-not-a-real-token-value');
    await vault.set('GITHUB_TOKEN', 'a-github-token');

    await expect(vault.get('SLACK_TOKEN')).resolves.toBe('xoxb-not-a-real-token-value');
    await expect(vault.has('SLACK_TOKEN')).resolves.toBe(true);
    await expect(vault.list()).resolves.toEqual(
      expect.arrayContaining(['SLACK_TOKEN', 'GITHUB_TOKEN']),
    );

    await vault.delete('GITHUB_TOKEN');
    await expect(vault.list()).resolves.toEqual(['SLACK_TOKEN']);
    await expect(vault.has('GITHUB_TOKEN')).resolves.toBe(false);
  });

  it('persists across instances (a new instance re-reads the file)', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');

    const vault1 = AgeFileVault.create({ filePath, identity });
    await vault1.set('KEY', 'value-1');

    const vault2 = AgeFileVault.create({ filePath, identity });
    await expect(vault2.get('KEY')).resolves.toBe('value-1');
  });

  it('throws a typed error for a missing key', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });

    await expect(vault.get('MISSING')).rejects.toBeInstanceOf(VaultKeyNotFoundError);
  });

  it('never returns values from list()', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
    await vault.set('KEY', 'super-secret-value');

    const keys = await vault.list();
    expect(keys).toEqual(['KEY']);
    expect(JSON.stringify(keys)).not.toContain('super-secret-value');
  });

  it('writes the vault file with mode 0600', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');
    const vault = AgeFileVault.create({ filePath, identity });
    await vault.set('KEY', 'value');

    const st = await stat(filePath);
    expect(st.mode & 0o777).toBe(0o600);
  });

  it('is decryptable with only the recovery identity', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const recovery = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');

    const vault = AgeFileVault.create({
      filePath,
      identity,
      recoveryRecipient: recovery.recipient,
    });
    await vault.set('KEY', 'value-for-recovery');

    const recoveryVault = AgeFileVault.create({ filePath, identity: recovery.identity });
    await expect(recoveryVault.get('KEY')).resolves.toBe('value-for-recovery');
  });

  it('rotates to a new identity, re-encrypting the whole store', async () => {
    const { identity: oldIdentity } = await AgeFileVault.generateIdentity();
    const { identity: newIdentity, recipient: newRecipient } =
      await AgeFileVault.generateIdentity();
    const recovery = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');

    const vault = AgeFileVault.create({ filePath, identity: oldIdentity });
    await vault.set('A', '1');
    await vault.set('B', '2');

    await vault.rotate(newIdentity, recovery.recipient);
    await expect(vault.get('A')).resolves.toBe('1');
    await expect(vault.get('B')).resolves.toBe('2');

    // The old identity can no longer decrypt the rotated store.
    const oldVaultView = AgeFileVault.create({ filePath, identity: oldIdentity });
    await expect(oldVaultView.get('A')).rejects.toThrow();

    // A fresh instance using the new identity reads the rotated store fine.
    const rotatedView = AgeFileVault.create({ filePath, identity: newIdentity });
    await expect(rotatedView.get('B')).resolves.toBe('2');

    // The new recovery identity can also decrypt it.
    const recoveryView = AgeFileVault.create({ filePath, identity: recovery.identity });
    await expect(recoveryView.get('A')).resolves.toBe('1');

    void newRecipient; // recipient is derived internally by rotate(); asserted via decryption above.
  });

  it('keeps the old identity usable when rotate fails to write the new store', async () => {
    const { identity: oldIdentity } = await AgeFileVault.generateIdentity();
    const { identity: newIdentity } = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');

    const vault = AgeFileVault.create({ filePath, identity: oldIdentity });
    await vault.set('A', '1');

    // Make the containing directory non-writable so the atomic rewrite
    // rotate() performs (temp file + rename) fails partway through.
    await chmod(dir, 0o500);
    try {
      await expect(vault.rotate(newIdentity)).rejects.toThrow();
    } finally {
      await chmod(dir, 0o700);
    }

    // The instance must still decrypt with the OLD identity: rotate()
    // never committed the new identity since the write failed, and the
    // file on disk is unchanged.
    await expect(vault.get('A')).resolves.toBe('1');

    const oldView = AgeFileVault.create({ filePath, identity: oldIdentity });
    await expect(oldView.get('A')).resolves.toBe('1');
  });

  it('serializes concurrent writes without corrupting the store', async () => {
    const { identity } = await AgeFileVault.generateIdentity();
    const filePath = join(dir, 'secrets.age');
    const vault = AgeFileVault.create({ filePath, identity });

    await Promise.all(Array.from({ length: 10 }, (_, i) => vault.set(`KEY_${i}`, `value-${i}`)));

    const keys = await vault.list();
    expect(new Set(keys).size).toBe(10);
    for (let i = 0; i < 10; i++) {
      await expect(vault.get(`KEY_${i}`)).resolves.toBe(`value-${i}`);
    }

    // The file on disk must still be valid, decryptable ciphertext.
    const raw = await readFile(filePath);
    expect(raw.byteLength).toBeGreaterThan(0);
  });
});
