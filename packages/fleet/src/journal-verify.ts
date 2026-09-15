/**
 * A read-only view of an agent's audit journal (`state/audit.ndjson`), for
 * the dashboard only.
 *
 * This deliberately does NOT construct `@aziz/core`'s `FileEventJournal`
 * over a live agent's file: that class's constructor runs `init()`, which
 * -- on a torn last line -- REWRITES the file (drops the torn tail, appends
 * a `journal.recovered` event) to recover it. That is exactly right for the
 * host, which owns the file and is the only writer. It is exactly wrong for
 * a dashboard that must never mutate agent state ("lecture seule absolue",
 * phase 6 plan revision 2 §3) and that may be reading a journal a live host
 * is concurrently appending to -- `FileEventJournal`'s own docs note it
 * supports exactly one writing process per file, and the dashboard must
 * never become a second one.
 *
 * So this module re-implements the same hash-chain + HMAC check as pure,
 * read-only functions over lines already in memory, and tolerates a torn
 * (non-JSON) last line by silently dropping it -- the in-progress append
 * the real journal would recover on its own next start.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const ZERO_HASH = '0'.repeat(64);

/** Mirrors `StoredLine` in `@aziz/core`'s `events.ts` -- the on-disk NDJSON shape. */
export interface JournalLine {
  seq: number;
  ts: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
  hmac: string;
}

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

function hexDigestsEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function isJournalLine(value: unknown): value is JournalLine {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record['seq'] === 'number' &&
    typeof record['ts'] === 'string' &&
    typeof record['agent'] === 'string' &&
    typeof record['type'] === 'string' &&
    typeof record['data'] === 'object' &&
    record['data'] !== null &&
    typeof record['prevHash'] === 'string' &&
    typeof record['hash'] === 'string' &&
    typeof record['hmac'] === 'string'
  );
}

/**
 * Parse raw NDJSON content into {@link JournalLine}s. Any line that fails to
 * parse (or doesn't have the expected shape) is silently dropped -- a torn
 * last line from an in-progress append, or any other corruption -- rather
 * than throwing: a dashboard read must never crash the process.
 */
export function parseJournalLines(raw: string): JournalLine[] {
  if (raw.length === 0) return [];
  const parts = raw.split('\n');
  const lines: JournalLine[] = [];
  for (const part of parts) {
    if (part.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(part);
      if (isJournalLine(parsed)) {
        lines.push(parsed);
      }
    } catch {
      // Torn line (in-progress append) or other corruption: dropped, not thrown.
    }
  }
  return lines;
}

export type JournalVerifyStatus =
  | { status: 'ok' }
  | { status: 'empty' }
  | { status: 'broken'; brokenAtSeq: number }
  | { status: 'unverifiable'; reason: string };

/**
 * Verify the hash chain and, when `hmacKey` is available, the per-entry
 * HMAC. `hmacKey` is `undefined` when the vault holds no journal key yet
 * (agent never started) or when the vault could not be opened at all --
 * both surface as `unverifiable`, never a crash.
 */
export function verifyJournalLines(
  lines: readonly JournalLine[],
  hmacKey: Buffer | undefined,
): JournalVerifyStatus {
  if (lines.length === 0) {
    return { status: 'empty' };
  }
  if (hmacKey === undefined) {
    return { status: 'unverifiable', reason: 'clé HMAC du journal indisponible' };
  }

  let expectedPrev = ZERO_HASH;
  for (const line of lines) {
    if (line.prevHash !== expectedPrev) {
      return { status: 'broken', brokenAtSeq: line.seq };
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
      return { status: 'broken', brokenAtSeq: line.seq };
    }
    const expectedHmac = computeHmac(hmacKey, {
      seq: line.seq,
      ts: line.ts,
      agent: line.agent,
      type: line.type,
      data: line.data,
      prevHash: line.prevHash,
      hash: line.hash,
    });
    if (!hexDigestsEqual(expectedHmac, line.hmac)) {
      return { status: 'broken', brokenAtSeq: line.seq };
    }
    expectedPrev = line.hash;
  }
  return { status: 'ok' };
}

/** One journal event, shaped for display: never the raw `data` blob, always a truncated preview. */
export interface JournalEventView {
  seq: number;
  ts: string;
  type: string;
  /** `Buffer.byteLength` of the entry's JSON-serialized `data`. */
  sizeBytes: number;
  /** `JSON.stringify(data)`, truncated -- never rendered as HTML, only ever as text. */
  preview: string;
}

const PREVIEW_MAX_CHARS = 300;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * One line, shaped for display. Extracted so the paged journal route and
 * {@link tailJournalEvents} cannot drift on what a "preview" is -- two
 * different truncation lengths on the same screen is the kind of difference
 * nobody notices until an operator compares an export to a table.
 */
export function toJournalEventView(line: JournalLine): JournalEventView {
  const serializedData = JSON.stringify(line.data);
  return {
    seq: line.seq,
    ts: line.ts,
    type: line.type,
    sizeBytes: Buffer.byteLength(serializedData, 'utf8'),
    preview: truncate(serializedData, PREVIEW_MAX_CHARS),
  };
}

/** The last `limit` events, newest first, shaped for the dashboard's journal view. */
export function tailJournalEvents(
  lines: readonly JournalLine[],
  limit: number,
): JournalEventView[] {
  return lines
    .slice(Math.max(0, lines.length - limit))
    .map(toJournalEventView)
    .reverse();
}
