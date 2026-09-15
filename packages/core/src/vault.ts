/**
 * Age-encrypted file vault (phase 0).
 *
 * A single `.age` file holds a JSON object of key/value secrets, encrypted
 * to the agent's identity and, when provided, to an operator recovery
 * recipient as well. Writes are atomic (temp file in the same directory,
 * `chmod 0600`, rename) and serialized through an in-process mutex so
 * concurrent `set`/`delete` calls never corrupt the store.
 */

import { randomBytes } from 'node:crypto';
import { chmod, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Decrypter, Encrypter, generateIdentity, identityToRecipient } from 'age-encryption';

import type { Vault } from './interfaces.js';

/** Thrown by {@link AgeFileVault.get} when the requested key is absent. */
export class VaultKeyNotFoundError extends Error {
  constructor(key: string) {
    super(`vault key not found: ${key}`);
    this.name = 'VaultKeyNotFoundError';
  }
}

/** Options for {@link AgeFileVault.create}. */
export interface AgeFileVaultOptions {
  /** Path to the single `.age` file backing this vault. */
  filePath: string;
  /** The agent's age identity (`AGE-SECRET-KEY-1...`), used to encrypt and decrypt. */
  identity: string;
  /** Optional operator recovery recipient (`age1...`); if set, every write is also encrypted to it. */
  recoveryRecipient?: string;
}

type SecretStore = Record<string, string>;

/**
 * File-backed {@link Vault} implementation using `age-encryption`.
 *
 * Secrets are stored as a single JSON document, encrypted to the agent's
 * identity and (optionally) a recovery recipient, so an operator holding
 * only the recovery identity can still decrypt the vault.
 *
 * Concurrency note: the in-process mutex ({@link withLock}) only serializes
 * writers within this single process. It provides no protection against a
 * second process (or a second instance of this class in another process
 * pointed at the same file) writing concurrently — that can corrupt the
 * store. Phase 0 supports exactly one writing process per vault file;
 * multi-process safety is deferred to phase 2 (SQLite-backed storage).
 */
export class AgeFileVault implements Vault {
  private readonly filePath: string;
  private identity: string;
  private recoveryRecipient: string | undefined;
  private mutex: Promise<void> = Promise.resolve();

  private constructor(options: AgeFileVaultOptions) {
    this.filePath = options.filePath;
    this.identity = options.identity;
    this.recoveryRecipient = options.recoveryRecipient;
  }

  /** Create a vault bound to `filePath`, encrypting/decrypting with `identity`. */
  static create(options: AgeFileVaultOptions): AgeFileVault {
    return new AgeFileVault(options);
  }

  /** Generate a fresh age identity/recipient pair (e.g. for a new agent or a recovery key). */
  static async generateIdentity(): Promise<{ identity: string; recipient: string }> {
    const identity = await generateIdentity();
    const recipient = await identityToRecipient(identity);
    return { identity, recipient };
  }

  async set(key: string, value: string): Promise<void> {
    await this.withLock(async () => {
      const store = await this.readStore();
      store[key] = value;
      await this.writeStore(store);
    });
  }

  async get(key: string): Promise<string> {
    const store = await this.readStore();
    if (!(key in store)) {
      throw new VaultKeyNotFoundError(key);
    }
    return store[key] as string;
  }

  async has(key: string): Promise<boolean> {
    const store = await this.readStore();
    return key in store;
  }

  async delete(key: string): Promise<void> {
    await this.withLock(async () => {
      const store = await this.readStore();
      delete store[key];
      await this.writeStore(store);
    });
  }

  async list(): Promise<string[]> {
    const store = await this.readStore();
    return Object.keys(store);
  }

  /**
   * Re-encrypt the whole store under a new identity (and optionally a new
   * recovery recipient). The new identity/recipient are only committed to
   * this instance after the re-encrypted store has been written
   * successfully — if the write fails, this instance keeps decrypting with
   * the old identity rather than being left unable to read the (unchanged)
   * file on disk.
   */
  async rotate(newIdentity: string, newRecoveryRecipient?: string): Promise<void> {
    await this.withLock(async () => {
      const store = await this.readStore();
      await this.writeStore(store, newIdentity, newRecoveryRecipient);
      this.identity = newIdentity;
      this.recoveryRecipient = newRecoveryRecipient;
    });
  }

  /** Serialize concurrent mutations through a single in-process chain. */
  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutex.then(fn, fn);
    this.mutex = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readStore(): Promise<SecretStore> {
    let ciphertext: Buffer;
    try {
      ciphertext = await readFile(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {};
      }
      throw err;
    }
    const decrypter = new Decrypter();
    decrypter.addIdentity(this.identity);
    const plaintext = await decrypter.decrypt(new Uint8Array(ciphertext), 'text');
    return JSON.parse(plaintext) as SecretStore;
  }

  private async writeStore(
    store: SecretStore,
    identity: string = this.identity,
    recoveryRecipient: string | undefined = this.recoveryRecipient,
  ): Promise<void> {
    const recipient = await identityToRecipient(identity);
    const encrypter = new Encrypter();
    encrypter.addRecipient(recipient);
    if (recoveryRecipient !== undefined) {
      encrypter.addRecipient(recoveryRecipient);
    }
    const ciphertext = await encrypter.encrypt(JSON.stringify(store));
    await this.atomicWrite(Buffer.from(ciphertext));
  }

  /** Write `data` to a random temp file in the same directory, chmod 0600, then rename over `filePath`. */
  private async atomicWrite(data: Buffer): Promise<void> {
    const dir = dirname(this.filePath);
    const tmpPath = join(dir, `.${randomBytes(8).toString('hex')}.tmp`);
    const handle = await open(tmpPath, 'w', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmpPath, 0o600);
    try {
      await rename(tmpPath, this.filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}
