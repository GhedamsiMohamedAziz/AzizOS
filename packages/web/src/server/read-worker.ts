/**
 * Le fil qui lit `company.sqlite`, et le SEUL endroit du dashboard où un
 * `DatabaseSync` s'ouvre en lecture.
 *
 * Il tourne dans un `worker_threads` Worker, donc sa boucle d'événements n'est
 * pas celle du serveur : quand `node:sqlite` bloque ici — parce qu'un hôte
 * tient un verrou d'écriture sur la base partagée —, le serveur continue de
 * répondre. C'est toute la raison d'être de ce fichier ; voir `read-store.ts`
 * pour la cause racine.
 *
 * Le protocole est volontairement étroit : `{ id, query, params }` où `query`
 * est le NOM d'une des lectures de {@link QUERIES}, jamais du SQL envoyé par
 * l'appelant. Le fil principal ne peut donc pas demander autre chose que ce
 * que les routes ont besoin de lire, et chaque lecture nommée s'exécute sur
 * UNE connexion — ce qui donne au tableau de bord un instantané cohérent
 * plutôt que quatre lectures pouvant tomber de part et d'autre d'une écriture.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

import { applySqlitePragmas } from '@aziz/core';

/**
 * `node:sqlite`'s `DatabaseSyncOptions.readOnly` (Node >= 22.14 runtime,
 * verified against the pinned Node version) is not yet in this repo's
 * `@types/node` -- the option works at runtime but isn't in the shipped
 * `.d.ts`. Widening the constructor's option type locally (rather than
 * bumping `@types/node` repo-wide) keeps this a one-line, reviewable cast.
 */
type DatabaseSyncOptionsWithReadOnly = ConstructorParameters<typeof DatabaseSync>[1] & {
  readOnly?: boolean;
};

/**
 * `company.sqlite` runs in WAL mode: a plain `readOnly: true` open still
 * creates `-wal`/`-shm` next to it on the very first read (verified against
 * the pinned Node version), because a WAL-mode reader normally has to be
 * ready to see (and would take part in checkpointing) an in-flight writer.
 * `?mode=ro&immutable=1` on the connection URI tells SQLite this handle will
 * NEVER see the database change underneath it, which skips that machinery
 * entirely -- no `-wal`, no `-shm`, ever, even on a database that already
 * has rows.
 *
 * The trade-off is NOT just a transiently stale read: `immutable=1` means
 * every connection opened this way reads ONLY the main database file and
 * never merges the `-wal` file's un-checkpointed pages, by design. So the
 * open mode is decided by what is actually on disk:
 *
 * - a `-wal` file exists next to the database => a live (or unclean) writer
 *   already created the WAL side files, so a plain read-only connection
 *   reads through the WAL and creates NOTHING new (the invariant this module
 *   defends was never "no WAL involvement", it was "the dashboard must not
 *   PLANT `-wal`/`-shm` next to a database it does not own");
 * - no `-wal` => nothing is writing; `immutable=1` stays the right call and
 *   keeps the zero-side-files guarantee on a quiescent database.
 */
function openCompanyReadOnly(dbPath: string): DatabaseSync {
  const readOnlyOptions: DatabaseSyncOptionsWithReadOnly = { readOnly: true };
  const url = new URL(pathToFileURL(dbPath).href);
  url.searchParams.set('mode', 'ro');
  if (!exists(`${dbPath}-wal`)) url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url.href, readOnlyOptions);
  // Le `busy_timeout` par DÉFAUT, celui des écrivains : ici l'attente ne
  // bloque que ce fil, alors que la version précédente devait le raccourcir à
  // 250 ms pour ne pas geler le serveur — et abandonnait donc des lectures qui
  // auraient abouti.
  applySqlitePragmas(db, { readOnly: true });
  // Défense en profondeur, par-dessus l'ouverture read-only, au cas où un
  // `node:sqlite` futur laisserait tomber la garantie à l'ouverture.
  db.exec('PRAGMA query_only = ON');
  return db;
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `PRAGMA table_info` : la colonne existe-t-elle ? Une base plus ancienne n'a ni `due_at` ni `task_deps`. */
function tableHasColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
    return rows.some((row) => row.name === column);
  } catch {
    return false;
  }
}

