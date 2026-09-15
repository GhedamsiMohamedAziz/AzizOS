/**
 * Domaine « cycle de vie d'un agent » : le creer, l'archiver, le restaurer,
 * le dupliquer, editer son identite et son `agent.yaml`, le demarrer,
 * l'arreter, le redemarrer.
 *
 * ```
 * POST /api/admin/agents             cree un agent
 * POST /api/admin/agents/archive     deplace sous `archived/` (admin) -- jamais un rm
 * GET  /api/admin/agents/archived    la liste des archives
 * POST /api/admin/agents/restore     l'archive redevient un agent vivant
 * POST /api/admin/agents/duplicate   un clone NEUF, jamais les secrets de la source
 * POST /api/admin/identity           patch partiel du bloc `identity:`
 * POST /api/admin/avatar             reecrit `avatar.svg`
 * GET  /api/admin/config?agent       lit `agent.yaml`
 * PUT  /api/admin/config             le remplace (le role voyage dans l'ecrivain)
 * POST /api/admin/deploy|stop|restart  le processus hote
 * ```
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { AdminIdentityPatch } from '../admin-actions.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { readJsonBody, writeJson } from '../server/http.js';

export const domain = 'lifecycle';

/** Les seuls champs qu'un `POST /api/admin/identity` peut porter (tout le reste est ignore). */
const IDENTITY_PATCH_FIELDS: readonly (keyof AdminIdentityPatch)[] = [
  'first_name',
  'display_name',
  'title',
  'bio',
  'email',
  'timezone',
  'language',
  'git_name',
];

export const routes: readonly RouteSpec[] = [
  { method: 'POST', path: '/api/admin/agents', role: 'operator', handler: 'handleCreateAgent' },
  {
    method: 'POST',
    path: '/api/admin/agents/archive',
    role: 'admin',
    handler: 'handleArchiveAgent',
  },
  {
    method: 'GET',
    path: '/api/admin/agents/archived',
    role: 'viewer',
    handler: 'handleListArchived',
  },
  {
    method: 'POST',
    path: '/api/admin/agents/restore',
    role: 'operator',
    handler: 'handleRestoreAgent',
  },
  {
    method: 'POST',
    path: '/api/admin/agents/duplicate',
    role: 'operator',
    handler: 'handleDuplicateAgent',
  },
  {
    method: 'POST',
    path: '/api/admin/identity',
    role: 'operator',
    handler: 'handleUpdateIdentity',
  },
  {
    method: 'POST',
    path: '/api/admin/avatar',
    role: 'operator',
    handler: 'handleRegenerateAvatar',
  },
  { method: 'GET', path: '/api/admin/config', role: 'viewer', handler: 'handleGetConfig' },
  { method: 'PUT', path: '/api/admin/config', role: 'operator', handler: 'handleSetConfig' },
  { method: 'POST', path: '/api/admin/deploy', role: 'operator', handler: 'handleDeploy' },
  { method: 'POST', path: '/api/admin/stop', role: 'operator', handler: 'handleStop' },
  { method: 'POST', path: '/api/admin/restart', role: 'operator', handler: 'handleRestart' },
];

/* ---- Dispatch ---- */

/** Les chemins de longueur 3 que ce domaine sert, avec la methode attendue. */
const SIMPLE: Record<string, 'POST' | 'GET'> = {
  agents: 'POST',
  identity: 'POST',
  avatar: 'POST',
  deploy: 'POST',
  stop: 'POST',
  restart: 'POST',
};

/** Les actions de `/api/admin/agents/<action>`, avec la methode attendue. */
const AGENT_ACTIONS: Record<string, 'POST' | 'GET'> = {
  archive: 'POST',
  archived: 'GET',
  restore: 'POST',
  duplicate: 'POST',
};

function isSimple(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && Object.hasOwn(SIMPLE, s[2] ?? '');
}

function isConfig(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'config';
}

function isAgentAction(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'agents' &&
    Object.hasOwn(AGENT_ACTIONS, s[3] ?? '')
  );
}

