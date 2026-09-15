/**
 * Ordered, idempotent migrations of `$AZIZ_HOME`, with their applied state in
 * `$AZIZ_HOME/migrations.json`.
 *
 * ─── WHY THIS EXISTS AT ALL ────────────────────────────────────────────────
 *
 * AZIZ already migrates itself, implicitly: `SqliteMemoryBackend` adds its v2
 * columns and rebuilds the `scope` CHECK on open, `WorkflowStore` creates
 * `engine_state` on open, `users.json` carries a `version: 1`. That works
 * because every one of those files has an owner that opens it. It stops
 * working the moment a change concerns a file NOBODY opens on the upgrade
 * path -- and it is invisible: an operator upgrading a fleet has no way to
 * see what changed in their home, or to know whether it changed at all.
 *
 * So this registry does two things. It RECORDS the migrations that already
 * happen implicitly (below, as `legacy: true` entries) so `migrations.json`
 * is a truthful list of the home's state rather than a list that starts empty
 * and pretends nothing came before. And it gives every FUTURE change one
 * place to live, with the two properties that make an upgrade safe:
 *
 *  - IDEMPOTENT. `run()` applied twice must equal `run()` applied once.
 *    Every migration below is written that way and the test proves it by
 *    running the whole registry twice against one real home.
 *  - DECIDABLE. `appliesTo()` inspects the HOME, not the ledger. A migration
 *    whose effect is already present reports "not applicable" even if
 *    `migrations.json` was lost -- which is what makes the ledger a record
 *    rather than a source of truth that could drift from reality.
 *
 * `aziz upgrade` runs them after the build and before restarting anything.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { applySqlitePragmas } from '@aziz/core';

import { listAgentNames, pathExists } from '../home.js';

/** `migrations.json`, relative to `$AZIZ_HOME`. */
export const MIGRATIONS_FILE = 'migrations.json';

/** One recorded application. */
export interface AppliedMigration {
  id: string;
  appliedAt: string;
  /** `true` when the entry was recorded as pre-existing rather than actually executed. */
  baseline: boolean;
}

/** `migrations.json`'s shape. */
export interface MigrationsLedger {
  version: 1;
  applied: AppliedMigration[];
}

/** One migration in the ordered registry. */
export interface Migration {
  /** Stable, never reused, sorted by it: `NNNN-slug`. */
  id: string;
  description: string;
  /**
   * `true` when this migration only RECORDS something the running code
   * already does on its own (see the module doc). A legacy migration whose
   * `appliesTo` is false is written to the ledger as a baseline entry.
   */
  legacy: boolean;
  /** Does this home still need it? Inspects the home, never the ledger. */
  appliesTo: (azizHome: string) => Promise<boolean>;
  /** Apply it. Must be safe to call twice. */
  run: (azizHome: string) => Promise<void>;
}

/** Open a home database the way every other opener in this codebase does. */
function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  applySqlitePragmas(db);
  return db;
}

/** Column names of `table` in the database at `path`, or `null` when the file/table is absent. */
async function columnsOf(path: string, table: string): Promise<Set<string> | null> {
  if (!(await pathExists(path))) return null;
  const db = open(path);
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return rows.length === 0 ? null : new Set(rows.map((row) => row.name));
  } finally {
    db.close();
  }
}

/** The `CREATE TABLE` text of `table`, or `null`. */
async function ddlOf(path: string, table: string): Promise<string | null> {
  if (!(await pathExists(path))) return null;
  const db = open(path);
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { sql?: unknown } | undefined;
    return typeof row?.['sql'] === 'string' ? row['sql'] : null;
  } finally {
    db.close();
  }
}

/** Every `memory.sqlite` in the home: each agent's, plus the shared team one. */
async function memoryDatabases(azizHome: string): Promise<string[]> {
  const paths: string[] = [join(azizHome, 'memory', 'team.sqlite')];
  for (const name of await listAgentNames(azizHome)) {
    paths.push(join(azizHome, 'agents', name, 'state', 'memory.sqlite'));
  }
  return paths;
}

