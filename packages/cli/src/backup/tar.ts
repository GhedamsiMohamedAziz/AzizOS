/**
 * A minimal, in-process POSIX (ustar) tar writer/reader, gzipped with
 * `node:zlib`.
 *
 * WHY NOT a dependency, and why not the system `tar`:
 *
 *  - `stack.lock.json` pins every dependency this project consumes, and a
 *    backup format is the last place to add a new supply-chain edge: the one
 *    artefact whose whole job is to still be readable in two years must not
 *    depend on a package still being installable in two years.
 *  - Shelling out to `tar` via `execFile` was the other candidate. It was
 *    rejected because BSD tar (macOS, the operator's machine) and GNU tar
 *    (the Linux containers `install.sh` targets) disagree on flags that
 *    matter here (`--transform`/`-s`, `--no-recursion`, how `-C` interacts
 *    with absolute paths), so the code would have had to branch per platform
 *    and the ARCHIVE would have differed per platform too. In-process it is
 *    one implementation, byte-identical everywhere, and the tests can corrupt
 *    an archive at a chosen offset without fighting a subprocess.
 *
 * What is produced is a plain `.tar.gz` any standard `tar -tzf` can list --
 * this module is an implementation detail of `aziz backup`, never a private
 * format the operator would be locked into (ADR-0011).
 *
 * SCOPE: regular files only. Directories are not stored as entries: every
 * directory in `$AZIZ_HOME` is created `0700` on restore regardless of what
 * it was, which is the invariant `ensureAzizHome`/`ensureAgentLayout` already
 * enforce, so recording a directory's mode would only create a way to restore
 * a WEAKER one. Symlinks are not stored either -- nothing in the inventory
 * (`inventory.ts`) is a symlink, and an archive that can materialise one is
 * an archive that can write outside the restore root.
 */

import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Fixed tar block size. Everything is padded up to a multiple of it. */
const BLOCK_SIZE = 512;

/** One regular file, as stored in (or read back from) an archive. */
export interface TarEntry {
  /** Archive-relative path, always POSIX-separated, never absolute, never containing `..`. */
  path: string;
  /** Permission bits only (`0o600`, `0o700`...); the type bits are implied by "regular file". */
  mode: number;
  /** Modification time, seconds since the epoch. */
  mtimeSeconds: number;
  content: Buffer;
}

/** Thrown when an archive cannot be parsed, or carries an entry we refuse to materialise. */
export class TarFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TarFormatError';
  }
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  // ustar numeric fields: `length - 1` octal digits, zero-padded, then NUL.
  const text = value.toString(8).padStart(length - 1, '0');
  buffer.write(`${text}\0`, offset, length, 'ascii');
}

function readString(block: Buffer, offset: number, length: number): string {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString('utf8');
}

function readOctal(block: Buffer, offset: number, length: number): number {
  const text = readString(block, offset, length).trim();
  if (text === '') return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

/**
 * Split `path` into ustar's `prefix`/`name` pair (155 + 100 bytes). Returns
 * `null` when no split fits -- the caller turns that into a clear error
 * rather than silently truncating a path.
 */
function splitUstarPath(path: string): { name: string; prefix: string } | null {
  const bytes = Buffer.byteLength(path, 'utf8');
  if (bytes <= 100) return { name: path, prefix: '' };
  // Split on a `/` such that both halves fit. Prefer the longest prefix.
  for (let i = path.length - 1; i > 0; i -= 1) {
    if (path[i] !== '/') continue;
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  return null;
}

function buildHeader(entry: TarEntry): Buffer {
  const split = splitUstarPath(entry.path);
  if (split === null) {
    throw new TarFormatError(
      `chemin trop long pour le format ustar (255 octets max, en deux morceaux) : ${entry.path}`,
    );
  }

  const header = Buffer.alloc(BLOCK_SIZE);
  header.write(split.name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, entry.mode & 0o7777);
  writeOctal(header, 108, 8, 0); // uid: never restored, never trusted
  writeOctal(header, 116, 8, 0); // gid: idem
  writeOctal(header, 124, 12, entry.content.length);
  writeOctal(header, 136, 12, entry.mtimeSeconds);
  header.write('        ', 148, 8, 'ascii'); // checksum placeholder: eight spaces
  header.write('0', 156, 1, 'ascii'); // typeflag: regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(split.prefix, 345, 155, 'utf8');

  let checksum = 0;
  for (const byte of header) checksum += byte;
  // The checksum field itself is six octal digits, NUL, then a space.
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function padding(size: number): number {
  const remainder = size % BLOCK_SIZE;
  return remainder === 0 ? 0 : BLOCK_SIZE - remainder;
}

/**
 * Build an uncompressed tar stream from `entries`, in the order given.
 *
 * Ordering is the caller's (`create.ts` sorts by path), which makes the
 * archive deterministic for a given home and a given set of file contents --
 * useful when comparing two backups by hand.
 */
export function buildTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(buildHeader(entry));
    parts.push(entry.content);
    const pad = padding(entry.content.length);
    if (pad > 0) parts.push(Buffer.alloc(pad));
  }
  // Two zero blocks mark end-of-archive, per POSIX.
  parts.push(Buffer.alloc(BLOCK_SIZE * 2));
  return Buffer.concat(parts);
}

/**
 * Parse an uncompressed tar stream.
 *
 * Refuses absolute paths and any path with a `..` segment: this parser feeds
 * `aziz backup restore`, which resolves every entry against a restore root,
 * and an archive must never be able to steer a write out of it.
 */
export function parseTar(buffer: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + BLOCK_SIZE <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK_SIZE);
    if (header.every((byte) => byte === 0)) break; // end-of-archive

    const stored = readOctal(header, 148, 8);
    let computed = 0;
    for (let i = 0; i < BLOCK_SIZE; i += 1) {
      computed += i >= 148 && i < 156 ? 0x20 : (header[i] as number);
    }
    if (computed !== stored) {
      throw new TarFormatError(
        `en-tete tar corrompu a l'octet ${String(offset)} (somme de controle ${String(computed)} != ${String(stored)})`,
      );
    }

    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const path = prefix === '' ? name : `${prefix}/${name}`;
    const size = readOctal(header, 124, 12);
    const typeflag = readString(header, 156, 1);

    offset += BLOCK_SIZE;
    const content = buffer.subarray(offset, offset + size);
    if (content.length < size) {
      throw new TarFormatError(`archive tronquee : ${path} annonce ${String(size)} octets`);
    }
    offset += size + padding(size);

    // '0' and '\0' both mean "regular file" (the latter is the historic
    // pre-ustar encoding). Everything else -- directory entries included --
    // is skipped: restore recreates directories itself.
    if (typeflag !== '0' && typeflag !== '') continue;

    if (path.startsWith('/') || path.split('/').includes('..')) {
      throw new TarFormatError(`chemin refuse dans l'archive (sortie de la racine) : ${path}`);
    }

    entries.push({
      path,
      mode: readOctal(header, 100, 8) & 0o7777,
      mtimeSeconds: readOctal(header, 136, 12),
      content: Buffer.from(content),
    });
  }
  return entries;
}

/** `buildTar` + gzip. Level 9: a backup is written once and kept for months. */
export function buildTarGz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(buildTar(entries), { level: 9 });
}

/** gunzip + {@link parseTar}. */
export function parseTarGz(buffer: Buffer): TarEntry[] {
  return parseTar(gunzipSync(buffer));
}

/** Hex sha256 of `data` -- the digest every manifest entry and every verify pass uses. */
export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}
