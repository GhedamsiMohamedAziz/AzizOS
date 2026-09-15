import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseJournalLines, type JournalLine } from './journal-verify.js';
import {
  buildThreadDetail,
  buildThreadSummaries,
  buildTimeline,
  exportThreadNdjson,
  journalFilesInOrder,
  readAllJournalLines,
  readJournalBounded,
  searchJournalLines,
  selectThreadLines,
  type JournalPaths,
} from './journal-threads.js';

let dir: string;
let journalPath: string;
let stateDir: string;
let hmacKey: Buffer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-web-journal-threads-'));
  stateDir = dir;
  journalPath = join(dir, 'audit.ndjson');
  hmacKey = randomBytes(32);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Two real threads (one Slack thread `T1` with two turns -- resumed once --
 * and one autonomy task thread whose `messageId` doubles as its `threadId`),
 * three iterations total, one approval requested+granted, real costs --
 * exactly the fixture the phase 8 plan calls for, written through the REAL
 * production journal writer (`@aziz/core`'s `FileEventJournal`), never a
 * fabricated `JournalLine[]`.
 */
async function seedFixtureJournal(path: string = journalPath): Promise<void> {
  const journal = FileEventJournal.create({ filePath: path, hmacKey });
  const ts = (s: number) => new Date(2026, 0, 1, 0, 0, s).toISOString();
  let s = 0;
  const append = (type: string, data: Record<string, unknown>) =>
    journal.append({ ts: ts(s++), agent: 'leo', type, data });

  // Thread T1 (slack), turn 1.
  await append('message.in', {
    messageId: 'm1',
    channelId: 'C1',
    threadId: 'T1',
    userId: 'U1',
    kind: 'mention',
    textLength: 10,
  });
  await append('session.start', {
    messageId: 'm1',
    threadId: 'T1',
    sessionId: null,
    resumed: false,
  });
  await append('tool.call', { messageId: 'm1', tool: 'Bash', inputKeys: ['command'] });
  await append('approval.requested', {
    id: 'a1',
    tool: 'Bash',
    reason: 'shell',
    inputKeys: ['command'],
    timeoutMs: 60000,
  });
  await append('approval.granted', { id: 'a1', tool: 'Bash' });
  await append('tool.result', { messageId: 'm1', tool: 'Bash', ok: true });
  await append('session.usage', { messageId: 'm1', sessionId: 's1', costUsd: 0.05, turns: 1 });
  await append('slack.message.out', {
    channelId: 'C1',
    threadId: 'T1',
    text: 'Voici la reponse',
    length: 17,
    fallback: false,
    voicePasses: 1,
  });
  await append('session.done', { messageId: 'm1', threadId: 'T1', sessionId: 's1' });

  // Thread T1, turn 2 (resumed) -- fails this time.
  await append('session.start', {
    messageId: 'm2',
    threadId: 'T1',
    sessionId: 's1',
    resumed: true,
  });
  await append('tool.call', { messageId: 'm2', tool: 'Read', inputKeys: ['file_path'] });
  await append('session.usage', { messageId: 'm2', sessionId: 's1', costUsd: 0.02, turns: 1 });
  await append('session.failed', {
    messageId: 'm2',
    threadId: 'T1',
    sessionId: 's1',
    reason: 'error',
  });

  // Autonomy task thread: messageId === threadId.
  await append('session.start', {
    messageId: 'task:abc:attempt:1',
    threadId: 'task:abc:attempt:1',
    sessionId: null,
    resumed: false,
  });
  await append('tool.call', {
    messageId: 'task:abc:attempt:1',
    tool: 'Write',
    inputKeys: ['file_path'],
  });
  await append('session.usage', {
    messageId: 'task:abc:attempt:1',
    sessionId: 's2',
    costUsd: 0.1,
    turns: 1,
  });
  await append('session.done', {
    messageId: 'task:abc:attempt:1',
    threadId: 'task:abc:attempt:1',
    sessionId: 's2',
  });
}

async function fixtureLines(): Promise<JournalLine[]> {
  await seedFixtureJournal();
  const raw = await readFile(journalPath, 'utf8');
  return parseJournalLines(raw);
}

describe('buildThreadSummaries', () => {
  it('aggregates two threads with correct counters, cost and outcome', async () => {
    const lines = await fixtureLines();
    const threads = buildThreadSummaries(lines);
    expect(threads).toHaveLength(2);

    const t1 = threads.find((t) => t.threadId === 'T1')!;
    expect(t1.kind).toBe('slack');
    expect(t1.channelId).toBe('C1');
    expect(t1.turns).toBe(2);
    expect(t1.toolCalls).toBe(2);
    expect(t1.approvals).toEqual({ requested: 1, granted: 1, denied: 0, expired: 0 });
    expect(t1.costUsd).toBeCloseTo(0.07, 6);
    expect(t1.lastOutcome).toBe('failed');
    expect(t1.title).toBe('Voici la reponse');

    const task = threads.find((t) => t.threadId === 'task:abc:attempt:1')!;
    expect(task.kind).toBe('task');
    expect(task.turns).toBe(1);
    expect(task.toolCalls).toBe(1);
    expect(task.costUsd).toBeCloseTo(0.1, 6);
    expect(task.lastOutcome).toBe('done');
    expect(task.title).toBe('Fil task:abc…');

    // Newest last-activity first.
    expect(threads[0]!.threadId).toBe('task:abc:attempt:1');
  });

  it('marks a thread with no resolving event as running', async () => {
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'session.start',
      data: { messageId: 'm9', threadId: 'T9', sessionId: null, resumed: false },
    });
    const raw = await readFile(journalPath, 'utf8');
    const threads = buildThreadSummaries(parseJournalLines(raw));
    expect(threads).toHaveLength(1);
    expect(threads[0]!.lastOutcome).toBe('running');
  });
});

