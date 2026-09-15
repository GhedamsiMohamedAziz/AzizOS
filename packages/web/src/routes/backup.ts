/**
 * Domaine « sauvegardes & version » (ADR-0011).
 *
 * ```
 * GET  /api/admin/backups         les archives sur disque, plus la planification
 * POST /api/admin/backup/create   « Sauvegarder maintenant » (admin)
 * POST /api/admin/backup/verify   verifie une archive (admin)
 * GET  /api/admin/version         version locale contre derniere etiquette
 * ```
 *
 * Trois routes de sauvegarde et pas une de plus : ni restauration ni mise a
 * niveau. ADR-0011 §11 dit pourquoi, et la carte renvoie au RUNBOOK plutot
 * que d'offrir un bouton dont le mode de panne exige la machine en main.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';

export const domain = 'backup';

/**
 * The audit target of every `backup.*` admin action. Like the supervisor, a
 * backup is fleet-wide: attributing it to whichever agent happened to be
 * listed first would be a lie in an append-only file.
 */
const BACKUP_TARGET = 'backup';

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/admin/backups', role: 'admin', handler: 'handleListBackups' },
  {
    method: 'POST',
    path: '/api/admin/backup/create',
    role: 'admin',
    handler: 'handleCreateBackup',
  },
  {
    method: 'POST',
    path: '/api/admin/backup/verify',
    role: 'admin',
    handler: 'handleVerifyBackup',
  },
  { method: 'GET', path: '/api/admin/version', role: 'viewer', handler: 'handleVersion' },
];

/* ---- Dispatch ---- */

function isBackups(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'backups';
}

function isBackupAction(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'backup' &&
    (s[3] === 'create' || s[3] === 'verify')
  );
}

function isVersion(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'version';
}

export function matches(segments: readonly string[]): boolean {
  return isBackups(segments) || isBackupAction(segments) || isVersion(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  const admin = ctx.admin;

  if (isBackups(segments)) {
    if (method !== 'GET') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleListBackups(ctx, admin);
    return;
  }

  if (isVersion(segments)) {
    if (method !== 'GET') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleVersion(ctx, admin);
    return;
  }

  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  if (segments[3] === 'create') {
    await handleCreateBackup(ctx, admin);
  } else {
    await handleVerifyBackup(ctx, admin);
  }
}

// ---------------------------------------------------------------------
// Sauvegardes et version (ADR-0011).
//
// Three routes and no more: list, create, verify. NO restore and NO upgrade
// -- ADR-0011 §11 argues why, and the card links to the RUNBOOK instead of
// offering a button whose failure mode needs the machine in hand.
// ---------------------------------------------------------------------

/** `GET /api/admin/backups` -- archives on disk plus the schedule. A read: never journaled. */
async function handleListBackups(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  if (admin.listBackups === undefined) {
    writeJson(res, 404, { error: 'sauvegardes indisponibles sur ce serveur' });
    return;
  }
  try {
    writeJson(res, 200, await admin.listBackups());
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
  }
}

/**
 * `POST /api/admin/backup/create` -- « Sauvegarder maintenant ».
 *
 * The audit line records the archive PATH and whether it was encrypted, and
 * nothing else: an unencrypted archive is a copy of every secret the fleet
 * holds, so "who asked for one, and where did it land" is precisely the
 * question the trail has to be able to answer.
 */
async function handleCreateBackup(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  if (admin.createBackup === undefined) {
    writeJson(res, 404, { error: 'sauvegardes indisponibles sur ce serveur' });
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const withLogs = (body as Record<string, unknown>)['withLogs'] === true;
  try {
    const result = await admin.createBackup({ withLogs });
    if (!result.ok) {
      await ctx.auditRefused('backup.create', BACKUP_TARGET, result.error ?? 'echec');
      writeJson(res, 400, result);
      return;
    }
    await ctx.auditAdmin('admin.backup.create', BACKUP_TARGET, {
      path: result.path ?? null,
      bytes: result.bytes ?? null,
      encrypted: result.encrypted ?? false,
      withLogs,
    });
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('backup.create', BACKUP_TARGET, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}

/** `POST /api/admin/backup/verify` -- `{ path }`. Reads only, but journaled: it is a claim about integrity. */
async function handleVerifyBackup(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  if (admin.verifyBackup === undefined) {
    writeJson(res, 404, { error: 'sauvegardes indisponibles sur ce serveur' });
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const path = (body as Record<string, unknown>)['path'];
  if (typeof path !== 'string' || path.trim() === '') {
    writeJson(res, 400, { error: 'path (chemin de l archive) requis' });
    return;
  }
  try {
    const result = await admin.verifyBackup(path);
    await ctx.auditAdmin('admin.backup.verify', BACKUP_TARGET, {
      path,
      verdict: result.ok ? 'ok' : 'echec',
      problems: result.problems?.length ?? 0,
    });
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('backup.verify', BACKUP_TARGET, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}

/** `GET /api/admin/version` -- local version vs newest tag. A read, cached an hour by the implementation. */
async function handleVersion(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  if (admin.checkVersion === undefined) {
    writeJson(res, 404, { error: 'verification de version indisponible sur ce serveur' });
    return;
  }
  try {
    writeJson(res, 200, await admin.checkVersion());
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
  }
}