/** Open every existing memory database once -- which IS the memory migration. */
async function openEveryMemoryDatabase(azizHome: string): Promise<void> {
  // Opening the store IS the migration (`SqliteMemoryBackend.migrate()`), and
  // reusing it is the only way to be sure the columns, the CHECK, the FTS
  // index and its triggers all end up consistent with each other -- a second
  // copy of that SQL here would be a second thing to keep correct.
  const { SqliteMemoryBackend } = await import('@aziz/memory');
  for (const path of await memoryDatabases(azizHome)) {
    if (!(await pathExists(path))) continue;
    new SqliteMemoryBackend(path).close();
  }
}

/** The v2 columns `SqliteMemoryBackend` adds on open. Kept in sync with `@aziz/memory`. */
const MEMORY_V2_COLUMNS = [
  'created_at',
  'last_recalled_at',
  'recall_count',
  'source',
  'pinned',
] as const;

/**
 * THE REGISTRY. Ordered; never reorder, never reuse an id.
 *
 * The four entries below are the migrations the code already performs on its
 * own, recensed here (`legacy: true`) so `migrations.json` describes the
 * whole history of a home and not only what happened after this file existed.
 * Each still carries a REAL `appliesTo`: on a home old enough to predate the
 * implicit migration and never opened since, they genuinely apply.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001-memory-v2-columns',
    description:
      'memoire v2 : colonnes created_at/last_recalled_at/recall_count/source/pinned sur entries',
    legacy: true,
    appliesTo: async (azizHome) => {
      for (const path of await memoryDatabases(azizHome)) {
        const columns = await columnsOf(path, 'entries');
        if (columns === null) continue;
        if (MEMORY_V2_COLUMNS.some((column) => !columns.has(column))) return true;
      }
      return false;
    },
    run: openEveryMemoryDatabase,
  },
  {
    id: '0002-memory-team-scope',
    description: "memoire v2 : CHECK de scope etendu au perimetre partage 'team'",
    legacy: true,
    appliesTo: async (azizHome) => {
      for (const path of await memoryDatabases(azizHome)) {
        const ddl = await ddlOf(path, 'entries');
        if (ddl !== null && !ddl.includes("'team'")) return true;
      }
      return false;
    },
    run: openEveryMemoryDatabase,
  },
  {
    id: '0003-users-json-v1',
    description: 'utilisateurs & roles : users.json au format { version: 1, users: [] }',
    legacy: true,
    appliesTo: async (azizHome) => {
      const path = join(azizHome, 'users.json');
      if (!(await pathExists(path))) return false;
      try {
        const parsed = JSON.parse(await readFile(path, 'utf8')) as { version?: unknown };
        return parsed.version !== 1;
      } catch {
        // Unreadable is a different problem, and not one a migration should
        // "fix" by overwriting a file that may hold the only copy of an
        // operator's accounts.
        return false;
      }
    },
    run: async (azizHome) => {
      const path = join(azizHome, 'users.json');
      const parsed = JSON.parse(await readFile(path, 'utf8')) as {
        version?: unknown;
        users?: unknown;
      };
      if (parsed.version === 1) return;
      const users = Array.isArray(parsed.users) ? parsed.users : [];
      await writeFile(path, `${JSON.stringify({ version: 1, users }, null, 2)}\n`, { mode: 0o600 });
    },
  },
  {
    id: '0004-workflows-engine-state',
    description: 'workflows : table engine_state (curseur du moteur) dans workflows.sqlite',
    legacy: true,
    appliesTo: async (azizHome) => {
      const path = join(azizHome, 'workflows.sqlite');
      if (!(await pathExists(path))) return false;
      return (await ddlOf(path, 'engine_state')) === null;
    },
    run: async (azizHome) => {
      const path = join(azizHome, 'workflows.sqlite');
      if (!(await pathExists(path))) return;
      const db = open(path);
      try {
        // The exact DDL `WorkflowStore` creates on open. Written here rather
        // than by opening the store because the store also wants a full,
        // valid `workflows/` directory, which a bare upgrade need not have.
        db.exec(`CREATE TABLE IF NOT EXISTS engine_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`);
      } finally {
        db.close();
      }
    },
  },
];

/** Read `migrations.json`, or an empty ledger. */
export async function readMigrationsLedger(azizHome: string): Promise<MigrationsLedger> {
  try {
    const parsed = JSON.parse(
      await readFile(join(azizHome, MIGRATIONS_FILE), 'utf8'),
    ) as MigrationsLedger;
    if (parsed.version === 1 && Array.isArray(parsed.applied)) return parsed;
  } catch {
    // Absent or unreadable: an empty ledger is correct, because `appliesTo`
    // reads the HOME. A lost ledger costs a re-check, never a re-apply.
  }
  return { version: 1, applied: [] };
}

