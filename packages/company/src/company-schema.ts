/**
 * The SQL of `company.sqlite`: the schema every open applies, and the
 * migrations that bring an existing file up to it (idempotent, additive,
 * run on every open). Split out of `company.ts` (ADR-0019, plan M6) with no
 * change to a single statement.
 */

import type { DatabaseSync } from 'node:sqlite';

/**
 * `goals` / `projects` column definitions, parameterised by table name because
 * {@link Company.migrate} has to CREATE them a second time under a temporary
 * name when an older file's `CHECK` predates `'cancelled'` -- SQLite cannot
 * `ALTER` a constraint, only rebuild the table. One definition, two uses, so
 * the rebuilt table cannot drift from the fresh one.
 */
function goalsTableDdl(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  why        TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('active', 'done', 'abandoned', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;
}

function projectsTableDdl(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${table} (
  id         TEXT PRIMARY KEY,
  goal_id    TEXT NOT NULL REFERENCES goals (id),
  title      TEXT NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('active', 'done', 'abandoned', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);`;
}

export const SCHEMA = `
${goalsTableDdl('goals')}

${projectsTableDdl('projects')}
CREATE INDEX IF NOT EXISTS projects_goal_idx ON projects (goal_id);

CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects (id),
  title       TEXT NOT NULL,
  description TEXT NOT NULL,
  assignee    TEXT,
  status      TEXT NOT NULL CHECK (
                status IN (
                  'backlog', 'ready', 'in_progress', 'review', 'done', 'blocked', 'cancelled'
                )
              ),
  priority    INTEGER NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks (project_id);
CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks (assignee, status);

CREATE TABLE IF NOT EXISTS task_deps (
  task_id    TEXT NOT NULL REFERENCES tasks (id),
  blocked_by TEXT NOT NULL REFERENCES tasks (id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, blocked_by)
);
CREATE INDEX IF NOT EXISTS task_deps_blocked_by_idx ON task_deps (blocked_by);

CREATE TABLE IF NOT EXISTS task_notes (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks (id),
  author  TEXT NOT NULL,
  note    TEXT NOT NULL,
  ts      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS task_notes_task_idx ON task_notes (task_id, id);

CREATE TABLE IF NOT EXISTS members (
  name       TEXT PRIMARY KEY,
  role       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('agent', 'human')),
  manager    TEXT REFERENCES members (name),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS budgets (
  agent          TEXT PRIMARY KEY,
  per_task_usd   REAL NOT NULL CHECK (per_task_usd >= 0),
  per_day_usd    REAL NOT NULL CHECK (per_day_usd >= 0),
  per_month_usd  REAL NOT NULL CHECK (per_month_usd >= 0),
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spend (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  agent   TEXT NOT NULL,
  ts      TEXT NOT NULL,
  usd     REAL NOT NULL CHECK (usd >= 0),
  task_id TEXT
);
CREATE INDEX IF NOT EXISTS spend_agent_ts_idx ON spend (agent, ts);

CREATE TABLE IF NOT EXISTS revisions (
  id      TEXT PRIMARY KEY,
  agent   TEXT NOT NULL,
  ts      TEXT NOT NULL,
  author  TEXT NOT NULL,
  yaml    TEXT NOT NULL,
  comment TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_agent_idx ON revisions (agent, ts);
`;

/**
 * Columns added to `tasks` after the table shipped (lot « Tâches ++ » §1).
 *
 * They are deliberately NOT in {@link SCHEMA}'s `CREATE TABLE`: adding them
 * there would leave a fresh database taking one code path and an existing one
 * ({@link Company.migrate}) another, and only the second would ever be
 * exercised against real data. One path, run on every open, `IF NOT EXISTS`
 * by construction -- the same posture as `@aziz/memory`'s `V2_COLUMNS`.
 */
const TASK_V2_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'due_at', ddl: 'due_at TEXT' },
  { name: 'overdue_at', ddl: 'overdue_at TEXT' },
];

/**
 * Statuses a task is FINISHED in, for dependency purposes.
 *
 * `cancelled` counts alongside `done` on purpose: a dependency that will never
 * be worked must not hold its dependents hostage for ever. Only `done`
 * produces the `company.task.unblocked` event through the normal flow (see
 * {@link Company.updateTaskStatus}); {@link Company.cancelTask} raises it too,
 * so a released dependent is announced whichever way its blocker ended.
 */

/**
 * Bring an EXISTING `company.sqlite` up to the current shape. Idempotent and
 * additive: it only ever adds a column `tasks` does not have yet, so running
 * it on every open costs one `PRAGMA table_info` and nothing else, and a
 * database written by an older AZIZ opens without a dump/restore.
 *
 * `CREATE TABLE IF NOT EXISTS` in {@link SCHEMA} already covers new TABLES
 * (`task_deps`); this covers new COLUMNS, which that statement cannot.
 */
export function migrateCompanySchema(db: DatabaseSync): void {
  const existing = new Set(
    (db.prepare('PRAGMA table_info(tasks)').all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );
  for (const column of TASK_V2_COLUMNS) {
    if (!existing.has(column.name)) {
      db.exec(`ALTER TABLE tasks ADD COLUMN ${column.ddl}`);
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS tasks_due_idx ON tasks (due_at, status)');
  migrateStatusChecks(db);
}

/**
 * Incident 2026-09-14: a `company.sqlite` created before `cancelled` joined
 * the goal/project statuses still carries the old three-value `CHECK`, and
 * `CREATE TABLE IF NOT EXISTS` never touches it -- so the dashboard's
 * "annuler cet objectif" failed with `CHECK constraint failed: status IN
 * ('active', 'done', 'abandoned')` on every real installation older than
 * that change, while every fresh test database passed. SQLite cannot alter a
 * constraint, so the table is rebuilt the documented way (create under a
 * temporary name, copy, drop, rename), rows and ids untouched, inside one
 * transaction with foreign keys off for its duration. Idempotent: the
 * rebuild runs only while the stored DDL lacks the `'cancelled'` value.
 */
function migrateStatusChecks(db: DatabaseSync): void {
  const stale = (table: string): boolean => {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) as { sql: string } | undefined;
    return row !== undefined && !row.sql.includes("'cancelled'");
  };
  const rebuilds: Array<{ table: string; ddl: (name: string) => string; columns: string }> = [
    {
      table: 'goals',
      ddl: goalsTableDdl,
      columns: 'id, title, why, status, created_at, updated_at',
    },
    {
      table: 'projects',
      ddl: projectsTableDdl,
      columns: 'id, goal_id, title, status, created_at, updated_at',
    },
  ].filter((entry) => stale(entry.table));
  if (rebuilds.length === 0) {
    return;
  }
  // `PRAGMA foreign_keys` is a no-op inside a transaction, hence outside it.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { table, ddl, columns } of rebuilds) {
        const tmp = `${table}_v2_rebuild`;
        db.exec(`DROP TABLE IF EXISTS ${tmp}`);
        db.exec(ddl(tmp));
        db.exec(`INSERT INTO ${tmp} (${columns}) SELECT ${columns} FROM ${table}`);
        db.exec(`DROP TABLE ${table}`);
        db.exec(`ALTER TABLE ${tmp} RENAME TO ${table}`);
      }
      // Dropping `projects` dropped its index with it.
      db.exec('CREATE INDEX IF NOT EXISTS projects_goal_idx ON projects (goal_id)');
      const violations = db.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0) {
        throw new Error(
          `company.sqlite: rebuild des statuts refuse, ${String(violations.length)} reference(s) orpheline(s)`,
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
