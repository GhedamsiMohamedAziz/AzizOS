/**
 * Who may open SQLite (`ARCHITECTURE.md` [R-28]).
 *
 * `core/src/sqlite.ts` says it in its own words: "a bare `new
 * DatabaseSync(...)` anywhere in this codebase is a bug" -- every opener must
 * apply the shared pragmas, or one connection that skips them will hit
 * `SQLITE_BUSY` the instant another holds a short write transaction
 * (incident 2026-09-07). This test turns that sentence into a gate: the
 * openers are enumerated, each one is checked for the pragmas call, and a
 * new one has to be added here on purpose.
 */

import { describe, expect, it } from 'vitest';

import { codeLines, listSourceFiles } from './helpers.js';

/** Every production module allowed to construct a `DatabaseSync`. */
const OPENERS: readonly string[] = [
  'packages/agent-host/src/inbox.ts',
  'packages/cli/src/backup/sqlite-open.ts',
  'packages/cli/src/upgrade/migrations.ts',
  'packages/company/src/company.ts',
  'packages/memory/src/sqlite-memory.ts',
  'packages/web/src/server/read-worker.ts',
  'packages/workflows/src/store.ts',
];

const OPEN_CALL = /\bnew\s+DatabaseSync\s*\(/;
const PRAGMAS_CALL = /\bapplySqlitePragmas\s*\(/;

describe('sqlite openers [R-28]', () => {
  it('only the enumerated modules construct a DatabaseSync, and each applies the shared pragmas', async () => {
    const allowed = new Set(OPENERS);
    const unexpected: string[] = [];
    const seen = new Set<string>();
    for (const file of await listSourceFiles()) {
      if (file.isTest) continue;
      const opens = codeLines(file.text).some((line) => OPEN_CALL.test(line));
      if (!opens) continue;
      seen.add(file.relPath);
      if (!allowed.has(file.relPath)) {
        unexpected.push(
          `${file.relPath}: opens SQLite directly; go through an existing owner or add it to OPENERS with a reason`,
        );
        continue;
      }
      if (!codeLines(file.text).some((line) => PRAGMAS_CALL.test(line))) {
        unexpected.push(`${file.relPath}: opens SQLite without applySqlitePragmas`);
      }
    }
    expect(unexpected).toEqual([]);
    expect([...allowed].filter((path) => !seen.has(path))).toEqual([]);
  });
});