function tableExists(db: DatabaseSync, table: string): boolean {
  try {
    return (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !==
      undefined
    );
  } catch {
    return false;
  }
}

const SPEND_SQL = 'SELECT agent, ts, usd FROM spend ORDER BY ts ASC, id ASC';

/**
 * Les lectures nommées, une fonction par entrée de `ReadStore`. Chacune reçoit
 * une connexion fraîche que l'appelant referme : c'est ce que faisaient déjà
 * les routes, à ceci près que l'ouverture elle-même se paie désormais ici.
 */
const QUERIES: Record<string, (db: DatabaseSync, params: never) => unknown> = {
  spend: (db) => ({ available: true, spend: db.prepare(SPEND_SQL).all() }),

  budgets: (db) => ({
    available: true,
    spend: db.prepare(SPEND_SQL).all(),
    budgets: db
      .prepare('SELECT agent, per_task_usd, per_day_usd, per_month_usd FROM budgets')
      .all(),
  }),

  companyOverview: (
    db,
    params: {
      openStatuses: string[];
      includeCancelled: boolean;
      includeDone: boolean;
      doneLimit: number;
    },
  ) => {
    const dueColumn = tableHasColumn(db, 'tasks', 'due_at') ? ', due_at' : '';
    const goals = params.includeCancelled
      ? db
          .prepare(
            "SELECT id, title, why, status FROM goals WHERE status IN ('active', 'cancelled') ORDER BY created_at ASC",
          )
          .all()
      : db
          .prepare(
            "SELECT id, title, why, status FROM goals WHERE status = 'active' ORDER BY created_at ASC",
          )
          .all();
    const projects = params.includeCancelled
      ? db.prepare('SELECT id, goal_id, title, status FROM projects ORDER BY created_at ASC').all()
      : db
          .prepare(
            "SELECT id, goal_id, title, status FROM projects WHERE status != 'cancelled' ORDER BY created_at ASC",
          )
          .all();
    const statuses = params.includeCancelled
      ? [...params.openStatuses, 'cancelled']
      : params.openStatuses;
    let tasks = db
      .prepare(
        `SELECT id, project_id, title, status, assignee, priority, updated_at${dueColumn} FROM tasks
           WHERE status IN (${statuses.map(() => '?').join(', ')})
           ORDER BY updated_at DESC`,
      )
      .all(...statuses);
    if (params.includeDone) {
      tasks = tasks.concat(
        db
          .prepare(
            `SELECT id, project_id, title, status, assignee, priority, updated_at${dueColumn} FROM tasks
               WHERE status = 'done'
               ORDER BY updated_at DESC
               LIMIT ?`,
          )
          .all(params.doneLimit),
      );
    }
    const deps = tableExists(db, 'task_deps')
      ? db
          .prepare(
            `SELECT d.task_id, d.blocked_by FROM task_deps d
               JOIN tasks t ON t.id = d.blocked_by
              WHERE t.status NOT IN ('done', 'cancelled')
              ORDER BY d.created_at ASC`,
          )
          .all()
      : [];
    return { available: true, goals, projects, tasks, deps };
  },

  agentNow: (
    db,
    params: { agent: string; statuses: string[]; dayStart: string; monthStart: string },
  ) => {
    const task =
      db
        .prepare(
          `SELECT id, project_id, title, status, updated_at FROM tasks
             WHERE assignee = ? AND status IN (${params.statuses.map(() => '?').join(', ')})
             ORDER BY CASE status WHEN 'in_progress' THEN 0 ELSE 1 END, updated_at DESC
             LIMIT 1`,
        )
        .get(params.agent, ...params.statuses) ?? null;
    const sums = db
      .prepare(
        `SELECT
             COALESCE(SUM(CASE WHEN ts >= ? THEN usd ELSE 0 END), 0) AS day,
             COALESCE(SUM(CASE WHEN ts >= ? THEN usd ELSE 0 END), 0) AS month
           FROM spend WHERE agent = ?`,
      )
      .get(params.dayStart, params.monthStart, params.agent) as
      { day: number; month: number } | undefined;
    return { available: true, task, dayUsd: sums?.day ?? 0, monthUsd: sums?.month ?? 0 };
  },

  setupStatus: (db) => ({
    available: true,
    firstTaskAssigned:
      db.prepare('SELECT 1 FROM tasks WHERE assignee IS NOT NULL LIMIT 1').get() !== undefined,
  }),

  companyTimeline: (db, params: { project: string | null; limit: number }) => {
    const hasDue = tableHasColumn(db, 'tasks', 'due_at');
    const hasDeps = tableExists(db, 'task_deps');
    const projects = db
      .prepare(
        "SELECT id, goal_id, title, status FROM projects WHERE status != 'cancelled' ORDER BY created_at ASC",
      )
      .all();
    const columns = `id, project_id, title, status, assignee, priority, created_at, updated_at${
      hasDue ? ', due_at' : ''
    }`;
    const tasks = (
      params.project === null
        ? db
            .prepare(`SELECT ${columns} FROM tasks ORDER BY created_at DESC LIMIT ?`)
            .all(params.limit)
        : db
            .prepare(
              `SELECT ${columns} FROM tasks WHERE project_id = ? ORDER BY created_at DESC LIMIT ?`,
            )
            .all(params.project, params.limit)
    ).reverse();
    const deps = hasDeps ? db.prepare('SELECT task_id, blocked_by FROM task_deps').all() : [];
    return { available: true, projects, tasks, deps };
  },
};

