/**
 * `aziz audit tail|search|verify` -- reading back `admin-audit.ndjson`, the
 * dashboard's own audit trail (lot « P1 produit » §2).
 *
 * Same shape as `commands/journal.ts`, which does the equivalent job for an
 * AGENT's `audit.ndjson`: a bounded, read-only tail, a search, and a chain
 * verification that exits 1 when the chain is broken so a cron or a CI step
 * can act on it. The parsing, filtering and HMAC verification all come from
 * `@aziz/web`'s `admin-audit.ts` -- the exact same code the dashboard's
 * `GET /api/admin/audit` route runs, so the CLI and the page can never
 * disagree about whether the trail is intact.
 *
 * This command NEVER writes. `admin-audit.ndjson` has a single legitimate
 * writer (the live `aziz dashboard` process, `FileEventJournal`'s
 * one-writer-per-file invariant); reading it from a second process is safe,
 * appending to it is not.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ADMIN_AUDIT_MAX_BYTES,
  adminAuditFilesInOrder,
  filterAuditEntries,
  parseJournalLines,
  toAuditEntry,
  verifyAdminAuditWindow,
  type AdminAuditEntry,
  type AdminAuditQuery,
  type JournalLine,
} from '@aziz/web';
import type { Command } from 'commander';

import { pathExists, resolveAzizHome } from '../home.js';

const TAIL_DEFAULT_N = 20;

/** 0600 file holding the admin journal's HMAC key -- minted by the dashboard, never here. */
const ADMIN_HMAC_KEY_FILE = 'admin-hmac.key';

/**
 * Read the admin journal's HMAC key, or `undefined` when there is none yet.
 *
 * Deliberately a READ, unlike the dashboard's `ensureAdminHmacKey`: minting a
 * key from the CLI would let `aziz audit verify` create the very secret it is
 * supposed to check against, and would report a brand-new key as "chain
 * broken" on an existing trail. No key means "not verifiable", which is what
 * {@link registerAuditCommand}'s `verify` prints.
 */
