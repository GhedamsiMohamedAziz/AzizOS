/**
 * Read the journal's HMAC key from an agent's vault, for the dashboard's
 * integrity display -- "la clé HMAC se dérive du coffre comme le fait le
 * CLI" (phase 6 plan revision 2 §4).
 *
 * Unlike `@aziz/agent-host`'s `ensureJournalHmacKey`, this NEVER writes: an
 * absent key means the dashboard cannot verify (surfaced as "intégrité non
 * vérifiable"), not an opportunity to mint one. Minting a key is the host's
 * job, on its own first start; a read-only dashboard must not have a write
 * path into an agent's vault, even one this narrow.
 */

import { JOURNAL_HMAC_KEY } from '@aziz/agent-host';
import type { Vault } from '@aziz/core';

/** The journal's HMAC key, or `undefined` when the vault holds none yet. */
export async function readJournalHmacKey(vault: Vault): Promise<Buffer | undefined> {
  if (!(await vault.has(JOURNAL_HMAC_KEY))) {
    return undefined;
  }
  return Buffer.from(await vault.get(JOURNAL_HMAC_KEY), 'hex');
}
