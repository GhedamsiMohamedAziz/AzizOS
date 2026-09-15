/**
 * Real, on-disk tests for {@link readTailLines}: no mocks, a real temp file,
 * a real tiny `chunkSize` chosen specifically to force a multi-byte UTF-8
 * character to straddle the boundary between two backward chunk reads.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readTailLines } from './tail-read.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-tail-read-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('readTailLines', () => {
  it('never mangles a multi-byte UTF-8 character straddling a chunk boundary', async () => {
    const path = join(dir, 'log.ndjson');
    const lines = Array.from(
      { length: 40 },
      (_, i) => `ligne ${String(i)} café naïve 日本語 déjà-vu été`,
    );
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');

    // Deliberately tiny: with real line lengths of ~40+ bytes each, an 8-byte
    // chunk guarantees several backward reads land mid multi-byte character.
    const tail = await readTailLines(path, 10, 8);

    expect(tail).toEqual(lines.slice(-10));
    for (const line of tail) {
      expect(line).not.toContain('�');
    }
  });

  it('matches the accented source exactly across a range of tiny chunk sizes', async () => {
    const path = join(dir, 'log2.ndjson');
    const lines = Array.from({ length: 15 }, (_, i) => `${String(i)}: héllo wörld 中文 🎉`);
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');

    for (const chunkSize of [1, 2, 3, 5, 7, 16]) {
      const tail = await readTailLines(path, 6, chunkSize);
      expect(tail, `chunkSize=${String(chunkSize)}`).toEqual(lines.slice(-6));
    }
  });

  it('returns the exact last n lines on plain ASCII (no regression)', async () => {
    const path = join(dir, 'ascii.log');
    const lines = Array.from({ length: 20 }, (_, i) => `line ${String(i)}`);
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
    const tail = await readTailLines(path, 5);
    expect(tail).toEqual(lines.slice(-5));
  });

  it('returns every line when the file has fewer than n', async () => {
    const path = join(dir, 'short.log');
    const lines = ['a', 'b', 'c'];
    await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
    expect(await readTailLines(path, 10)).toEqual(lines);
  });

  it('returns [] for n <= 0', async () => {
    const path = join(dir, 'x.log');
    await writeFile(path, 'a\nb\n', 'utf8');
    expect(await readTailLines(path, 0)).toEqual([]);
    expect(await readTailLines(path, -1)).toEqual([]);
  });

  it('returns [] for an empty file', async () => {
    const path = join(dir, 'empty.log');
    await writeFile(path, '', 'utf8');
    expect(await readTailLines(path, 5)).toEqual([]);
  });
});
