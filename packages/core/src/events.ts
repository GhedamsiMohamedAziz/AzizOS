/**
 * Append-only, hash-chained + HMAC-signed audit journal (phase 0).
 *
 * Storage is a single NDJSON file (`filePath`), opened with the `'a'`
 * (`O_APPEND`) flag and `fsync`'d after every append. Each line carries the
 * public {@link AuditEvent} fields plus a storage-only `hmac` field keyed by
 * `hmacKey` (in practice derived from the vault): the hash chain alone
 * detects data tampering, the HMAC additionally detects a "rewrite attack"
 * where an attacker who can edit the file recomputes a consistent chain but
 * does not hold the HMAC key.
 *
 * The chain head (`{ seq, hash }` of the last entry) is mirrored, atomically,
 * to a sibling `<filePath>.head` file so a truncated or rewritten journal can
 * be detected on the next start/verify. On startup, a trailing line that
 * isn't valid JSON (a torn write) is truncated off and a `journal.recovered`
 * event is appended to record the recovery.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { AuditEvent, EventJournal } from './interfaces.js';

const ZERO_HASH = '0'.repeat(64);

/**
 * Longest serialised event accepted (threat model B10).
 *
 * `append` verified integrity and screened for secrets, but never for SIZE:
 * one caller passing a whole file as `data` wrote a line nothing would ever
 * split again — and, before threshold rotation existed, poisoned the file for
 * good. 64 KiB is two orders of magnitude above the largest event the product
 * actually writes (a redacted approval preview caps at 500 characters), so
 * hitting it means a caller is journaling something it should be summarising.
 */
export const MAX_EVENT_BYTES = 64 * 1024;

/**
 * Size at which the journal rotates ITSELF (threat model H11).
 *
 * Rotation used to be exclusively manual (`aziz journal rotate`), so a
 * `$AZIZ_HOME` left running for months grew a file the event bus re-read in
 * full every tick. The threshold is deliberately generous — a healthy agent
 * writes a few MB a month — because rotation is a safety net against
 * unbounded growth, not a retention policy.
 */
export const JOURNAL_ROTATE_BYTES = 64 * 1024 * 1024;

/** Most bytes {@link FileEventJournal.readSince} consumes in one call. */
const DEFAULT_TAIL_CHUNK_BYTES = 4 * 1024 * 1024;

/** Thrown by {@link FileEventJournal.append} when the event exceeds {@link MAX_EVENT_BYTES}. */
export class EventTooLargeError extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super(
      `refusing to append event: ${String(bytes)} bytes exceeds the ${String(MAX_EVENT_BYTES)}-byte limit`,
    );
    this.name = 'EventTooLargeError';
    this.bytes = bytes;
  }
}

/** Thrown by {@link FileEventJournal.append} when `data` appears to contain secret material. */
export class SecretMaterialError extends Error {
  constructor() {
    super('refusing to append event: data appears to contain secret material');
    this.name = 'SecretMaterialError';
  }
}

/**
 * Thrown by {@link FileEventJournal.append} when the persisted `.head` file
 * does not match the last entry actually present on disk (a complete entry
 * was truncated away, or the journal was rewritten). The journal refuses
 * further appends while this is unresolved so the evidence of the incident
 * is never silently overwritten.
 */
export class JournalIntegrityError extends Error {
  readonly brokenAtSeq: number;
  constructor(brokenAtSeq: number) {
    super(
      `refusing to append: journal integrity check failed at seq ${brokenAtSeq} (truncated or rewritten journal)`,
    );
    this.name = 'JournalIntegrityError';
    this.brokenAtSeq = brokenAtSeq;
  }
}

const SECRET_PATTERNS: RegExp[] = [
  /xox[baprs]-/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /AGE-SECRET-KEY-1/,
  /ghp_/,
  /github_pat_/,
  // Anthropic credentials. The subscription OAuth token (`sk-ant-oat01-…`) is
  // the one this project actually handles -- it is what `claude auth` stores
  // and what a misconfigured child could echo -- but the prefix is matched
  // loosely so an API key (`sk-ant-api03-…`) is caught by the same rule.
  /sk-ant-[a-z0-9]{3,}-/i,
];

