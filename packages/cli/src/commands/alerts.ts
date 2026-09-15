/**
 * `aziz alerts list|test` (phase 8, monitoring 24/7).
 *
 * `alerts.ndjson` is `aziz watch`'s own alert journal (`@aziz/agent-host`'s
 * `alerts.ts`, `emitAlert`) -- this command only reads it back (`list`), or
 * emits one real "operator test" alert through the exact same code path
 * (`test`), which is the one legitimate way to fire an alert outside of a
 * running `aziz watch` (see `alerts.ts`'s module doc: watch is the sole
 * steady-state writer, this is the one manual exception).
 */

import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';

import { alertsJournalPath, emitAlert } from '@aziz/agent-host';
import { alertsAckPath, readAlertAcks } from '@aziz/web';
import type { Command } from 'commander';

import { humanActor } from '../company-store.js';
import { pathExists, resolveAzizHome } from '../home.js';
import { readTailLines } from '../tail-read.js';

const TAIL_DEFAULT_N = 20;

interface AlertListEntry {
  /** The journal entry's own `hash` -- the stable id an acknowledgement is keyed on. */
  id: string;
  seq: number;
  ts: string;
  severity: string;
  kind: string;
  agent: string | null;
  title: string;
  detail: string;
  acked: boolean;
}

interface StoredAlertLine {
  seq: number;
  ts: string;
  hash?: unknown;
  data: {
    severity?: unknown;
    kind?: unknown;
    agent?: unknown;
    title?: unknown;
    detail?: unknown;
  };
}

function toAlertListEntry(line: StoredAlertLine, acked: boolean): AlertListEntry {
  const data = line.data;
  return {
    id: typeof line.hash === 'string' ? line.hash : '',
    seq: line.seq,
    ts: line.ts,
    severity: typeof data.severity === 'string' ? data.severity : 'inconnue',
    kind: typeof data.kind === 'string' ? data.kind : 'inconnu',
    agent: typeof data.agent === 'string' ? data.agent : null,
    title: typeof data.title === 'string' ? data.title : '',
    detail: typeof data.detail === 'string' ? data.detail : '',
    acked,
  };
}

/** Bounded read of the last `n` alerts, newest first. Never the whole file. */
export async function tailAlerts(azizHome: string, n: number): Promise<AlertListEntry[]> {
  const path = alertsJournalPath(azizHome);
  if (!(await pathExists(path))) return [];
  const [lines, acks] = await Promise.all([readTailLines(path, n), readAlertAcks(azizHome)]);
  return lines
    .map((line) => JSON.parse(line) as StoredAlertLine)
    .map((line) =>
      toAlertListEntry(line, typeof line.hash === 'string' && acks[line.hash] !== undefined),
    )
    .reverse();
}

/**
 * Acknowledge alerts -- the write half of `$AZIZ_HOME/alerts-ack.json`
 * (`@aziz/web`'s `alerts-ack.ts` owns the read half and the file's shape).
 *
 * Shared by `aziz alerts ack` and the dashboard's `POST
 * /api/admin/alerts/ack`, so there is exactly one writer of that file. The
 * read-modify-write is not locked: acknowledgement is idempotent and
 * additive (a lost concurrent ack means an alert stays visible, never that
 * one silently disappears), and the file is written atomically (tmp +
 * rename) so a crash mid-write can never leave a half-parsed map behind.
 *
 * `ids` are journal entry hashes; an id that matches no alert is stored
 * anyway rather than rejected -- verifying it would mean reading the whole
 * alert journal on every click, and an orphan key is inert.
 */
export async function ackAlerts(
  azizHome: string,
  ids: readonly string[],
  actor: string,
): Promise<{ ok: boolean; acked: number; error?: string }> {
  const clean = ids.filter((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id));
  if (clean.length === 0) {
    return { ok: false, acked: 0, error: "aucun identifiant d'alerte valide" };
  }
  const existing = await readAlertAcks(azizHome);
  const at = new Date().toISOString();
  let acked = 0;
  for (const id of clean) {
    if (existing[id] !== undefined) continue;
    existing[id] = { at, actor };
    acked += 1;
  }
  const path = alertsAckPath(azizHome);
  const tmpPath = `${path}.tmp-${String(process.pid)}-${String(Date.now())}`;
  await writeFile(tmpPath, `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });
  await rename(tmpPath, path);
  return { ok: true, acked };
}

interface AlertsListOptions {
  n?: string;
  json?: boolean;
}

/** Register `aziz alerts list|test`. */
export function registerAlertsCommand(program: Command): void {
  const alerts = program.command('alerts').description('Alertes operateur (aziz watch)');

  alerts
    .command('list')
    .description('Afficher les dernieres alertes (lecture bornee de alerts.ndjson)')
    .option('--n <count>', "nombre d'alertes a afficher", String(TAIL_DEFAULT_N))
    .option('--json', 'sortie JSON')
    .action(async (options: AlertsListOptions) => {
      const azizHome = resolveAzizHome();
      const parsedN = Number.parseInt(options.n ?? String(TAIL_DEFAULT_N), 10);
      const n = Number.isInteger(parsedN) && parsedN > 0 ? parsedN : TAIL_DEFAULT_N;

      const entries = await tailAlerts(azizHome, n);

      if (options.json === true) {
        console.log(JSON.stringify(entries, null, 2));
        return;
      }

      if (entries.length === 0) {
        console.log('Aucune alerte.');
        return;
      }
      for (const entry of entries) {
        const agentPart = entry.agent !== null ? ` [${entry.agent}]` : '';
        const ackPart = entry.acked ? ' (acquittee)' : '';
        console.log(
          `${String(entry.seq)}  ${entry.ts}  ${entry.severity}  ${entry.kind}${agentPart}  ${entry.title} — ${entry.detail}${ackPart}`,
        );
      }
    });

  alerts
    .command('ack')
    .description(
      "Acquitter une ou plusieurs alertes (identifiant = le champ 'hash' de la ligne, visible avec --json)",
    )
    .argument('<ids...>', "identifiants d'alerte (hash de 64 caracteres hexadecimaux)")
    .action(async (ids: string[]) => {
      const result = await ackAlerts(resolveAzizHome(), ids, humanActor().name);
      if (!result.ok) {
        console.log(`echec : ${result.error ?? 'raison inconnue'}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        result.acked === 0
          ? 'Rien a acquitter : ces alertes etaient deja acquittees.'
          : `${String(result.acked)} alerte(s) acquittee(s).`,
      );
    });

  alerts
    .command('test')
    .description(
      'Emettre une alerte info reelle ("test operateur") -- journalisee, et livree en DM Slack si alerts est configure',
    )
    .action(async () => {
      const azizHome = resolveAzizHome();
      const result = await emitAlert({
        azizHome,
        severity: 'info',
        kind: 'alerts.test',
        title: 'Test operateur',
        detail: "Alerte de test emise par 'aziz alerts test' -- la chaine d'alerte fonctionne.",
        dedupeKey: `alerts.test:${randomUUID()}`,
      });
      console.log(
        `Alerte journalisee (${alertsJournalPath(azizHome)}).` +
          (result.delivered
            ? ' DM Slack envoye.'
            : ' Aucune livraison Slack (alerts non configure dans config.json, ou severite sous min_severity).'),
      );
    });
}
