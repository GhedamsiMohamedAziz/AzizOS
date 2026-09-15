/**
 * Opens the "company OS" engine ({@link Company}, `@aziz/company`) for an
 * operator process -- the `aziz` CLI, the supervisor (phase 3, lot F; moved
 * to `@aziz/fleet` by ADR-0019 §2, plan M2 d).
 *
 * The company spans every agent, so `company.sqlite` and its audit journal
 * live at the ROOT of `$AZIZ_HOME` -- never under a single agent's directory.
 * There is no per-company vault (agents each have their own, opened from
 * their `secrets.age`), so the journal's HMAC key is a plain 0600 file next
 * to it -- exactly the pattern `azizd` already uses for its own journal
 * (`ensureAzizdHmacKey` in `@aziz/azizd`'s `container-backend.ts`):
 * deliberately simple, protected only by the 0700 `$AZIZ_HOME` around it.
 */

import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Company, type Actor } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';

import { ensureAzizHome } from './home.js';

/** `company.sqlite`, at the root of `$AZIZ_HOME`. */
export const COMPANY_SQLITE_FILE = 'company.sqlite';
/** The company's own audit journal, next to `company.sqlite`. */
export const COMPANY_JOURNAL_FILE = 'company-audit.ndjson';
/** 0600 file holding the 32-byte HMAC key that signs {@link COMPANY_JOURNAL_FILE}. */
export const COMPANY_HMAC_KEY_FILE = 'company-hmac.key';

/**
 * Read (or create) the company journal's HMAC key. Same contract as
 * `@aziz/azizd`'s `ensureAzizdHmacKey`: a fresh 32-byte key is generated and
 * written 0600 on first use, so the audit chain is signed from its very
 * first event.
 */
export async function ensureCompanyHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, COMPANY_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

/**
 * The human operator running the CLI. `aziz`'s company/revise/rollback
 * commands only ever act as a human (revision 2, §2: an agent never revises
 * its own config, plans its own goals, or moves someone else's task).
 */
export function humanActor(): Actor {
  return { name: process.env.USER ?? 'operator', kind: 'human' };
}

/**
 * Open the {@link Company} for one CLI invocation. Ensures `$AZIZ_HOME`
 * exists first (a fresh checkout may not have run `aziz init` yet). Callers
 * MUST call `.close()` when done -- `node:sqlite` holds the file open.
 */
export async function openCompany(azizHome: string): Promise<Company> {
  await ensureAzizHome(azizHome);
  const journal = FileEventJournal.create({
    filePath: join(azizHome, COMPANY_JOURNAL_FILE),
    hmacKey: await ensureCompanyHmacKey(azizHome),
  });
  return new Company({
    dbPath: join(azizHome, COMPANY_SQLITE_FILE),
    journal,
  });
}
