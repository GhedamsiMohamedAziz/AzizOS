/**
 * Domaine « utilisateurs & roles » : les comptes du dashboard.
 *
 * ```
 * GET    /api/admin/users                  la liste (empreintes retirees par le magasin)
 * POST   /api/admin/users                  cree un compte et frappe son jeton
 * POST   /api/admin/users/<id>/rotate      remplace le jeton
 * POST   /api/admin/users/<id>/disable     coupe l'acces
 * POST   /api/admin/users/<id>/enable      le rend
 * POST   /api/admin/users/<id>/role        change le role
 * DELETE /api/admin/users/<id>             suppression DOUCE (= disable)
 * ```
 *
 * `requiredRole` classe TOUT ce chemin `admin`, lectures comprises : la liste
 * nomme chaque humain qui a un acces. Ces gestionnaires n'ont donc qu'a etre
 * corrects, pas defensifs.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import { isDashboardRole, isDashboardUserId } from '@aziz/core';
import type { AdminDashboardUser } from '../admin-actions.js';

import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';

/** `GET /api/admin/users` (admin only): every human with access. */
export interface AdminUsersApiResponse {
  users: AdminDashboardUser[];
}

export const domain = 'users';

/** The `POST /api/admin/users/<id>/*` actions. Anything else is a 404. */
const USER_ACTIONS = ['rotate', 'disable', 'enable', 'role'] as const;

type UserAction = (typeof USER_ACTIONS)[number];

function isUserAction(value: string): value is UserAction {
  return (USER_ACTIONS as readonly string[]).includes(value);
}

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/admin/users', role: 'admin', handler: 'handleListUsers' },
  { method: 'POST', path: '/api/admin/users', role: 'admin', handler: 'handleCreateUser' },
  {
    method: 'POST',
    path: '/api/admin/users/<id>/rotate',
    role: 'admin',
    handler: 'handleUserStateChange',
  },
  {
    method: 'POST',
    path: '/api/admin/users/<id>/disable',
    role: 'admin',
    handler: 'handleUserStateChange',
  },
  {
    method: 'POST',
    path: '/api/admin/users/<id>/enable',
    role: 'admin',
    handler: 'handleUserStateChange',
  },
  {
    method: 'POST',
    path: '/api/admin/users/<id>/role',
    role: 'admin',
    handler: 'handleSetUserRole',
  },
  {
    method: 'DELETE',
    path: '/api/admin/users/<id>',
    role: 'admin',
    handler: 'handleUserStateChange',
  },
];

/* ---- Dispatch ---- */

function isUsersRoot(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'users';
}

function isUsersEntry(s: readonly string[]): boolean {
  return s.length >= 4 && s.length <= 5 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'users';
}

export function matches(segments: readonly string[]): boolean {
  return isUsersRoot(segments) || isUsersEntry(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (isUsersRoot(segments)) {
    if (ctx.admin === undefined) {
      writeJson(res, 404, { error: 'route inconnue' });
      return;
    }
    if (method === 'GET') {
      await handleListUsers(ctx, ctx.admin);
      return;
    }
    if (method === 'POST') {
      await handleCreateUser(ctx, ctx.admin);
      return;
    }
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }

  const id = segments[3] ?? '';
  const action = segments[4];
  if (ctx.admin === undefined || !isDashboardUserId(id)) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  // `DELETE /api/admin/users/<id>` is a SOFT delete: it disables the
  // account, exactly like `/disable`. Rows are never removed, so the
  // audit trail keeps resolving every `actor` id it ever recorded.
  if (action === undefined) {
    if (method !== 'DELETE') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleUserStateChange(ctx, ctx.admin, id, 'disable');
    return;
  }
  if (!isUserAction(action)) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  if (action === 'role') {
    await handleSetUserRole(ctx, ctx.admin, id);
    return;
  }
  await handleUserStateChange(ctx, ctx.admin, id, action);
}

/** `GET /api/admin/users` -- every account, hashes stripped by the store itself. */
async function handleListUsers(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  try {
    const body: AdminUsersApiResponse = { users: await admin.listDashboardUsers() };
    writeJson(res, 200, body);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
  }
}

/**
 * `POST /api/admin/users` -- create an account and mint its token.
 *
 * The clear token travels in THIS response and nowhere else: not to the
 * audit journal (which records the id and the role), not to disk, not to
 * any log. The caller shows it once and cannot get it back.
 */
async function handleCreateUser(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res, principal } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'].trim() : '';
  const email = typeof b['email'] === 'string' ? b['email'] : undefined;
  const role = b['role'];
  if (name === '') {
    await ctx.auditRefused('users.created', 'inconnu', 'name requis');
    writeJson(res, 400, { error: 'name requis' });
    return;
  }
  if (!isDashboardRole(role)) {
    await ctx.auditRefused('users.created', name, 'role invalide');
    writeJson(res, 400, { error: 'role invalide' });
    return;
  }
  try {
    const result = await admin.createDashboardUser({
      name,
      email,
      role,
      createdBy: principal.id,
    });
    if (result.ok && result.user !== undefined) {
      await ctx.auditAdmin('admin.users.created', result.user.id, { name, role });
    } else {
      await ctx.auditRefused('users.created', name, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('users.created', name, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/users/<id>/{rotate,disable,enable}` and `DELETE /api/admin/users/<id>`. */
async function handleUserStateChange(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  id: string,
  action: 'rotate' | 'disable' | 'enable',
): Promise<void> {
  const { res } = ctx;
  try {
    const result =
      action === 'rotate'
        ? await admin.rotateDashboardUserToken(id)
        : await admin.setDashboardUserDisabled(id, action === 'disable');
    if (result.ok) {
      await ctx.auditAdmin(`admin.users.${action === 'rotate' ? 'rotated' : action}d`, id, {
        name: result.user?.name ?? 'inconnu',
      });
    } else {
      await ctx.auditRefused(`users.${action}`, id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused(`users.${action}`, id, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/users/<id>/role` -- `{ role }`. */
async function handleSetUserRole(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  id: string,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const role = (body as Record<string, unknown>)['role'];
  if (!isDashboardRole(role)) {
    await ctx.auditRefused('users.role', id, 'role invalide');
    writeJson(res, 400, { error: 'role invalide' });
    return;
  }
  try {
    const result = await admin.setDashboardUserRole(id, role);
    if (result.ok) {
      await ctx.auditAdmin('admin.users.role', id, {
        name: result.user?.name ?? 'inconnu',
        role,
      });
    } else {
      await ctx.auditRefused('users.role', id, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('users.role', id, message);
    writeJson(res, 400, { error: message });
  }
}
