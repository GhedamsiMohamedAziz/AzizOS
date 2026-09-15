/**
 * Le journal d'audit administrateur (`admin-audit.ndjson`) : sa clé HMAC et
 * les deux seules façons d'y écrire.
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017). {@link AdminAuditor}
 * remplace deux méthodes privées de la classe par un objet que le contexte de
 * route porte : mêmes types d'événement, même `actor`, même tolérance aux
 * pannes.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createOplog, FileEventJournal } from '@aziz/core';

import { principalStore } from './auth.js';

/** `admin-audit.ndjson` -- every admin MUTATION is journaled here (never a GET). */
const ADMIN_JOURNAL_FILE = 'admin-audit.ndjson';

/** 0600 file holding the journal's 32-byte HMAC key, minted on first admin write. */
const ADMIN_HMAC_KEY_FILE = 'admin-hmac.key';

/**
 * Read (or create) the admin journal's HMAC key. Same shape as `aziz
 * watch`'s `ensureWatchHmacKey`: a 0600 key file next to `$AZIZ_HOME`, no
 * vault involved. A single dashboard process is expected to own
 * `admin-audit.ndjson` (launchd/the operator ensures only one `aziz
 * dashboard` runs at a time) -- exactly the one-writer-per-file invariant
 * `FileEventJournal` requires.
 */
export async function ensureAdminHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, ADMIN_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

/** Ce qu'une route peut écrire dans la piste d'audit, et rien d'autre. */
export interface AdminAudit {
  auditAdmin(type: string, agent: string, data?: Record<string, unknown>): Promise<void>;
  auditRefused(action: string, agent: string, reason: string): Promise<void>;
}

/**
 * The dashboard's own append-only trail, opened lazily on the first admin
 * write. One instance per {@link import('../dashboard-server.js').DashboardServer}.
 */
export class AdminAuditor implements AdminAudit {
  private readonly azizHome: string;
  private journal: FileEventJournal | undefined;

  constructor(azizHome: string) {
    this.azizHome = azizHome;
  }

  /** Admin journal for this process, opened once on first admin write. */
  private async ensureJournal(): Promise<FileEventJournal> {
    if (this.journal !== undefined) return this.journal;
    const hmacKey = await ensureAdminHmacKey(this.azizHome);
    this.journal = FileEventJournal.create({
      filePath: join(this.azizHome, ADMIN_JOURNAL_FILE),
      hmacKey,
    });
    return this.journal;
  }

  /**
   * Journal one admin event: either a MUTATION that actually happened, or
   * (M3) a mutation that was REFUSED (bad validation, a protected rule, a
   * stopped host, an unauthorized request on an admin route). Never called
   * for a plain read.
   *
   * Every line carries `actor`: the id of the
   * {@link import('./auth.js').DashboardPrincipal} that asked for it, read
   * from the request-scoped store rather than from a parameter, so a route
   * added tomorrow cannot journal an anonymous mutation. `inconnu` appears
   * only where there IS no principal -- a 401, which by definition failed to
   * name anybody.
   */
  async auditAdmin(type: string, agent: string, data: Record<string, unknown> = {}): Promise<void> {
    const journal = await this.ensureJournal();
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'dashboard-admin',
      type,
      data: { agent, actor: principalStore.getStore()?.id ?? 'inconnu', ...data },
    });
  }

  /**
   * Un fait du SERVEUR lui-même, sans acteur humain : aujourd'hui le
   * redémarrage du worker de lecture (`readstore.worker.restarted`).
   *
   * Distinct d'{@link AdminAuditor.auditAdmin} parce que le contrat de
   * celui-ci est « une MUTATION demandée par un principal », et que son champ
   * `actor` le dit. Faire passer un incident d'infrastructure par cette porte
   * l'aurait attribué à `inconnu`, c'est-à-dire à un humain non identifié
   * plutôt qu'à personne. Ici l'acteur est le processus, et il est nommé.
   */
  async auditSystem(type: string, data: Record<string, unknown> = {}): Promise<void> {
    const journal = await this.ensureJournal();
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'dashboard-admin',
      type,
      data: { actor: 'dashboard', ...data },
    });
  }

  /**
   * (M3) One admin action was refused: journal `admin.<action>.refused
   * {agent, reason}` -- never the request's `input`/`patch`/secret content,
   * only the reason a human or the policy engine already produced. Never
   * throws: a broken admin journal must not turn an already-refused mutation
   * into a 500 for the caller.
   */
  async auditRefused(action: string, agent: string, reason: string): Promise<void> {
    try {
      await this.auditAdmin(`admin.${action}.refused`, agent, { reason });
    } catch (error) {
      createOplog('aziz dashboard').error('failed to audit a refused admin action', { error });
    }
  }
}