/**
 * True when `text` looks like it carries secret material.
 *
 * The same patterns that stop a journal append ({@link SecretMaterialError})
 * applied to a FREE-FORM LINE rather than to an event payload. The agent
 * console (`state/console/<sessionId>.ndjson` and `state/host.log`) streams raw
 * process output to an operator's browser, and that output is not structured:
 * there is no key to redact by name the way `inputPreview` does, only a line
 * that either looks like a credential or does not. A line this answers `true`
 * for is replaced wholesale by the reader, never shown and never stored.
 *
 * Deliberately shared with the journal rather than re-listed: two copies of a
 * secret pattern list is one copy that will be forgotten the next time a
 * provider invents a prefix.
 */
export function looksLikeSecretMaterial(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * The same secret shapes as {@link SECRET_PATTERNS}, extended to the whole
 * credential rather than its prefix, so a match can be REPLACED and not merely
 * detected.
 */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /xox[baprs]-[A-Za-z0-9-]+/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /AGE-SECRET-KEY-1[A-Z0-9]*/g,
  /ghp_[A-Za-z0-9]+/g,
  /github_pat_[A-Za-z0-9_]+/g,
  // Slack app-level tokens (Socket Mode) are `xapp-`, not `xox*-`.
  /xapp-[A-Za-z0-9-]+/g,
  // Anthropic API keys, should one ever be pasted despite the subscription-only rule.
  /sk-ant-[A-Za-z0-9_-]+/g,
  // Credentials embedded in a URL (`https://user:secret@host/...`).
  /:\/\/[^\s/@:]+:[^\s/@]+@/g,
];

/**
 * Mask credential-shaped runs in free text.
 *
 * For EPHEMERAL human-facing previews (threat model H5): an approval must show
 * a human the body of the mail they are about to authorize, and that body is
 * written by a model that may just have read a token. The preview never enters
 * the journal — {@link FileEventJournal.append} would refuse it outright — so
 * this is not the journal's guard but the screen's: what a human sees in a
 * Slack DM or a dashboard card is not a place to paste a live credential
 * either.
 *
 * Detection, not decryption: it masks what LOOKS like a known credential
 * shape. An unrecognised secret still gets through, which is exactly why the
 * preview stays out of the audit trail rather than being trusted as clean.
 */
export function redactSecretMaterial(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, '***');
  }
  return out;
}

/** Options for {@link FileEventJournal.create}. */
export interface FileEventJournalOptions {
  /** Path to the NDJSON journal file. */
  filePath: string;
  /** Key used to compute the per-entry HMAC-SHA256, e.g. drawn from the vault. */
  hmacKey: Buffer;
  /**
   * Size at which the journal archives itself and starts a new chain
   * (threat model H11). Defaults to {@link JOURNAL_ROTATE_BYTES}.
   *
   * It is a real setting rather than a test seam: a deployment writing far
   * more (or far less) than the fleet default has a legitimate reason to move
   * the threshold, and a test crossing it can then do so with a REAL journal
   * of a few hundred kilobytes instead of sixty-four megabytes.
   */
  rotateBytes?: number | undefined;
}

interface StoredLine {
  seq: number;
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
  hmac: string;
}

interface HeadFile {
  seq: number;
  hash: string;
}