async function readAdminHmacKey(azizHome: string): Promise<Buffer | undefined> {
  try {
    const key = Buffer.from(
      (await readFile(join(azizHome, ADMIN_HMAC_KEY_FILE), 'utf8')).trim(),
      'hex',
    );
    return key.length === 32 ? key : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Read the whole trail (archives first, then the live file), bounded by
 * {@link ADMIN_AUDIT_MAX_BYTES} in total. Files are read in full rather than
 * tail-windowed because the CLI needs the chain from its start to verify it;
 * the byte cap is what keeps an unbounded home from being read into memory.
 */
async function readTrail(azizHome: string): Promise<{ lines: JournalLine[]; truncated: boolean }> {
  const files = await adminAuditFilesInOrder(azizHome);
  const lines: JournalLine[] = [];
  let remaining = ADMIN_AUDIT_MAX_BYTES;
  let truncated = false;
  for (const file of files) {
    if (!(await pathExists(file))) continue;
    const raw = await readFile(file, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > remaining) {
      truncated = true;
      break;
    }
    remaining -= bytes;
    lines.push(...parseJournalLines(raw));
  }
  return { lines, truncated };
}

function formatEntry(entry: AdminAuditEntry): string {
  const verdict = entry.refused ? 'REFUSE' : 'ok';
  const reason = entry.reason !== undefined ? ` — ${entry.reason}` : '';
  return `${String(entry.seq)}  ${entry.ts}  ${entry.actor}  ${entry.action}  [${entry.agent}]  ${verdict}${reason}  ${entry.excerpt}`;
}

interface AuditFilterOptions {
  actor?: string;
  action?: string;
  agent?: string;
  since?: string;
  json?: boolean;
}

function queryFrom(options: AuditFilterOptions): AdminAuditQuery {
  return {
    actor: options.actor,
    action: options.action,
    agent: options.agent,
    since: options.since,
  };
}

/** Register `aziz audit tail|search|verify`. */
export function registerAuditCommand(program: Command): void {
  const audit = program
    .command('audit')
    .description("Journal d'audit d'administration (admin-audit.ndjson), en lecture seule");

  audit
    .command('tail')
    .description("Afficher les dernieres actions d'administration, de la plus recente")
    .option('--n <count>', "nombre d'entrees a afficher", String(TAIL_DEFAULT_N))
    .option('--actor <name>', "filtrer par auteur de l'entree")
    .option('--action <action>', 'filtrer par action (ex. "deploy", "persona.updated")')
    .option('--agent <name>', 'filtrer par agent vise')
    .option('--since <iso>', 'ne garder que les entrees depuis cet instant ISO-8601')
    .option('--json', 'sortie JSON')
    .action(async (options: AuditFilterOptions & { n?: string }) => {
      const azizHome = resolveAzizHome();
      const parsedN = Number.parseInt(options.n ?? String(TAIL_DEFAULT_N), 10);
      const n = Number.isInteger(parsedN) && parsedN > 0 ? parsedN : TAIL_DEFAULT_N;

      const { lines } = await readTrail(azizHome);
      const entries = filterAuditEntries(lines.map(toAuditEntry), queryFrom(options))
        .reverse()
        .slice(0, n);

      if (options.json === true) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log("Aucune entree d'audit.");
        return;
      }
      for (const entry of entries) console.log(formatEntry(entry));
    });

  audit
    .command('search')
    .description("Rechercher dans le journal d'audit (sous-chaine, insensible a la casse)")
    .argument('<query>', 'termes recherches')
    .option('--limit <n>', 'nombre maximum de resultats', '100')
    .option('--actor <name>', "filtrer par auteur de l'entree")
    .option('--action <action>', 'filtrer par action')
    .option('--agent <name>', 'filtrer par agent vise')
    .option('--since <iso>', 'ne garder que les entrees depuis cet instant ISO-8601')
    .option('--json', 'sortie JSON')
    .action(async (query: string, options: AuditFilterOptions & { limit?: string }) => {
      const azizHome = resolveAzizHome();
      const parsedLimit = Number.parseInt(options.limit ?? '100', 10);
      const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
      const needle = query.toLowerCase();

      const { lines } = await readTrail(azizHome);
      const entries = filterAuditEntries(lines.map(toAuditEntry), queryFrom(options))
        .filter((entry) =>
          `${entry.action} ${entry.agent} ${entry.actor} ${entry.reason ?? ''} ${entry.excerpt}`
            .toLowerCase()
            .includes(needle),
        )
        .reverse()
        .slice(0, limit);

      if (options.json === true) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }
      if (entries.length === 0) {
        console.log('Aucun resultat.');
        return;
      }
      for (const entry of entries) console.log(formatEntry(entry));
    });

  audit
    .command('verify')
    .description(
      "Verifier la chaine du journal d'audit d'administration (hash + HMAC). Sortie 1 si elle est rompue.",
    )
    .action(async () => {
      const azizHome = resolveAzizHome();
      const key = await readAdminHmacKey(azizHome);
      const { lines, truncated } = await readTrail(azizHome);

      if (lines.length === 0) {
        console.log("empty -- aucune entree d'audit.");
        return;
      }
      if (key === undefined) {
        console.log(
          `unverifiable -- ${ADMIN_HMAC_KEY_FILE} absent (le dashboard le cree a sa premiere ecriture).`,
        );
        return;
      }
      const verdict = verifyAdminAuditWindow(lines, key);
      if (!verdict.chainOk) {
        console.log(
          `broken -- chaine rompue a seq ${String(verdict.brokenAtSeq ?? 0)} sur ${String(lines.length)} entree(s).`,
        );
        process.exitCode = 1;
        return;
      }
      console.log(
        `ok -- ${String(lines.length)} entree(s) verifiee(s)` +
          (truncated ? ' (fenetre bornee : le debut du journal n a pas ete lu).' : '.'),
      );
    });
}