/** Ce que rend une lecture quand la base n'existe pas encore : une flotte neuve, pas une panne. */
const ABSENT: Record<string, unknown> = {
  spend: { available: false, spend: [] },
  budgets: { available: false, spend: [], budgets: [] },
  companyOverview: { available: false, goals: [], projects: [], tasks: [], deps: [] },
  agentNow: { available: false, task: null, dayUsd: 0, monthUsd: 0 },
  setupStatus: { available: false, firstTaskAssigned: false },
  companyTimeline: { available: false, projects: [], tasks: [], deps: [] },
};

const port = parentPort;
if (port === null) throw new Error('read-worker doit tourner dans un worker_threads Worker');

const dbPath = join((workerData as { azizHome: string }).azizHome, 'company.sqlite');

// « Je suis chargé. » Le serveur attend ce signal avant d'accepter la moindre
// requête : créer un Worker, c'est créer un fil ET y charger ce module et ses
// dépendances, ce qui prend bien plus que les 250 ms qu'une lecture s'autorise.
// Payer ce démarrage sur le dos de la première requête ferait répondre 503 à un
// dashboard parfaitement disponible.
port.postMessage({ id: '', ready: true });

port.on('message', (request: { id: string; query: string; params: unknown }) => {
  const run = QUERIES[request.query];
  if (run === undefined) {
    port.postMessage({
      id: request.id,
      error: { name: 'UnknownReadError', message: `lecture inconnue : ${request.query}` },
    });
    return;
  }
  if (!exists(dbPath)) {
    port.postMessage({ id: request.id, rows: ABSENT[request.query] });
    return;
  }
  let db: DatabaseSync | undefined;
  try {
    db = openCompanyReadOnly(dbPath);
    port.postMessage({ id: request.id, rows: run(db, request.params as never) });
  } catch (error) {
    // Une écriture concurrente, ou une base écrite par un AZIZ plus ancien :
    // la route décide quoi en faire (elle rend « disponible mais vide »), et
    // ce fil se contente de rapporter fidèlement l'échec.
    port.postMessage({
      id: request.id,
      error: {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      },
    });
  } finally {
    db?.close();
  }
});
