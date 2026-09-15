import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseJournalLines, tailJournalEvents, verifyJournalLines } from './journal-verify.js';

let dir: string;
let journalPath: string;
let hmacKey: Buffer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-web-journal-'));
  journalPath = join(dir, 'audit.ndjson');
  hmacKey = randomBytes(32);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Write `count` real events through the REAL production journal writer (`@aziz/core`). */
async function writeRealEvents(count: number): Promise<void> {
  const journal = FileEventJournal.create({ filePath: journalPath, hmacKey });
  for (let i = 0; i < count; i += 1) {
    await journal.append({
      ts: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      agent: 'leo',
      type: 'session.started',
      data: { turn: i },
    });
  }
}

describe('parseJournalLines', () => {
  it('parses every well-formed line', async () => {
    await writeRealEvents(3);
    const raw = await readFile(journalPath, 'utf8');
    const lines = parseJournalLines(raw);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.seq)).toEqual([1, 2, 3]);
  });

  it('silently drops a torn (in-progress-append) last line instead of throwing', async () => {
    await writeRealEvents(2);
    const raw = await readFile(journalPath, 'utf8');
    // Simulate a write that was cut off mid-flight: an incomplete trailing line.
    const torn = `${raw}{"seq":3,"ts":"2026-01-0`;
    expect(() => parseJournalLines(torn)).not.toThrow();
    const lines = parseJournalLines(torn);
    expect(lines).toHaveLength(2);
  });

  it('returns an empty array for an empty file', () => {
    expect(parseJournalLines('')).toEqual([]);
  });
});

describe('verifyJournalLines', () => {
  it('reports "empty" for no lines', () => {
    expect(verifyJournalLines([], hmacKey)).toEqual({ status: 'empty' });
  });

  it('reports "unverifiable" when no HMAC key is available', async () => {
    await writeRealEvents(2);
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const result = verifyJournalLines(lines, undefined);
    expect(result.status).toBe('unverifiable');
  });

  it('reports "ok" for an intact chain written by the real journal', async () => {
    await writeRealEvents(5);
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    expect(verifyJournalLines(lines, hmacKey)).toEqual({ status: 'ok' });
  });

  it('detects a tampered entry (chain broken) at the right seq', async () => {
    await writeRealEvents(4);
    const raw = await readFile(journalPath, 'utf8');
    const rawLines = raw.split('\n').filter((l) => l.length > 0);
    // Tamper with the THIRD entry's data -- the hash/HMAC no longer match it.
    const tampered = JSON.parse(rawLines[2]!) as Record<string, unknown>;
    (tampered['data'] as Record<string, unknown>)['turn'] = 999;
    rawLines[2] = JSON.stringify(tampered);
    await writeFile(journalPath, `${rawLines.join('\n')}\n`);

    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const result = verifyJournalLines(lines, hmacKey);
    expect(result).toEqual({ status: 'broken', brokenAtSeq: 3 });
  });

  it('rejects a wrong HMAC key as broken (not silently "ok")', async () => {
    await writeRealEvents(2);
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const wrongKey = randomBytes(32);
    const result = verifyJournalLines(lines, wrongKey);
    expect(result.status).toBe('broken');
  });
});

describe('tailJournalEvents', () => {
  it('returns the last N events, newest first', async () => {
    await writeRealEvents(5);
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const tail = tailJournalEvents(lines, 2);
    expect(tail.map((e) => e.seq)).toEqual([5, 4]);
  });

  it('truncates a long preview and reports the untruncated byte size', async () => {
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey });
    const longText = 'x'.repeat(1000);
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'note',
      data: { text: longText },
    });
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const [event] = tailJournalEvents(lines, 10);
    expect(event!.preview.length).toBeLessThan(320);
    expect(event!.preview.endsWith('…')).toBe(true);
    expect(event!.sizeBytes).toBeGreaterThan(1000);
  });

  it('never renders raw <script> markup differently from any other text (server never HTML-templates it)', async () => {
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'note',
      data: { text: '<script>alert(1)</script>' },
    });
    const lines = parseJournalLines(await readFile(journalPath, 'utf8'));
    const [event] = tailJournalEvents(lines, 10);
    // The preview is plain JSON text -- callers must render it via
    // textContent, never innerHTML (see page.ts). Verified here at the data
    // layer: the raw tag content survives intact as TEXT, unescaped and
    // un-stripped, because escaping/rendering is the DOM layer's job.
    expect(event!.preview).toContain('<script>alert(1)</script>');
  });
});