/** Recursively sort object keys so serialization is deterministic. */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const input = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      sorted[key] = canonicalize(input[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function computeHash(entry: {
  seq: number;
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
  prevHash: string;
}): string {
  return createHash('sha256').update(canonicalStringify(entry)).digest('hex');
}

function computeHmac(
  hmacKey: Buffer,
  entry: {
    seq: number;
    ts: string;
    agent: string;
    type: string;
    data: Record<string, unknown>;
    prevHash: string;
    hash: string;
  },
): string {
  return createHmac('sha256', hmacKey).update(canonicalStringify(entry)).digest('hex');
}

function containsSecretMaterial(data: Record<string, unknown>): boolean {
  return looksLikeSecretMaterial(JSON.stringify(data));
}

/** Constant-time comparison of two hex-encoded digests (guards against a length leak). */
function hexDigestsEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * File-backed {@link EventJournal} implementation: hash-chained NDJSON with per-entry HMAC.
 *
 * Concurrency note: the in-process mutex ({@link withLock}) only serializes
 * writers within this single process. It provides no protection against a
 * second process (or a second instance of this class in another process
 * pointed at the same file) appending concurrently — that can corrupt the
 * chain. Phase 0 supports exactly one writing process per journal file;
 * multi-process safety is deferred to phase 2 (SQLite-backed storage).
 */
export class FileEventJournal implements EventJournal {
  private readonly filePath: string;
  private readonly headPath: string;
  private readonly hmacKey: Buffer;
  private readonly rotateBytes: number;
  private mutex: Promise<void> = Promise.resolve();
  private readonly ready: Promise<void>;

  private lastSeq = 0;
  private lastHash = ZERO_HASH;
  /**
   * Bytes currently in {@link filePath}, tracked rather than `stat`ed on every
   * append: the whole point of threshold rotation is that it costs nothing on
   * the hot path. Seeded at {@link init} from the real file size, so a
   * restart does not forget how big the journal already is.
   */
  private fileBytes = 0;
  private recordedHead: HeadFile | undefined;
  /** Set at init when the persisted head doesn't match the last entry on disk; blocks append(). */
  private integrityBrokenAtSeq: number | undefined;

  private constructor(options: FileEventJournalOptions) {
    this.filePath = options.filePath;
    this.headPath = `${options.filePath}.head`;
    this.hmacKey = options.hmacKey;
    this.rotateBytes =
      options.rotateBytes !== undefined && options.rotateBytes > 0
        ? options.rotateBytes
        : JOURNAL_ROTATE_BYTES;
    this.ready = this.init();
  }

  static create(options: FileEventJournalOptions): FileEventJournal {
    return new FileEventJournal(options);
  }

  async append(event: Omit<AuditEvent, 'seq' | 'prevHash' | 'hash'>): Promise<AuditEvent> {
    await this.ready;
    if (this.integrityBrokenAtSeq !== undefined) {
      throw new JournalIntegrityError(this.integrityBrokenAtSeq);
    }
    if (containsSecretMaterial(event.data)) {
      throw new SecretMaterialError();
    }
    const bytes = Buffer.byteLength(JSON.stringify(event.data ?? {}), 'utf8');
    if (bytes > MAX_EVENT_BYTES) {
      throw new EventTooLargeError(bytes);
    }
    return this.withLock(() => this.appendUnlocked(event));
  }

  async read(options?: {
    fromSeq?: number;
    limit?: number;
    agent?: string;
    type?: string;
  }): Promise<AuditEvent[]> {
    await this.ready;
    const lines = await this.readAllLines();
    let events = lines.map((line) => FileEventJournal.toAuditEvent(line));
    if (options?.fromSeq !== undefined) {
      const fromSeq = options.fromSeq;
      events = events.filter((event) => event.seq >= fromSeq);
    }
    if (options?.agent !== undefined) {
      const agent = options.agent;
      events = events.filter((event) => event.agent === agent);
    }
    if (options?.type !== undefined) {
      const type = options.type;
      events = events.filter((event) => event.type === type);
    }
    if (options?.limit !== undefined) {
      events = events.slice(0, options.limit);
    }
    return events;
  }

  /**
   * The last `limit` events, oldest first, read without parsing the whole
   * file: reads growing chunks from the END of the journal (64 KiB, then
   * 256 KiB, then 1 MiB, ...) until either enough complete lines have been
   * seen or the start of the file is reached, discarding a possibly-partial
   * first line from every chunk that didn't start at offset 0.
   */
  async readTail(limit: number): Promise<AuditEvent[]> {
    await this.ready;
    if (limit <= 0) return [];
    const lines = await this.readTailLines(limit);
    return lines.map((line) => FileEventJournal.toAuditEvent(line));
  }

  private async readTailLines(limit: number): Promise<StoredLine[]> {
    const handle = await open(this.filePath, 'r').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (handle === null) return [];
    try {
      const { size } = await handle.stat();
      if (size === 0) return [];

      let chunkSize = Math.min(size, 64 * 1024);
      for (;;) {
        const start = Math.max(0, size - chunkSize);
        const buffer = Buffer.alloc(size - start);
        await handle.read(buffer, 0, buffer.length, start);
        const rawLines = buffer
          .toString('utf8')
          .split('\n')
          .filter((line) => line.length > 0);
        // A chunk that doesn't start at offset 0 may begin mid-line: that
        // first fragment is discarded, never parsed as a complete entry.
        const completeLines = start === 0 ? rawLines : rawLines.slice(1);

        if (start === 0 || completeLines.length >= limit) {
          return completeLines.slice(-limit).map((line) => JSON.parse(line) as StoredLine);
        }
        chunkSize = Math.min(size, chunkSize * 4);
      }
    } finally {
      await handle.close();
    }
  }

  async verify(): Promise<number | null> {
    await this.ready;
    const lines = await this.readAllLines();
    let expectedPrev = ZERO_HASH;
    for (const line of lines) {
      if (line.prevHash !== expectedPrev) {
        return line.seq;
      }
      const expectedHash = computeHash({
        seq: line.seq,
        ts: line.ts,
        agent: line.agent,
        type: line.type,
        data: line.data,
        prevHash: line.prevHash,
      });
      if (expectedHash !== line.hash) {
        return line.seq;
      }
      const expectedHmac = computeHmac(this.hmacKey, {
        seq: line.seq,
        ts: line.ts,
        agent: line.agent,
        type: line.type,
        data: line.data,
        prevHash: line.prevHash,
        hash: line.hash,
      });
      if (!hexDigestsEqual(expectedHmac, line.hmac)) {
        return line.seq;
      }
      expectedPrev = line.hash;
    }
    // Per-line checks above passed. Fall back to the truncation/rewrite
    // check made once at init() — computed from the on-disk state at
    // startup rather than re-read here, since a later append() (blocked
    // while this is set) must never be able to make this check disappear
    // by re-syncing the head file to a new, consistent-looking tail.
    if (this.integrityBrokenAtSeq !== undefined) {
      return this.integrityBrokenAtSeq;
    }
    return null;
  }

  private async appendUnlocked(
    event: Omit<AuditEvent, 'seq' | 'prevHash' | 'hash'>,
  ): Promise<AuditEvent> {
    // Threshold rotation happens BEFORE the sequence and the previous hash
    // are read, so the caller's event belongs entirely to whichever chain it
    // ends up in — never half to the archived one. Both run under the same
    // mutex `append` already holds.
    await this.rotateIfOversized(event.agent);
    const seq = this.lastSeq + 1;
    const prevHash = this.lastHash;
    const base = {
      seq,
      ts: event.ts,
      agent: event.agent,
      type: event.type,
      data: event.data,
      prevHash,
    };
    const hash = computeHash(base);
    const hmac = computeHmac(this.hmacKey, { ...base, hash });
    const line: StoredLine = { ...base, hash, hmac };

    await this.appendLine(line);
    await this.writeHead({ seq, hash });

    this.lastSeq = seq;
    this.lastHash = hash;
    this.recordedHead = { seq, hash };

    return FileEventJournal.toAuditEvent(line);
  }

  /**
   * Read forward from a BYTE offset, without loading the whole file (threat
   * model H11).
   *
   * `read({ fromSeq })` reads and parses every line on disk and then discards
   * the ones before the cursor — which is why the supervisor's event bus was
   * re-reading hundreds of megabytes every thirty seconds on a
   * `$AZIZ_HOME` a few months old. A byte offset makes the cost proportional
   * to what is NEW, which is what a tail actually is.
   *
   * Three cases the caller does not have to handle:
   *
   * - a file SHORTER than the offset means the journal rotated (or was
   *   replaced) under the reader: reading restarts at 0, so the fresh chain
   *   is picked up rather than silently skipped for ever;
   * - a trailing PARTIAL line (an append in flight) is left unconsumed, and
   *   the returned offset stops before it, so the next call sees it whole;
   * - at most `maxBytes` are consumed per call, so a large backlog is drained
   *   across several polls instead of in one allocation.
   */
  async readSince(
    offset: number,
    options: { maxBytes?: number } = {},
  ): Promise<{ events: AuditEvent[]; offset: number; rotated: boolean }> {
    await this.ready;
    const maxBytes = options.maxBytes ?? DEFAULT_TAIL_CHUNK_BYTES;
    let handle;
    try {
      handle = await open(this.filePath, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { events: [], offset: 0, rotated: offset > 0 };
      }
      throw err;
    }
    try {
      const size = (await handle.stat()).size;
      const rotated = offset > size;
      const start = rotated || offset < 0 ? 0 : offset;
      if (start >= size) {
        return { events: [], offset: start, rotated };
      }
      const length = Math.min(maxBytes, size - start);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      const chunk = buffer.subarray(0, bytesRead).toString('utf8');
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline === -1) {
        // No complete line in this window: consume nothing rather than
        // returning half an event.
        return { events: [], offset: start, rotated };
      }
      const complete = chunk.slice(0, lastNewline);
      const events: AuditEvent[] = [];
      for (const raw of complete.split('\n')) {
        if (raw.length === 0) continue;
        try {
          events.push(FileEventJournal.toAuditEvent(JSON.parse(raw) as StoredLine));
        } catch {
          // A torn line inside the window: skip it. `init()` and `verify()`
          // are what report corruption; a tail must not throw on it.
        }
      }
      return {
        events,
        offset: start + Buffer.byteLength(complete, 'utf8') + 1,
        rotated,
      };
    } finally {
      await handle.close();
    }
  }

  private async appendLine(line: StoredLine): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify(line)}\n`;
    // `O_NOFOLLOW` refuses to open the journal path if it is a symlink
    // (threat model M15): the attacker here is the agent itself (same UID),
    // and without this flag it could replace the journal with a symlink to
    // an arbitrary file and have every append silently redirected there
    // instead of into the audit trail.
    const handle = await open(
      this.filePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.write(payload);
      await handle.sync();
    } finally {
      await handle.close();
    }
    this.fileBytes += Buffer.byteLength(payload, 'utf8');
  }

  /**
   * Archive the current chain and start a new one when the file has grown
   * past {@link JOURNAL_ROTATE_BYTES} (threat model H11).
   *
   * Same mechanics as `aziz journal rotate`: the file and its `.head` move
   * into `archive/audit-<instant>.ndjson`, a fresh chain starts at seq 1, and
   * its FIRST line is a `journal.rotated` event naming the archive — so the
   * two chains are linked by the audit trail itself and neither is silently
   * discarded. What differs is the trigger (a threshold, not a human) and the
   * absence of a verification pass: verifying a 64 MB archive inline would
   * block every writer for seconds, and `aziz journal verify` is the command
   * that exists for it.
   *
   * A failure to rotate is NOT fatal: the append proceeds against the current
   * file. An oversized journal is a resource problem; refusing to record what
   * an agent did would be a governance one.
   */
  private async rotateIfOversized(agent: string): Promise<void> {
    if (this.fileBytes < this.rotateBytes) {
      return;
    }
    const dir = dirname(this.filePath);
    const archiveDir = join(dir, 'archive');
    const slug = new Date().toISOString().replace(/[:.]/g, '-');
    const archivedFile = join(archiveDir, `audit-${slug}.ndjson`);
    const archivedLastSeq = this.lastSeq;
    try {
      await mkdir(archiveDir, { recursive: true, mode: 0o700 });
      await rename(this.filePath, archivedFile);
      try {
        await rename(this.headPath, `${archivedFile}.head`);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    } catch {
      // Could not archive (read-only volume, a concurrent rotation): keep
      // writing where we were rather than losing the event.
      this.fileBytes = 0;
      return;
    }

    this.lastSeq = 0;
    this.lastHash = ZERO_HASH;
    this.recordedHead = undefined;
    this.fileBytes = 0;

    const base = {
      seq: 1,
      ts: new Date().toISOString(),
      agent,
      type: 'journal.rotated',
      data: { archivedFile, archivedLastSeq, reason: 'seuil de taille atteint' },
      prevHash: ZERO_HASH,
    };
    const hash = computeHash(base);
    const hmac = computeHmac(this.hmacKey, { ...base, hash });
    await this.appendLine({ ...base, hash, hmac });
    await this.writeHead({ seq: 1, hash });
    this.lastSeq = 1;
    this.lastHash = hash;
    this.recordedHead = { seq: 1, hash };
  }

  private async writeHead(head: HeadFile): Promise<void> {
    const dir = dirname(this.headPath);
    const tmpPath = join(dir, `.${Math.random().toString(16).slice(2)}.head.tmp`);
    await writeFile(tmpPath, JSON.stringify(head), { mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, this.headPath);
  }

  private async readHead(): Promise<HeadFile | undefined> {
    try {
      const content = await readFile(this.headPath, 'utf8');
      return JSON.parse(content) as HeadFile;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw err;
    }
  }

  /** Read and parse every line currently on disk, assuming the file is well-formed (post-recovery). */
  private async readAllLines(): Promise<StoredLine[]> {
    let content: string;
    try {
      content = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw err;
    }
    const rawLines = content.split('\n').filter((line) => line.length > 0);
    return rawLines.map((line) => JSON.parse(line) as StoredLine);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutex.then(fn, fn);
    this.mutex = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * On startup: load the chain state from disk, truncating and recording a
   * `journal.recovered` event if the last line is a torn (invalid JSON)
   * write. Also loads the persisted head for later use by {@link verify}.
   */
  private async init(): Promise<void> {
    // `events.ts` is typically the FIRST writer into a brand-new
    // `$AZIZ_HOME` (threat model B1): without an explicit mode here, every
    // directory `recursive: true` creates -- including the home root itself
    // -- inherits the process umask (often 0755, world-readable). 0700
    // matches `mkdirPrivate` (packages/cli/src/home.ts) and, because
    // `recursive: true` applies the mode to every level it creates, closes
    // the root along with the leaf.
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });

    let content: string;
    try {
      content = await readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        content = '';
      } else {
        throw err;
      }
    }

    const parts = content.length > 0 ? content.split('\n') : [];
    const hasTrailingNewline = parts.length === 0 || parts[parts.length - 1] === '';
    if (hasTrailingNewline && parts[parts.length - 1] === '') {
      parts.pop();
    }

    const validLines: StoredLine[] = [];
    let truncated = false;
    for (let i = 0; i < parts.length; i++) {
      const raw = parts[i];
      if (raw === undefined || raw.length === 0) continue;
      try {
        validLines.push(JSON.parse(raw) as StoredLine);
      } catch {
        // A non-JSON tail line: only tolerated as the very last part of the
        // file (a torn write). Anything earlier is a corrupt journal.
        if (i !== parts.length - 1) {
          throw new Error(`unrecoverable journal corruption at line ${i + 1}`);
        }
        truncated = true;
      }
    }

    const last = validLines[validLines.length - 1];
    this.lastSeq = last?.seq ?? 0;
    this.lastHash = last?.hash ?? ZERO_HASH;
    this.recordedHead = await this.readHead();
    // How big the journal ALREADY is, so a restart does not reset the
    // rotation threshold and let the file grow without bound one uptime at a
    // time.
    this.fileBytes = Buffer.byteLength(content, 'utf8');

    if (truncated) {
      // Legitimate torn-write recovery: the append that produced this tail
      // never completed (crashed before its head write), so the persisted
      // head still reflects the last append that fully committed. It is
      // not compared against the post-drop tail here.
      await this.rewriteRecovered(validLines);
      await this.appendUnlocked({
        ts: new Date().toISOString(),
        agent: 'aziz',
        type: 'journal.recovered',
        data: { recoveredUpToSeq: this.lastSeq },
      });
      return;
    }

    if (!hasTrailingNewline) {
      // The file is well-formed (the last line parses fine) but is simply
      // missing its trailing newline: complete it without treating this as
      // a recovery (no journal.recovered event). Same M15 concern as
      // `appendLine`: opened with `O_NOFOLLOW` (refuses a symlinked journal
      // path) and an explicit 0600 mode, rather than `writeFile`'s
      // umask-dependent default.
      const handle = await open(
        this.filePath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.write(`${content}\n`);
      } finally {
        await handle.close();
      }
    }

    if (
      this.recordedHead !== undefined &&
      (this.recordedHead.seq !== this.lastSeq || this.recordedHead.hash !== this.lastHash)
    ) {
      // The persisted head does not match the last entry actually present
      // in the file: a complete entry was truncated away, or the journal
      // was rewritten. Never overwrite this evidence via a further append;
      // record it so verify()/append() can surface and block on it.
      this.integrityBrokenAtSeq = this.lastSeq + 1;
    }
  }

  /** Rewrite the journal file to contain exactly `lines`, dropping any torn tail. */
  private async rewriteRecovered(lines: StoredLine[]): Promise<void> {
    const dir = dirname(this.filePath);
    const tmpPath = join(dir, `.${Math.random().toString(16).slice(2)}.journal.tmp`);
    const body = lines.map((line) => `${JSON.stringify(line)}\n`).join('');
    await writeFile(tmpPath, body, { mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, this.filePath);
  }

  private static toAuditEvent(line: StoredLine): AuditEvent {
    return {
      seq: line.seq,
      ts: line.ts,
      agent: line.agent,
      type: line.type,
      data: line.data,
      prevHash: line.prevHash,
      hash: line.hash,
    };
  }
}
