/**
 * Age encryption of an arbitrary BLOB, as opposed to {@link AgeFileVault}'s
 * key/value store.
 *
 * `aziz backup create --encrypt --recipient age1...` needs exactly this and
 * nothing else: take a finished `.tar.gz` in memory, wrap it for one public
 * recipient, hand back the ciphertext. It lives here, beside the vault,
 * because `age-encryption` is pinned in `stack.lock.json` for this package
 * and adding a second age surface anywhere else would mean a second place to
 * keep correct.
 *
 * The counterpart (`decryptAgeBlob`) exists so `aziz backup verify` and
 * `aziz backup restore` can read an encrypted archive back when the operator
 * supplies the matching identity -- never automatically, and never from a key
 * this repository generated: the recipient is chosen by the human who owns
 * the recovery key.
 */

import { Decrypter, Encrypter } from 'age-encryption';

/** Encrypt `data` to a single age recipient (`age1...`). */
export async function encryptAgeBlob(data: Buffer, recipient: string): Promise<Buffer> {
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  return Buffer.from(await encrypter.encrypt(new Uint8Array(data)));
}

/** Decrypt an age blob with one age identity (`AGE-SECRET-KEY-1...`). */
export async function decryptAgeBlob(data: Buffer, identity: string): Promise<Buffer> {
  const decrypter = new Decrypter();
  decrypter.addIdentity(identity);
  return Buffer.from(await decrypter.decrypt(new Uint8Array(data), 'uint8array'));
}

/**
 * Whether `value` looks like an age public recipient. Deliberately shallow:
 * the real validation is `age-encryption`'s own, which throws on a malformed
 * recipient; this exists so `aziz backup create` can refuse an obvious typo
 * BEFORE it spends minutes building an archive it then cannot encrypt.
 */
export function looksLikeAgeRecipient(value: string): boolean {
  return /^age1[0-9a-z]{20,}$/.test(value.trim());
}