async function writeMigrationsLedger(azizHome: string, ledger: MigrationsLedger): Promise<void> {
  await writeFile(join(azizHome, MIGRATIONS_FILE), `${JSON.stringify(ledger, null, 2)}\n`, {
    mode: 0o600,
  });
}

/** What one migration did (or did not do) during a run. */
export interface MigrationOutcome {
  id: string;
  description: string;
  /**
   * `applied` -- it was needed and ran. `baseline` -- not needed, recorded as
   * pre-existing (legacy entries on a modern home). `skipped` -- already in
   * the ledger. `failed` -- it threw; the run stops there.
   */
  status: 'applied' | 'baseline' | 'skipped' | 'failed';
  error?: string;
}

export interface RunMigrationsResult {
  outcomes: MigrationOutcome[];
  applied: number;
  /** `false` as soon as one migration threw. */
  ok: boolean;
}

/**
 * Run every migration the home still needs, in order, recording each in
 * `migrations.json`.
 *
 * `dryRun` reports exactly the same outcomes without executing or recording
 * anything -- which is what `aziz upgrade --dry-run` prints.
 */
export async function runMigrations(
  azizHome: string,
  options: { dryRun?: boolean; now?: Date } = {},
): Promise<RunMigrationsResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const ledger = await readMigrationsLedger(azizHome);
  const alreadyApplied = new Set(ledger.applied.map((entry) => entry.id));

  const outcomes: MigrationOutcome[] = [];
  let applied = 0;
  let ok = true;

  for (const migration of MIGRATIONS) {
    if (alreadyApplied.has(migration.id)) {
      outcomes.push({ id: migration.id, description: migration.description, status: 'skipped' });
      continue;
    }

    let needed: boolean;
    try {
      needed = await migration.appliesTo(azizHome);
    } catch (error) {
      ok = false;
      outcomes.push({
        id: migration.id,
        description: migration.description,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }

    if (!needed) {
      outcomes.push({ id: migration.id, description: migration.description, status: 'baseline' });
      if (!dryRun) {
        ledger.applied.push({ id: migration.id, appliedAt: now.toISOString(), baseline: true });
      }
      continue;
    }

    if (dryRun) {
      outcomes.push({ id: migration.id, description: migration.description, status: 'applied' });
      applied += 1;
      continue;
    }

    try {
      await migration.run(azizHome);
    } catch (error) {
      ok = false;
      outcomes.push({
        id: migration.id,
        description: migration.description,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      break;
    }
    ledger.applied.push({ id: migration.id, appliedAt: now.toISOString(), baseline: false });
    outcomes.push({ id: migration.id, description: migration.description, status: 'applied' });
    applied += 1;
  }

  if (!dryRun) await writeMigrationsLedger(azizHome, ledger);
  return { outcomes, applied, ok };
}
