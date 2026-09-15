/**
 * `applySqlitePragmas`, contre de VRAIES bases `node:sqlite` sur disque.
 *
 * Le mode journal n'était vérifié nulle part : le module affirmait « WAL est
 * posé », et l'incident du lot « robustesse » a commencé par la question « les
 * bases sont-elles vraiment en WAL ? ». Une affirmation qu'aucun test ne tient
 * est une hypothèse. On l'ancre ici, sur une base neuve ET sur une base qui
 * existe déjà — c'est le second cas qui compte en production, puisque
 * `company.sqlite` est rouverte des dizaines de fois par jour.
 */

import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  applySqlitePragmas,
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  isSqliteBusyError,
  readJournalMode,
} from './sqlite.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-core-sqlite-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function busyTimeout(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA busy_timeout').get() as { timeout?: unknown } | undefined;
  return typeof row?.timeout === 'number' ? row.timeout : -1;
}

describe('applySqlitePragmas', () => {
  it('met une base NEUVE en WAL et pose le delai d’attente par defaut', () => {
    const db = new DatabaseSync(join(dir, 'neuve.sqlite'));
    try {
      applySqlitePragmas(db);
      expect(readJournalMode(db)).toBe('wal');
      expect(busyTimeout(db)).toBe(DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
    } finally {
      db.close();
    }
  });

  it('est idempotent sur une base EXISTANTE deja en WAL', () => {
    const path = join(dir, 'existante.sqlite');
    const first = new DatabaseSync(path);
    applySqlitePragmas(first);
    first.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    first.exec('INSERT INTO t (id) VALUES (1)');
    first.close();

    const second = new DatabaseSync(path);
    try {
      applySqlitePragmas(second);
      expect(readJournalMode(second)).toBe('wal');
      // Reappliquer ne doit rien casser ni rien perdre.
      applySqlitePragmas(second);
      expect(readJournalMode(second)).toBe('wal');
      expect((second.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n).toBe(1);
    } finally {
      second.close();
    }
  });

  it('ramene en WAL une base laissee en mode rollback par un autre outil', () => {
    const path = join(dir, 'rollback.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec('PRAGMA journal_mode = DELETE');
    legacy.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    expect(readJournalMode(legacy)).toBe('delete');
    legacy.close();

    const db = new DatabaseSync(path);
    try {
      applySqlitePragmas(db);
      expect(readJournalMode(db)).toBe('wal');
    } finally {
      db.close();
    }
  });

  it('laisse le mode journal tranquille pour un lecteur, et accepte un delai court', () => {
    const path = join(dir, 'lecture.sqlite');
    const writer = new DatabaseSync(path);
    applySqlitePragmas(writer);
    writer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    writer.close();

    const reader = new DatabaseSync(path);
    try {
      applySqlitePragmas(reader, { readOnly: true, busyTimeoutMs: 250 });
      expect(busyTimeout(reader)).toBe(250);
      // Le fichier reste en WAL : c'est une propriete du FICHIER, pas de la
      // connexion, et un lecteur n'a pas a y toucher.
      expect(readJournalMode(reader)).toBe('wal');
    } finally {
      reader.close();
    }
  });
});

describe('isSqliteBusyError', () => {
  it('reconnait le vrai message que node:sqlite produit sur un verrou tenu', () => {
    const path = join(dir, 'verrou.sqlite');
    const owner = new DatabaseSync(path);
    applySqlitePragmas(owner);
    owner.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    // Le verrou EXCLUSIF est celui qui bloque meme un lecteur WAL.
    owner.exec('PRAGMA locking_mode = EXCLUSIVE');
    owner.exec('BEGIN IMMEDIATE');
    owner.exec('INSERT INTO t (id) VALUES (1)');

    const other = new DatabaseSync(path);
    let caught: unknown;
    try {
      applySqlitePragmas(other, { readOnly: true, busyTimeoutMs: 50 });
      other.prepare('SELECT COUNT(*) AS n FROM t').get();
    } catch (error) {
      caught = error;
    } finally {
      other.close();
      owner.exec('COMMIT');
      owner.close();
    }

    expect(caught).toBeInstanceOf(Error);
    expect(isSqliteBusyError(caught)).toBe(true);
  });

  it('ne prend pas une erreur quelconque pour un verrou', () => {
    expect(isSqliteBusyError(new Error('no such table: t'))).toBe(false);
  });
});

/** Every mode bit outside the owner's, which must all be zero (M10 suite). */
async function otherBits(path: string): Promise<number> {
  return (await stat(path)).mode & 0o077;
}

describe('applySqlitePragmas et les modes de fichier (M10)', () => {
  // The umask is what made this a finding at all: under 0077 the files would
  // already be 0600 by accident. 022 is the default on macOS and on every
  // distribution this runs on, so it is the case worth proving.
  let previousUmask = 0;
  beforeEach(() => {
    previousUmask = process.umask(0o022);
  });
  afterEach(() => {
    process.umask(previousUmask);
  });

  it('force 0600 sur la base ET sur ses compagnons -wal / -shm', async () => {
    const dbPath = join(dir, 'company.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      applySqlitePragmas(db, { dbPath });
      // Une vraie ecriture, pour que WAL materialise reellement -wal et -shm.
      db.exec('CREATE TABLE t (a TEXT)');
      db.exec("INSERT INTO t VALUES ('x')");
      // Les pragmas sont reappliques a chaque ouverture : c'est la seconde
      // ouverture qui rattrape les compagnons crees par la premiere.
      applySqlitePragmas(db, { dbPath });

      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      for (const companion of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        expect(await otherBits(companion)).toBe(0);
      }
    } finally {
      db.close();
    }
  });

  it("n'echoue pas quand le chemin est omis, ':memory:' ou introuvable", () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(() => {
        applySqlitePragmas(db);
      }).not.toThrow();
      expect(() => {
        applySqlitePragmas(db, { dbPath: ':memory:' });
      }).not.toThrow();
      expect(() => {
        applySqlitePragmas(db, { dbPath: join(dir, 'jamais-cree.sqlite') });
      }).not.toThrow();
    } finally {
      db.close();
    }
  });

  it('resserre un fichier deja cree en 0644', async () => {
    const dbPath = join(dir, 'legacy.sqlite');
    // Une base « historique » : creee sans le correctif, donc en 0644.
    const first = new DatabaseSync(dbPath);
    first.exec('CREATE TABLE t (a TEXT)');
    first.close();
    expect(await otherBits(dbPath)).not.toBe(0);

    const second = new DatabaseSync(dbPath);
    try {
      applySqlitePragmas(second, { dbPath });
      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
    } finally {
      second.close();
    }
  });
});
