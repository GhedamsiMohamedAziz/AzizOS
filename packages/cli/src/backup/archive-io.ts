/**
 * Reading an archive back: open it (decrypting when needed), find its
 * manifest, and materialise its `home/` tree on disk.
 *
 * Shared by `verify.ts` and `restore.ts` so the two can never disagree about
 * what an archive contains -- a verify that passed on a different reading of
 * the bytes than the restore uses would be worthless.
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

import { decryptAgeBlob } from '@aziz/core';

import { ENCRYPTED_ARCHIVE_EXTENSION } from './create.js';
import { HOME_PREFIX, MANIFEST_ENTRY, type BackupManifest } from './manifest.js';
import { parseTarGz, type TarEntry } from './tar.js';

/** Thrown when an archive is unreadable, or is not an AZIZ backup at all. */
export class ArchiveReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveReadError';
  }
}

/** An archive, opened. */
export interface OpenedArchive {
  manifest: BackupManifest;
  /** Every entry, manifest included. */
  entries: TarEntry[];
  /** `home/`-prefixed entries, keyed by their `$AZIZ_HOME`-relative path. */
  homeFiles: Map<string, TarEntry>;
  encrypted: boolean;
  /** Bytes of the file on disk (after age, when encrypted). */
  bytesOnDisk: number;
}

/** Whether `archivePath` is an age-encrypted archive, by extension. */
export function isEncryptedArchive(archivePath: string): boolean {
  return archivePath.endsWith(ENCRYPTED_ARCHIVE_EXTENSION);
}

/**
 * Open `archivePath`.
 *
 * `identityPath` is required for an encrypted archive and ignored otherwise:
 * the age identity that can open a backup belongs to the operator who chose
 * the recipient, and this code never goes looking for one on its own (an
 * agent's `identity/age.key` is INSIDE the archive, which would be circular).
 */
export async function openArchive(
  archivePath: string,
  identityPath?: string,
): Promise<OpenedArchive> {
  const raw = await readFile(archivePath);
  const encrypted = isEncryptedArchive(archivePath);

  let tarGz = raw;
  if (encrypted) {
    if (identityPath === undefined || identityPath === '') {
      throw new ArchiveReadError(
        `archive chiffree (${ENCRYPTED_ARCHIVE_EXTENSION}) : indiquez --identity <fichier age.key> ` +
          `pour la lire. Sans la cle privee correspondant au --recipient utilise a la creation, ` +
          `elle est definitivement illisible -- c'est le but.`,
      );
    }
    const identity = (await readFile(identityPath, 'utf8')).trim();
    try {
      tarGz = await decryptAgeBlob(raw, identity);
    } catch (error) {
      throw new ArchiveReadError(
        `dechiffrement age impossible avec ${identityPath} : ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let entries: TarEntry[];
  try {
    entries = parseTarGz(tarGz);
  } catch (error) {
    throw new ArchiveReadError(
      `archive illisible : ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const manifestEntry = entries.find((entry) => entry.path === MANIFEST_ENTRY);
  if (manifestEntry === undefined) {
    throw new ArchiveReadError(
      `aucun ${MANIFEST_ENTRY} dans l'archive : ce n'est pas une sauvegarde AZIZ.`,
    );
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(manifestEntry.content.toString('utf8')) as BackupManifest;
  } catch (error) {
    throw new ArchiveReadError(
      `${MANIFEST_ENTRY} illisible : ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const homeFiles = new Map<string, TarEntry>();
  for (const entry of entries) {
    if (entry.path.startsWith(`${HOME_PREFIX}/`)) {
      homeFiles.set(entry.path.slice(HOME_PREFIX.length + 1), entry);
    }
  }

  return { manifest, entries, homeFiles, encrypted, bytesOnDisk: raw.length };
}

/**
 * Write every `home/` entry under `targetDir`, creating directories 0700 and
 * files with the mode the manifest recorded.
 *
 * Every destination is re-resolved against `targetDir` and refused if it
 * escapes: `parseTar` already rejects absolute paths and `..` segments, and
 * this is the second, independent check on the same property -- the one place
 * where a malicious archive could otherwise write anywhere the operator can.
 */
export async function extractHomeTo(archive: OpenedArchive, targetDir: string): Promise<number> {
  const root = resolve(targetDir);
  await mkdir(root, { recursive: true, mode: 0o700 });

  let written = 0;
  for (const [relPath, entry] of archive.homeFiles) {
    const destination = resolve(root, relPath);
    if (destination !== root && !destination.startsWith(root + sep)) {
      throw new ArchiveReadError(`entree d'archive hors de la racine de restauration : ${relPath}`);
    }
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await writeFile(destination, entry.content, { mode: entry.mode });
    await chmod(destination, entry.mode);
    written += 1;
  }
  return written;
}
