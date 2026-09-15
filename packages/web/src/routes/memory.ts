/**
 * Domaine « memoire » : ce qu'un agent (ou l'equipe) a retenu.
 *
 * ```
 * GET  /api/memory?agent&q&limit&scope&sort            la lecture
 * POST /api/admin/memory/forget|pin|unpin|note         une entree
 * POST /api/admin/memory/consolidate                   fusionne et evince (admin)
 * ```
 *
 * L'audit porte la CLE, jamais le CONTENU : une note peut citer le texte de
 * quelqu'un d'autre, et un fichier append-only n'est pas sa place.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, writeJson } from '../server/http.js';

export const domain = 'memory';

/**
 * Memory scopes accepted on the wire (memoire v2). Spelled out rather than
 * imported from `@aziz/core`: this package declares HTTP contracts and never
 * depends on a memory implementation, and a scope reaching a route is
 * untrusted input that must be checked against a literal list anyway.
 */
const MEMORY_SCOPES: readonly string[] = ['people', 'projects', 'tasks', 'lessons', 'team'];

/** The `POST /api/admin/memory/*` actions. Anything else is a 404. */
const MEMORY_ADMIN_ACTIONS: readonly string[] = ['forget', 'pin', 'unpin', 'consolidate', 'note'];

export const routes: readonly RouteSpec[] = [
  { method: 'GET', path: '/api/memory', role: 'viewer', handler: 'handleMemory' },
  {
    method: 'POST',
    path: '/api/admin/memory/forget',
    role: 'operator',
    handler: 'handleMemoryAction',
  },
  {
    method: 'POST',
    path: '/api/admin/memory/pin',
    role: 'operator',
    handler: 'handleMemoryAction',
  },
  {
    method: 'POST',
    path: '/api/admin/memory/unpin',
    role: 'operator',
    handler: 'handleMemoryAction',
  },
  {
    method: 'POST',
    path: '/api/admin/memory/note',
    role: 'operator',
    handler: 'handleMemoryAction',
  },
  {
    method: 'POST',
    path: '/api/admin/memory/consolidate',
    role: 'admin',
    handler: 'handleMemoryAction',
  },
];

/* ---- Dispatch ---- */

function isMemoryRead(s: readonly string[]): boolean {
  return s.length === 2 && s[0] === 'api' && s[1] === 'memory';
}

function isMemoryAction(s: readonly string[]): boolean {
  return s.length === 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'memory';
}

export function matches(segments: readonly string[]): boolean {
  return isMemoryRead(segments) || isMemoryAction(segments);
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (isMemoryRead(segments)) {
    if (ctx.admin === undefined) {
      writeJson(res, 404, { error: 'route inconnue' });
      return;
    }
    if (method !== 'GET') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleMemory(ctx, ctx.admin);
    return;
  }

  // Memoire v2 §8 -- routes additives : `forget`, `pin`, `unpin` et
  // `consolidate` sur la memoire d'un agent (ou la memoire d'equipe, via
  // `scope: "team"`). Meme contrat que les autres routes admin : 404 sans
  // `admin`, 405 hors POST, refus metier en 400, et audit systematique.
  const action = segments[3] ?? '';
  if (ctx.admin === undefined || !MEMORY_ADMIN_ACTIONS.includes(action)) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }
  await handleMemoryAction(ctx, ctx.admin, action);
}

async function handleMemory(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { url, res } = ctx;
  const agent = url.searchParams.get('agent');
  if (agent === null || agent.trim() === '') {
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  const q = url.searchParams.get('q') ?? undefined;
  const limitRaw = url.searchParams.get('limit');
  let limit = 20;
  if (limitRaw !== null) {
    const parsed = Number.parseInt(limitRaw, 10);
    limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 200) : 20;
  }
  // Mémoire v2 §8 -- additifs, et tous deux optionnels : sans eux la route
  // repond exactement ce qu'elle repondait avant.
  const scopeRaw = url.searchParams.get('scope');
  const scope = scopeRaw !== null && MEMORY_SCOPES.includes(scopeRaw) ? scopeRaw : undefined;
  const sortRaw = url.searchParams.get('sort');
  const sort = sortRaw === 'recalled' || sortRaw === 'recent' ? sortRaw : undefined;
  try {
    const result = await admin.getMemory(agent, { q, limit, scope, sort });
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `POST /api/admin/memory/{forget,pin,unpin,consolidate}` (mémoire v2 §8).
 *
 * `consolidate` takes an agent alone; the other three take `{agent, scope,
 * key}`. A business refusal (a pinned note the caller tried to forget, an
 * unknown key, an agent with no memory yet) is a 400 carrying the reason
 * the implementation already produced -- never a 500, and always journaled
 * like every other admin mutation.
 */
async function handleMemoryAction(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  action: string,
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
  const agent = typeof b['agent'] === 'string' ? b['agent'] : '';
  if (agent.trim() === '') {
    await ctx.auditRefused(`memory.${action}`, 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }

  if (action === 'consolidate') {
    try {
      const result = await admin.consolidateMemory(agent);
      if (result.ok) {
        await ctx.auditAdmin('admin.memory.consolidated', agent, {
          scopes: (result.reports ?? []).length,
        });
      } else {
        await ctx.auditRefused('memory.consolidate', agent, result.error ?? 'echec');
      }
      writeJson(res, result.ok ? 200 : 400, result);
    } catch (error) {
      const message = errorMessage(error);
      await ctx.auditRefused('memory.consolidate', agent, message);
      writeJson(res, 400, { error: message });
    }
    return;
  }

  const scope = typeof b['scope'] === 'string' ? b['scope'] : '';
  const key = typeof b['key'] === 'string' ? b['key'] : '';
  if (!MEMORY_SCOPES.includes(scope) || key.trim() === '') {
    await ctx.auditRefused(`memory.${action}`, agent, 'scope et key requis');
    writeJson(res, 400, { error: 'scope et key requis' });
    return;
  }

  // `note` (lot « P1 produit » §4) carries a body the other three do not.
  // Its CONTENT never reaches the audit journal -- same rule as `forget`
  // and `pin` below: the key is governance, the content is not.
  if (action === 'note') {
    const content = typeof b['content'] === 'string' ? b['content'] : '';
    if (content.trim() === '') {
      await ctx.auditRefused('memory.note', agent, 'contenu requis');
      writeJson(res, 400, { error: 'contenu requis' });
      return;
    }
    try {
      const result = await admin.upsertMemoryNote({ agent, scope, key, content });
      if (result.ok) {
        await ctx.auditAdmin('admin.memory.note', agent, {
          scope,
          key,
          chars: content.length,
        });
      } else {
        await ctx.auditRefused('memory.note', agent, result.error ?? 'echec');
      }
      writeJson(res, result.ok ? 200 : 400, result);
    } catch (error) {
      const message = errorMessage(error);
      await ctx.auditRefused('memory.note', agent, message);
      writeJson(res, 400, { error: message });
    }
    return;
  }

  try {
    const result =
      action === 'forget'
        ? await admin.forgetMemory({ agent, scope, key })
        : await admin.setMemoryPinned({ agent, scope, key, pinned: action === 'pin' });
    if (result.ok) {
      // The KEY is governance, the CONTENT is not: a note may quote text
      // somebody else wrote, and it has no business in the audit journal.
      await ctx.auditAdmin(`admin.memory.${action}`, agent, { scope, key });
    } else {
      await ctx.auditRefused(`memory.${action}`, agent, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused(`memory.${action}`, agent, message);
    writeJson(res, 400, { error: message });
  }
}
