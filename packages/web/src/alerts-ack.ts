/**
 * Alert acknowledgements -- `$AZIZ_HOME/alerts-ack.json`.
 *
 * WHY A JSON FILE AND NOT A TABLE: the alert bus is already a flat, chained
 * NDJSON journal owned by `aziz watch` (`alerts.ndjson`); `company.sqlite` is
 * the company OS's ledger and has nothing to do with supervision. Adding a
 * table there would couple two subsystems that share no lifecycle, and the
 * acknowledgement set is bounded by the number of alerts an operator has
 * actually clicked -- small, rarely written, always read whole.
 *
 * WHY THE KEY IS THE JOURNAL LINE'S `hash`: an alert has no id of its own.
 * `seq` is unique only within one file and would collide across a rotation;
 * the hash-chain entry hash is unique, stable, and already covers every field
 * of the alert, so acknowledging one is acknowledging exactly that alert and
 * not a later one that happens to look like it.
 *
 * READ-ONLY HERE. `@aziz/web` never writes: the write path is
 * `packages/cli/src/commands/alerts.ts`'s `ackAlerts`, injected into the
 * dashboard through `AdminActions` like every other mutation.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The acknowledgement store, relative to `$AZIZ_HOME`. */
export const ALERTS_ACK_FILE = 'alerts-ack.json';

export function alertsAckPath(azizHome: string): string {
  return join(azizHome, ALERTS_ACK_FILE);
}

/** One acknowledgement: when, and by whom. */
export interface AlertAck {
  at: string;
  actor: string;
}

/** `hash -> ack`. */
export type AlertAckMap = Record<string, AlertAck>;

/** Coerce arbitrary parsed JSON into an {@link AlertAckMap}, dropping anything malformed. */
export function parseAlertAcks(parsed: unknown): AlertAckMap {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  const out: AlertAckMap = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) continue;
    const record = value as Record<string, unknown>;
    const at = record['at'];
    const actor = record['actor'];
    if (typeof at !== 'string' || typeof actor !== 'string') continue;
    out[key] = { at, actor };
  }
  return out;
}

/**
 * Read the acknowledgement map. A missing, unreadable or malformed file is an
 * EMPTY map, never a throw: "nothing has been acknowledged" is the safe
 * reading -- it can only make an alert look more urgent than it is, never
 * less.
 */
export async function readAlertAcks(azizHome: string): Promise<AlertAckMap> {
  try {
    return parseAlertAcks(JSON.parse(await readFile(alertsAckPath(azizHome), 'utf8')));
  } catch {
    return {};
  }
}
