/**
 * The size ratchet (`ARCHITECTURE.md` [R-6]).
 *
 * `dashboard-server.ts` reached 9 021 lines because nothing made the growth
 * visible (ADR-0017); `runtime.ts` was on the same path. This test does not
 * judge a file -- it stops the drift at the line where it starts.
 *
 * `size-budget.json` holds a `default` ceiling for every production file and
 * an explicit ceiling for the files that were already above it on
 * 2026-09-14 (their size then, plus `HEADROOM_LINES`). Those ceilings only
 * ever go DOWN: a file that shrinks has its entry lowered (or removed once it
 * fits the default), and a file that grows past its ceiling is split, not
 * re-budgeted.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { lineCount, listSourceFiles, REPO_ROOT } from './helpers.js';

interface SizeBudget {
  default: number;
  files: Record<string, number>;
}

/**
 * A ceiling sits `HEADROOM_LINES` above the file it was seeded from, so a
 * two-line fix does not demand a split. It must be LOWERED once the file has
 * shrunk by more than a tenth of it (never less than `MIN_SLACK_LINES`), which
 * is what makes it a ratchet rather than a number nobody revisits.
 */
export const HEADROOM_LINES = 25;
const MIN_SLACK_LINES = 50;

function maxSlack(ceiling: number): number {
  return Math.max(MIN_SLACK_LINES, Math.floor(ceiling / 10));
}

async function readBudget(): Promise<SizeBudget> {
  const raw = JSON.parse(
    await readFile(join(REPO_ROOT, 'architecture', 'size-budget.json'), 'utf8'),
  ) as SizeBudget;
  return raw;
}

describe('size budget [R-6]', () => {
  it('no production file exceeds its ceiling', async () => {
    const budget = await readBudget();
    const over: string[] = [];
    for (const file of await listSourceFiles()) {
      if (file.isTest) continue;
      const lines = lineCount(file.text);
      const ceiling = budget.files[file.relPath] ?? budget.default;
      if (lines > ceiling)
        over.push(
          `${file.relPath}: ${String(lines)} lines > ${String(ceiling)} (split it; do not raise the budget)`,
        );
    }
    expect(over).toEqual([]);
  });

  it('every explicit ceiling still names a file that needs it, and sits close to its size', async () => {
    const budget = await readBudget();
    const sizes = new Map<string, number>();
    for (const file of await listSourceFiles()) {
      if (!file.isTest) sizes.set(file.relPath, lineCount(file.text));
    }
    const stale: string[] = [];
    for (const [relPath, ceiling] of Object.entries(budget.files)) {
      const lines = sizes.get(relPath);
      if (lines === undefined) {
        stale.push(`${relPath}: no such file; remove its entry`);
      } else if (lines <= budget.default) {
        stale.push(
          `${relPath}: ${String(lines)} lines fits the default (${String(budget.default)}); remove its entry`,
        );
      } else if (ceiling - lines > maxSlack(ceiling)) {
        stale.push(
          `${relPath}: ${String(lines)} lines, ceiling ${String(ceiling)}; lower the ceiling to ${String(lines + HEADROOM_LINES)}`,
        );
      }
    }
    expect(stale).toEqual([]);
  });
});