describe('buildThreadDetail / selectThreadLines', () => {
  it('returns only T1 events, in order, with two foldable iterations', async () => {
    const lines = await fixtureLines();
    const detail = buildThreadDetail(lines, 'T1');

    expect(detail.events.every((e) => lines.some((l) => l.seq === e.seq))).toBe(true);
    expect(detail.events.map((e) => e.type)).toEqual([
      'message.in',
      'session.start',
      'tool.call',
      'approval.requested',
      'approval.granted',
      'tool.result',
      'session.usage',
      'slack.message.out',
      'session.done',
      'session.start',
      'tool.call',
      'session.usage',
      'session.failed',
    ]);

    expect(detail.iterations).toHaveLength(2);
    expect(detail.iterations[0]!.sessionId).toBe('s1');
    expect(detail.iterations[0]!.outcome).toBe('done');
    expect(detail.iterations[0]!.toolCalls).toBe(1);
    expect(detail.iterations[0]!.costUsd).toBeCloseTo(0.05, 6);
    expect(detail.iterations[1]!.outcome).toBe('failed');

    expect(detail.totals.turns).toBe(2);
    expect(detail.totals.toolCalls).toBe(2);
    expect(detail.totals.approvals).toEqual({ requested: 1, granted: 1, denied: 0, expired: 0 });
    expect(detail.totals.costUsd).toBeCloseTo(0.07, 6);
  });

  it('returns an empty detail for an unknown thread id', async () => {
    const lines = await fixtureLines();
    const detail = buildThreadDetail(lines, 'no-such-thread');
    expect(detail.events).toEqual([]);
    expect(detail.iterations).toEqual([]);
  });

  it('selectThreadLines never leaks another thread"s orphan events', async () => {
    const lines = await fixtureLines();
    const taskLines = selectThreadLines(lines, 'task:abc:attempt:1');
    expect(
      taskLines.every((l) => l.type !== 'approval.requested' && l.type !== 'approval.granted'),
    ).toBe(true);
  });
});

describe('buildTimeline', () => {
  it('keeps only marker events, newest first, and respects a type filter', async () => {
    const lines = await fixtureLines();
    const all = buildTimeline(lines, { limit: 100 });
    expect(all.every((e) => e.type !== 'tool.call' && e.type !== 'session.usage')).toBe(true);
    expect(all[0]!.seq).toBeGreaterThan(all.at(-1)!.seq);

    const onlyDone = buildTimeline(lines, { limit: 100, types: ['session.done'] });
    expect(onlyDone.every((e) => e.type === 'session.done')).toBe(true);
    expect(onlyDone.length).toBeGreaterThan(0);
  });

  it('caps at limit', async () => {
    const lines = await fixtureLines();
    const capped = buildTimeline(lines, { limit: 1 });
    expect(capped).toHaveLength(1);
  });
});