export function matches(segments: readonly string[]): boolean {
  return isSimple(segments) || isConfig(segments) || isAgentAction(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  // ---- Admin routes: 404 (same as any unknown route) without an `admin`
  // object, 405 on a path match with the wrong method, otherwise real. ----
  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  const admin = ctx.admin;

  // `GET` reads it, `PUT` replaces it -- the one route here that answers two.
  if (isConfig(segments)) {
    if (method === 'GET') {
      await handleGetConfig(ctx, admin);
      return;
    }
    if (method === 'PUT') {
      await handleSetConfig(ctx, admin);
      return;
    }
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }

  if (isAgentAction(segments)) {
    const action = segments[3]!;
    if (method !== AGENT_ACTIONS[action]) {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    switch (action) {
      case 'archive':
        await handleArchiveAgent(ctx, admin);
        return;
      case 'archived':
        await handleListArchived(ctx, admin);
        return;
      case 'restore':
        await handleRestoreAgent(ctx, admin);
        return;
      default:
        await handleDuplicateAgent(ctx, admin);
        return;
    }
  }

  const name = segments[2]!;
  if (method !== SIMPLE[name]) {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  switch (name) {
    case 'agents':
      await handleCreateAgent(ctx, admin);
      return;
    case 'identity':
      await handleUpdateIdentity(ctx, admin);
      return;
    case 'avatar':
      await handleRegenerateAvatar(ctx, admin);
      return;
    case 'deploy':
      await handleDeploy(ctx, admin);
      return;
    case 'stop':
      await handleStop(ctx, admin);
      return;
    default:
      await handleRestart(ctx, admin);
      return;
  }
}

async function handleCreateAgent(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const name = typeof b['name'] === 'string' ? b['name'] : undefined;
  if (name === undefined || name.trim() === '') {
    await ctx.auditRefused('agent.created', 'inconnu', 'name requis');
    writeJson(res, 400, { error: 'name requis' });
    return;
  }
  const template = typeof b['template'] === 'string' ? b['template'] : undefined;
  const firstName = typeof b['firstName'] === 'string' ? b['firstName'] : undefined;
  const email = typeof b['email'] === 'string' ? b['email'] : undefined;
  const role = typeof b['role'] === 'string' ? b['role'] : undefined;
  try {
    const result = await admin.createAgent({ name, template, firstName, email, role });
    if (result.ok) {
      await ctx.auditAdmin('admin.agent.created', name);
    } else {
      await ctx.auditRefused('agent.created', name, result.messages.join('; '));
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('agent.created', name, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/agents/archive` -- deplace l'agent sous
 * `$AZIZ_HOME/archived/`. Jamais une suppression : effacer une archive
 * reste un `rm` manuel, hors produit. Un agent inconnu vaut 404 (comme
 * `GET /api/admin/config`), un refus metier (confirmation invalide, hote
 * encore vivant) vaut 400 et est journalise.
 */
async function handleArchiveAgent(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  const confirmName = typeof b['confirmName'] === 'string' ? b['confirmName'] : undefined;
  const reason = typeof b['reason'] === 'string' ? b['reason'] : undefined;
  if (agent === undefined || agent.trim() === '' || confirmName === undefined) {
    await ctx.auditRefused('agent.archived', agent ?? 'inconnu', 'agent et confirmName requis');
    writeJson(res, 400, { error: 'agent et confirmName requis' });
    return;
  }
  try {
    const result = await admin.archiveAgent(agent, { confirmName, reason });
    if (result.ok) {
      await ctx.auditAdmin('admin.agent.archived', agent, {
        archivedTo: result.archivedTo ?? null,
      });
      writeJson(res, 200, result);
      return;
    }
    await ctx.auditRefused('agent.archived', agent, result.error ?? 'echec');
    writeJson(res, result.notFound === true ? 404 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('agent.archived', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/** `GET /api/admin/agents/archived` -- lecture seule, jamais journalisee. */
async function handleListArchived(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  try {
    writeJson(res, 200, await admin.listArchived());
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** `POST /api/admin/agents/restore` -- l'archive redevient un agent vivant. */
async function handleRestoreAgent(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const dir = typeof b['dir'] === 'string' ? b['dir'] : undefined;
  if (dir === undefined || dir.trim() === '') {
    await ctx.auditRefused('agent.restored', 'inconnu', 'dir requis');
    writeJson(res, 400, { error: 'dir requis' });
    return;
  }
  try {
    const result = await admin.restoreAgent(dir);
    if (result.ok) {
      await ctx.auditAdmin('admin.agent.restored', dir);
    } else {
      await ctx.auditRefused('agent.restored', dir, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('agent.restored', dir, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/agents/duplicate` -- un clone NEUF (nouvelles cles,
 * nouvel avatar) qui herite du persona/policy/limits de la source, jamais
 * de ses secrets.
 */
async function handleDuplicateAgent(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const source = typeof b['source'] === 'string' ? b['source'] : undefined;
  const name = typeof b['name'] === 'string' ? b['name'] : undefined;
  const firstName = typeof b['firstName'] === 'string' ? b['firstName'] : undefined;
  const email = typeof b['email'] === 'string' ? b['email'] : undefined;
  if (source === undefined || source.trim() === '' || name === undefined || name.trim() === '') {
    await ctx.auditRefused('agent.duplicated', source ?? 'inconnu', 'source et name requis');
    writeJson(res, 400, { error: 'source et name requis' });
    return;
  }
  try {
    const result = await admin.duplicateAgent(source, { name, firstName, email });
    if (result.ok) {
      await ctx.auditAdmin('admin.agent.duplicated', source, { name });
    } else {
      await ctx.auditRefused('agent.duplicated', source, result.messages.join('; '));
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('agent.duplicated', source, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/identity` -- patch partiel du bloc `identity:`. Le
 * journal ne porte QUE les champs modifies, jamais leurs valeurs, meme
 * regle que `persona`/`policy` ("metadonnee de gouvernance uniquement").
 */
async function handleUpdateIdentity(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('identity.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  const rawPatch = (b['patch'] ?? {}) as Record<string, unknown>;
  const patch: AdminIdentityPatch = {};
  for (const field of IDENTITY_PATCH_FIELDS) {
    const value = rawPatch[field];
    if (typeof value === 'string') patch[field] = value;
  }
  try {
    const result = await admin.updateIdentity(agent, patch);
    if (result.ok) {
      await ctx.auditAdmin('admin.identity.updated', agent, { fields: Object.keys(patch) });
      writeJson(res, 200, result);
      return;
    }
    await ctx.auditRefused('identity.updated', agent, result.error ?? 'echec de validation');
    writeJson(res, result.notFound === true ? 404 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('identity.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/avatar` -- reecrit `avatar.svg` depuis `identity.display_name`. */
async function handleRegenerateAvatar(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('avatar.regenerated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.regenerateAvatar(agent);
    if (result.ok) {
      await ctx.auditAdmin('admin.avatar.regenerated', agent);
      writeJson(res, 200, result);
      return;
    }
    await ctx.auditRefused('avatar.regenerated', agent, result.error ?? 'echec');
    writeJson(res, result.notFound === true ? 404 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('avatar.regenerated', agent, message);
    writeJson(res, 400, { error: message });
  }
}
async function handleGetConfig(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { url, res } = ctx;
  const agent = url.searchParams.get('agent');
  if (agent === null || agent.trim() === '') {
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.getAgentConfig(agent);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `PUT /api/admin/config` — replace an agent's whole `agent.yaml`.
 *
 * The route is scored `operator` by {@link requiredRole}, and that stays
 * true for the ordinary case (fixing a typo, tightening a rule). But a
 * full-document upload is also the widest governance lever in the product:
 * threat model H1 showed an `operator` emptying `policy.deny` here, past the
 * `admin` guard that protects the same rules on `POST /api/admin/policy`.
 *
 * The role therefore travels INTO the writer, which is the only place both
 * documents exist and a comparison is possible. A refusal is a `403` and is
 * audited with the list of fields that made it one — nothing is written.
 */
async function handleSetConfig(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res, principal } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  const yaml = typeof b['yaml'] === 'string' ? b['yaml'] : undefined;
  if (agent === undefined || yaml === undefined) {
    await ctx.auditRefused('config.updated', agent ?? 'inconnu', 'agent et yaml requis');
    writeJson(res, 400, { error: 'agent et yaml requis' });
    return;
  }
  try {
    const result = await admin.setAgentConfig(agent, yaml, principal.role);
    const weakened = result.weakened ?? [];
    if (result.ok) {
      await ctx.auditAdmin('admin.config.updated', agent);
    } else if (weakened.length > 0) {
      await ctx.auditRefused(
        'config.updated',
        agent,
        `role admin requis, champs affaiblis : ${weakened
          .map((entry) => `${entry.field} (${entry.detail})`)
          .join(' ; ')}`,
      );
      writeJson(res, 403, result);
      return;
    } else {
      await ctx.auditRefused('config.updated', agent, result.error ?? 'echec de validation');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('config.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}

async function handleDeploy(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('deploy', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.deployAgent(agent);
    if (result.ok) {
      await ctx.auditAdmin('admin.deploy', agent, { pid: result.pid ?? null });
    } else {
      await ctx.auditRefused('deploy', agent, 'echec (voir logs)');
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('deploy', agent, message);
    writeJson(res, 400, { error: message });
  }
}

async function handleStop(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('stop', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.stopAgent(agent);
    if (result.ok) {
      await ctx.auditAdmin('admin.stop', agent);
    } else {
      await ctx.auditRefused('stop', agent, 'hote arrete ou introuvable');
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('stop', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/restart` -- stop + redeploy an agent's host in one call
 * (the overlay's "Enregistrer & redéployer" button), reusing `aziz
 * restart`'s own {@link restartAgent} path verbatim.
 */
async function handleRestart(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('restart', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.restartAgent(agent);
    if (result.ok) {
      await ctx.auditAdmin('admin.restart', agent, { pid: result.pid ?? null });
    } else {
      await ctx.auditRefused('restart', agent, 'echec (voir logs)');
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('restart', agent, message);
    writeJson(res, 400, { error: message });
  }
}
