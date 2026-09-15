/**
 * Which HMAC key verifies which journal.
 *
 * A restored (or archived) `$AZIZ_HOME` is self-contained on purpose: every
 * journal's key travels with it, either as a 0600 `*-hmac.key` beside the
 * fleet journals, or inside an agent's age vault. This module is the single
 * mapping from "a journal path" to "the key that proves it" -- used by
 * `verify.ts` on an extracted archive and by `restore.ts` on what it just
 * put back, so the two checks are literally the same check.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { JOURNAL_HMAC_KEY } from '@aziz/agent-host';
import { AgeFileVault } from '@aziz/core';

/** Fleet-wide journals and the 0600 key file each is chained with. */
const FLEET_JOURNAL_KEYS: Readonly<Record<string, string>> = {
  'watch-audit.ndjson': 'watch-hmac.key',
  'admin-audit.ndjson': 'admin-hmac.key',
  'workflow-audit.ndjson': 'workflow-hmac.key',
  'company-audit.ndjson': 'company-hmac.key',
  'alerts.ndjson': 'alerts-hmac.key',
  'backup-audit.ndjson': 'backup-hmac.key',
};

/** Why a journal could not be verified -- never a silent pass. */
export type KeyLookup =
  | { kind: 'key'; key: Buffer }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'not-a-journal' };

async function readHexKey(path: string): Promise<KeyLookup> {
  try {
    const key = Buffer.from((await readFile(path, 'utf8')).trim(), 'hex');
    if (key.length !== 32) {
      return { kind: 'unavailable', reason: `${path} : cle HMAC de taille inattendue` };
    }
    return { kind: 'key', key };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'unavailable', reason: `cle absente : ${path}` };
    }
    throw error;
  }
}

/**
 * The HMAC key for `relPath` (a `$AZIZ_HOME`-relative journal path) inside
 * the home rooted at `homeDir`.
 *
 * Agent journals are chained with the key stored in that agent's age vault,
 * which is why the vault AND its `identity/age.key` must both be in the
 * backup: without the identity, `secrets.age` is an opaque blob and the
 * agent's whole audit history becomes unverifiable (see `inventory.ts`).
 */
export async function hmacKeyForJournal(homeDir: string, relPath: string): Promise<KeyLookup> {
  if (!relPath.endsWith('.ndjson')) return { kind: 'not-a-journal' };

  const fleetKey = FLEET_JOURNAL_KEYS[relPath];
  if (fleetKey !== undefined) return readHexKey(join(homeDir, fleetKey));

  // `archive/admin-audit-<iso>.ndjson` -- rotated fleet trail, same key.
  if (relPath.startsWith('archive/')) {
    const base = relPath.slice('archive/'.length);
    if (base.startsWith('admin-audit-')) return readHexKey(join(homeDir, 'admin-hmac.key'));
    const prefix = base.split('-')[0];
    if (prefix !== undefined) {
      const candidate = FLEET_JOURNAL_KEYS[`${prefix}-audit.ndjson`];
      if (candidate !== undefined) return readHexKey(join(homeDir, candidate));
    }
    return { kind: 'unavailable', reason: `archive de journal non reconnue : ${relPath}` };
  }

  const agentMatch = /^agents\/([^/]+)\/state\/(?:archive\/)?[^/]+\.ndjson$/.exec(relPath);
  if (agentMatch === null) {
    return { kind: 'unavailable', reason: `journal non reconnu : ${relPath}` };
  }
  const agent = agentMatch[1] as string;
  const agentDir = join(homeDir, 'agents', agent);
  try {
    const identity = (await readFile(join(agentDir, 'identity', 'age.key'), 'utf8')).trim();
    const vault = AgeFileVault.create({ filePath: join(agentDir, 'secrets.age'), identity });
    if (!(await vault.has(JOURNAL_HMAC_KEY))) {
      return {
        kind: 'unavailable',
        reason: `coffre de "${agent}" sans cle de journal (aucun hote n'a encore ecrit)`,
      };
    }
    return { kind: 'key', key: Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex') };
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: `coffre de "${agent}" illisible : ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