describe('searchJournalLines', () => {
  it('finds a match in data (case-insensitive)', async () => {
    const lines = await fixtureLines();
    const hits = searchJournalLines(lines, 'BASH');
    expect(hits.some((h) => h.type === 'tool.call')).toBe(true);
  });

  it('finds a match in the type itself', async () => {
    const lines = await fixtureLines();
    const hits = searchJournalLines(lines, 'approval.granted');
    expect(hits).toHaveLength(1);
    expect(hits[0]!.type).toBe('approval.granted');
  });

  it('returns no hits for an absent query', async () => {
    const lines = await fixtureLines();
    expect(searchJournalLines(lines, 'nope-nowhere')).toEqual([]);
  });
});

describe('exportThreadNdjson', () => {
  it('reproduces the exact on-disk bytes for the selected thread', async () => {
    await seedFixtureJournal();
    const raw = await readFile(journalPath, 'utf8');
    const lines = parseJournalLines(raw);
    const ndjson = exportThreadNdjson(lines, 'task:abc:attempt:1');

    const rawLines = raw.split('\n').filter((l) => l.length > 0);
    const expected = rawLines
      .filter((l) => (JSON.parse(l) as JournalLine).data['messageId'] === 'task:abc:attempt:1')
      .join('\n');
    expect(ndjson.trimEnd()).toBe(expected);
  });

  it('is empty for an unknown thread', async () => {
    const lines = await fixtureLines();
    expect(exportThreadNdjson(lines, 'nope')).toBe('');
  });
});

describe('journalFilesInOrder / readJournalBounded / readAllJournalLines', () => {
  const paths = (): JournalPaths => ({ journal: journalPath, stateDir });

  it('lists archives (sorted) before the current journal', async () => {
    const archiveDir = join(stateDir, 'archive');
    await mkdir(archiveDir, { recursive: true });
    await seedFixtureJournal(join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson'));
    await seedFixtureJournal(journalPath);
    const files = await journalFilesInOrder(paths());
    expect(files).toEqual([join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson'), journalPath]);
  });

  it('readAllJournalLines concatenates every archive plus the current journal', async () => {
    const archiveDir = join(stateDir, 'archive');
    await mkdir(archiveDir, { recursive: true });
    await seedFixtureJournal(join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson'));
    await seedFixtureJournal(journalPath);
    const all = await readAllJournalLines(paths());
    expect(all).toHaveLength(34); // 17 events per seeded journal x 2.
  });

  it('reads everything unbounded when the byte budget comfortably fits', async () => {
    const lines = await fixtureLines();
    const result = await readJournalBounded([journalPath], 1024 * 1024);
    expect(result.truncated).toBe(false);
    expect(result.lines).toHaveLength(lines.length);
  });

  it('truncates and keeps only the trailing window when the file exceeds the budget', async () => {
    await seedFixtureJournal();
    const full = parseJournalLines(await readFile(journalPath, 'utf8'));
    const result = await readJournalBounded([journalPath], 200);
    expect(result.truncated).toBe(true);
    expect(result.lines.length).toBeLessThan(full.length);
    // The trailing lines kept must be an exact suffix of the full chronology.
    expect(result.lines.map((l) => l.seq)).toEqual(
      full.slice(full.length - result.lines.length).map((l) => l.seq),
    );
  });

  it('skips an entire earlier file once the budget is spent on the newest one', async () => {
    const archiveDir = join(stateDir, 'archive');
    await mkdir(archiveDir, { recursive: true });
    await seedFixtureJournal(join(archiveDir, 'audit-2026-01-01T00-00-00-000Z.ndjson'));
    await seedFixtureJournal(journalPath);
    const currentSize = (await readFile(journalPath, 'utf8')).length;
    const result = await readJournalBounded(await journalFilesInOrder(paths()), currentSize);
    expect(result.truncated).toBe(true);
    expect(result.lines.every((l) => l.agent === 'leo')).toBe(true);
    // Only the current journal's 17 events fit -- the archive is skipped entirely.
    expect(result.lines).toHaveLength(17);
  });

  it('returns empty, untruncated for a missing file', async () => {
    const result = await readJournalBounded([join(dir, 'nope.ndjson')], 1024);
    expect(result).toEqual({ lines: [], truncated: false });
  });
});
