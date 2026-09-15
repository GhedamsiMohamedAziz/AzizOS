/**
 * The ratchet direction of `size-budget.json` (`ARCHITECTURE.md` [R-6]):
 * a ceiling never goes UP, and a file that already existed at `HEAD` never
 * GAINS a ceiling -- only a file created by moving more than `default` lines
 * of existing code out of a larger one inherits its size as its ceiling, and
 * that happens in the commit that creates it.
 *
 * Compared against the committed `HEAD` copy of the budget, so the check
 * runs on a working tree (what a PR is) and is skipped outside a repository.
 */

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers.js';

interface SizeBudget {
  default: number;
  files: Record<string, number>;
}

function committed(path: string): string | null {
  try {
    return execFileSync('git', ['show', `HEAD:${path}`], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

describe('size ratchet [R-6]', () => {
  it('no ceiling rises, and no file that existed at HEAD gains one', async () => {
    const before = committed('architecture/size-budget.json');
    if (before === null) return; // not a repository, or the budget is new
    const old = (JSON.parse(before) as SizeBudget).files;
    const current = JSON.parse(
      await readFile(join(REPO_ROOT, 'architecture', 'size-budget.json'), 'utf8'),
    ) as SizeBudget;
    const violations: string[] = [];
    for (const [file, ceiling] of Object.entries(current.files)) {
      const previous = old[file];
      if (previous !== undefined) {
        if (ceiling > previous) {
          violations.push(`${file}: ceiling raised ${String(previous)} -> ${String(ceiling)}`);
        }
      } else if (committed(file) !== null) {
        violations.push(
          `${file}: existed at HEAD without a ceiling; split it instead of budgeting it`,
        );
      }
    }
    expect(violations).toEqual([]);
  });
});
