/**
 * Domaine « gouvernance d'un agent » : sa politique d'outils, son persona,
 * ses competences, ses capacites, son modele et ses pairs.
 *
 * ```
 * POST /api/admin/policy                      patch de politique (deny = admin, cf. corps)
 * GET  /api/admin/policy/test?agent&tool      la decision du vrai moteur, sans effet
 * GET  /api/admin/persona?agent               le persona et le guide de voix
 * PUT  /api/admin/persona                     les ecrit
 * GET  /api/admin/persona/preview?agent       le system prompt assemble, en vrai
 * GET  /api/admin/persona/history?agent       les versions archivees
 * GET  /api/admin/persona/history/detail|diff une version, ou son diff
 * POST /api/admin/persona/restore             reecrit le texte d'une ancienne version
 * POST /api/admin/peers                       remplace `slack.peer_agents` PAR NOM
 * GET  /api/admin/skills?agent                les competences installees
 * GET  /api/admin/skills/catalog              le catalogue cure
 * POST /api/admin/skills/acquire|remove       le vrai chemin clone/scan/build/lock
 * POST /api/admin/capabilities                patch additif du bloc `capabilities:`
 * POST /api/admin/tier                        le modele par defaut de l'agent
 * ```
 *
 * ORDRE : les chemins les PLUS LONGS d'abord (`persona/history/detail` avant
 * `persona/history` avant `persona`), exactement comme avant le decoupage --
 * le motif court avalerait sinon le long.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type { AdminCapabilitiesPatch, AdminPolicyPatch, AdminTierPatch } from '../admin-actions.js';
import { principalStore } from '../server/auth.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, toStringArray, writeJson } from '../server/http.js';

export const domain = 'policy';

export const routes: readonly RouteSpec[] = [
  { method: 'POST', path: '/api/admin/policy', role: 'operator', handler: 'handlePatchPolicy' },
  { method: 'GET', path: '/api/admin/policy/test', role: 'viewer', handler: 'handleTestPolicy' },
  { method: 'GET', path: '/api/admin/persona', role: 'viewer', handler: 'handleGetPersona' },
  { method: 'PUT', path: '/api/admin/persona', role: 'operator', handler: 'handleSetPersona' },
  {
    method: 'GET',
    path: '/api/admin/persona/preview',
    role: 'viewer',
    handler: 'handlePreviewPersona',
  },
  {
    method: 'GET',
    path: '/api/admin/persona/history',
    role: 'viewer',
    handler: 'handleListPersonaHistory',
  },
  {
    method: 'GET',
    path: '/api/admin/persona/history/detail',
    role: 'viewer',
    handler: 'handlePersonaVersion',
  },
  {
    method: 'GET',
    path: '/api/admin/persona/history/diff',
    role: 'viewer',
    handler: 'handlePersonaVersion',
  },
  {
    method: 'POST',
    path: '/api/admin/persona/restore',
    role: 'operator',
    handler: 'handleRestorePersona',
  },
  { method: 'POST', path: '/api/admin/peers', role: 'operator', handler: 'handleSetPeerAgents' },
  { method: 'GET', path: '/api/admin/skills', role: 'viewer', handler: 'handleListSkills' },
  {
    method: 'GET',
    path: '/api/admin/skills/catalog',
    role: 'viewer',
    handler: 'handleListSkillCatalog',
  },
  {
    method: 'POST',
    path: '/api/admin/skills/acquire',
    role: 'operator',
    handler: 'handleAcquireSkill',
  },
  {
    method: 'POST',
    path: '/api/admin/skills/remove',
    role: 'operator',
    handler: 'handleRemoveSkill',
  },
  {
    method: 'POST',
    path: '/api/admin/capabilities',
    role: 'operator',
    handler: 'handleSetCapabilities',
  },
  { method: 'POST', path: '/api/admin/tier', role: 'operator', handler: 'handleSetTier' },
];

/* ---- Dispatch ---- */

/** `/api/admin/<name>`, longueur 3. */
const ROOTS: readonly string[] = ['policy', 'persona', 'peers', 'skills', 'capabilities', 'tier'];

/** `/api/admin/<root>/<action>`, longueur 4. */
const SUB: Record<string, readonly string[]> = {
  policy: ['test'],
  persona: ['preview', 'history', 'restore'],
  skills: ['catalog', 'acquire', 'remove'],
};

function isRoot(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && ROOTS.includes(s[2] ?? '');
}

function isSub(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    (SUB[s[2] ?? ''] ?? []).includes(s[3] ?? '')
  );
}

function isPersonaVersion(s: readonly string[]): boolean {
  return (
    s.length === 5 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'persona' &&
    s[3] === 'history' &&
    (s[4] === 'detail' || s[4] === 'diff')
  );
}

export function matches(segments: readonly string[]): boolean {
  return isRoot(segments) || isSub(segments) || isPersonaVersion(segments);
}

/** Ecrit un 405 et rend `false` quand la methode n'est pas celle attendue. */
function methodIs(ctx: RouteContext, expected: string): boolean {
  if (ctx.method === expected) return true;
  writeJson(ctx.res, 405, { error: 'methode non autorisee' });
  return false;
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }
  const admin = ctx.admin;

  // Les chemins les PLUS LONGS d'abord.
  if (isPersonaVersion(segments)) {
    if (!methodIs(ctx, 'GET')) return;
    await handlePersonaVersion(ctx, admin, segments[4]!);
    return;
  }

  if (isSub(segments)) {
    const key = `${segments[2]!}/${segments[3]!}`;
    switch (key) {
      case 'policy/test':
        if (!methodIs(ctx, 'GET')) return;
        await handleTestPolicy(ctx, admin);
        return;
      case 'persona/preview':
        if (!methodIs(ctx, 'GET')) return;
        await handlePreviewPersona(ctx, admin);
        return;
      case 'persona/history':
        if (!methodIs(ctx, 'GET')) return;
        await handleListPersonaHistory(ctx, admin);
        return;
      case 'persona/restore':
        if (!methodIs(ctx, 'POST')) return;
        await handleRestorePersona(ctx, admin);
        return;
      case 'skills/catalog':
        if (!methodIs(ctx, 'GET')) return;
        await handleListSkillCatalog(ctx, admin);
        return;
      case 'skills/acquire':
        if (!methodIs(ctx, 'POST')) return;
        await handleAcquireSkill(ctx, admin);
        return;
      default:
        if (!methodIs(ctx, 'POST')) return;
        await handleRemoveSkill(ctx, admin);
        return;
    }
  }

  switch (segments[2]) {
    case 'policy':
      if (!methodIs(ctx, 'POST')) return;
      await handlePatchPolicy(ctx, admin);
      return;
    case 'persona':
      // La seule route du domaine qui repond a deux methodes.
      if (method === 'GET') {
        await handleGetPersona(ctx, admin);
        return;
      }
      if (method === 'PUT') {
        await handleSetPersona(ctx, admin);
        return;
      }
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    case 'peers':
      if (!methodIs(ctx, 'POST')) return;
      await handleSetPeerAgents(ctx, admin);
      return;
    case 'skills':
      if (!methodIs(ctx, 'GET')) return;
      await handleListSkills(ctx, admin);
      return;
    case 'capabilities':
      if (!methodIs(ctx, 'POST')) return;
      await handleSetCapabilities(ctx, admin);
      return;
    default:
      // The per-agent MODEL choice (`agent.yaml`'s `tier` / `tier_conversation`,
      // which the host maps to opus/sonnet/haiku at spawn). Same shape and same
      // audit discipline as `/api/admin/capabilities` above.
      if (!methodIs(ctx, 'POST')) return;
      await handleSetTier(ctx, admin);
      return;
  }
}

/**
 * `POST /api/admin/policy` -- apply a policy patch to one agent, iteration
 * 4 of the feature blitz ("editeur de politique depuis le dashboard").
 * `added`/`removed` are journaled IN CLEAR TEXT (governance, not a
 * secret) only when the patch actually wrote something.
 */
async function handlePatchPolicy(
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
  const patch = (
    b['patch'] && typeof b['patch'] === 'object' ? b['patch'] : {}
  ) as AdminPolicyPatch;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('policy.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  // The one admin-only mutation that cannot be recognised from its path:
  // `deny` is the tier that STOPS an agent doing something, so widening it
  // or (worse) narrowing it is a governance change, not an operation.
  // `protectedDenyRules` remain untouchable for everybody regardless.
  const touchesDeny = (patch.addDeny?.length ?? 0) > 0 || (patch.removeDeny?.length ?? 0) > 0;
  const principal = principalStore.getStore();
  if (touchesDeny && (principal === undefined || principal.role !== 'admin')) {
    await ctx.auditRefused('policy.updated', agent, 'regles deny reservees aux administrateurs');
    writeJson(res, 403, { error: 'les regles deny sont reservees aux administrateurs' });
    return;
  }
  try {
    const result = await admin.patchPolicy(agent, patch);
    if (result.ok) {
      await ctx.auditAdmin('admin.policy.updated', agent, {
        added: result.added,
        removed: result.removed,
      });
    } else {
      // e.g. an attempt to remove a protected/host-injected deny rule.
      await ctx.auditRefused('policy.updated', agent, result.error ?? 'echec de validation');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('policy.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `GET /api/admin/policy/test?agent=&tool=&input=` -- the real engine's
 * decision for `{tool, input}` against the agent's EFFECTIVE policy
 * (`policy` narrowed by `autonomy.level`), never journaled: this is a
 * read-only simulation, not a mutation.
 */
async function handleTestPolicy(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { url, res } = ctx;
  const agent = url.searchParams.get('agent');
  const tool = url.searchParams.get('tool');
  if (agent === null || agent.trim() === '' || tool === null || tool.trim() === '') {
    writeJson(res, 400, { error: 'agent et tool requis' });
    return;
  }
  const input = url.searchParams.get('input') ?? undefined;
  try {
    const result = await admin.testPolicy(agent, tool, input);
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `GET /api/admin/persona?agent=` -- the agent's current persona and voice
 * guide, iteration 5 of the feature blitz ("system prompt & voix
 * editables"). Never journaled: a read.
 */
async function handleGetPersona(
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
    const result = await admin.getPersona(agent);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `PUT /api/admin/persona` -- write `persona` and/or `voiceMd` (either may
 * be omitted). The audit entry carries only WHICH fields changed, never
 * their content -- persona text and voice guides are not secrets, but this
 * mirrors the "governance metadata only" rule the policy/config audit
 * entries already follow.
 */
async function handleSetPersona(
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
    await ctx.auditRefused('persona.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  const persona = typeof b['persona'] === 'string' ? b['persona'] : undefined;
  const voiceMd = typeof b['voiceMd'] === 'string' ? b['voiceMd'] : undefined;
  if (persona === undefined && voiceMd === undefined) {
    await ctx.auditRefused('persona.updated', agent, 'persona ou voiceMd requis');
    writeJson(res, 400, { error: 'persona ou voiceMd requis' });
    return;
  }
  // Additive (lot « P1 produit » §3): a free-text label stored with the
  // version this save produces. Never required, never validated beyond
  // "is it a string" -- it is the operator's own note to their future self.
  const note = typeof b['note'] === 'string' ? b['note'] : undefined;
  try {
    const result = await admin.setPersona(agent, { persona, voiceMd, note });
    if (result.ok) {
      const fields: string[] = [];
      if (persona !== undefined) fields.push('persona');
      if (voiceMd !== undefined) fields.push('voiceMd');
      await ctx.auditAdmin('admin.persona.updated', agent, { fields });
    } else {
      await ctx.auditRefused('persona.updated', agent, result.error ?? 'echec de validation');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('persona.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `GET /api/admin/persona/preview?agent=` -- the real, assembled system
 * prompt for `agent` right now, straight from `@aziz/agent-host`'s exported
 * `buildAgentSystemPrompt` (via `previewSystemPrompt` in
 * `packages/cli/src/commands/persona.ts`). Never journaled: a read-only
 * simulation, not a mutation.
 */
async function handlePreviewPersona(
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
    const result = await admin.previewSystemPrompt(agent);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

// ---------------------------------------------------------------------
// Lot « P1 produit ».
// ---------------------------------------------------------------------

/** `GET /api/admin/persona/history?agent=` -- never journaled: a read. */
async function handleListPersonaHistory(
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
    writeJson(res, 200, await admin.listPersonaHistory(agent));
  } catch (error) {
    writeJson(res, 404, { error: errorMessage(error) });
  }
}

/**
 * `GET /api/admin/persona/history/{detail,diff}?agent=&id=[&to=]` -- one
 * saved version in full, or a line-by-line diff against another version
 * (`to`) or the CURRENT prompt (`to` omitted). Both are reads.
 */
async function handlePersonaVersion(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
  kind: string,
): Promise<void> {
  const { url, res } = ctx;
  const agent = url.searchParams.get('agent');
  const id = url.searchParams.get('id');
  if (agent === null || agent.trim() === '' || id === null || id.trim() === '') {
    writeJson(res, 400, { error: 'agent et id requis' });
    return;
  }
  try {
    if (kind === 'detail') {
      writeJson(res, 200, await admin.getPersonaVersion(agent, id));
      return;
    }
    const to = url.searchParams.get('to');
    writeJson(res, 200, await admin.diffPersonaVersion(agent, id, to ?? undefined));
  } catch (error) {
    writeJson(res, 404, { error: errorMessage(error) });
  }
}

/**
 * `POST /api/admin/persona/restore` -- re-save an old version's text.
 *
 * Journaled as its own action (`admin.persona.restored {agent, version}`)
 * rather than as an ordinary `persona.updated`: "the operator went back to
 * the version from Tuesday" is a different fact from "the operator edited
 * the prompt", and an audit trail that cannot tell them apart is missing
 * the one an incident review actually looks for.
 */
async function handleRestorePersona(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : '';
  const id = typeof b['id'] === 'string' ? b['id'] : '';
  if (agent.trim() === '' || id.trim() === '') {
    await ctx.auditRefused(
      'persona.restored',
      agent === '' ? 'inconnu' : agent,
      'agent et id requis',
    );
    writeJson(res, 400, { error: 'agent et id requis' });
    return;
  }
  try {
    const result = await admin.restorePersonaVersion({ agent, id });
    if (result.ok) {
      await ctx.auditAdmin('admin.persona.restored', agent, { version: id });
    } else {
      await ctx.auditRefused('persona.restored', agent, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('persona.restored', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `GET /api/admin/audit` -- read back the dashboard's own trail.
 *
 * Never journaled: it is a read, and journaling every read of the audit
 * journal into the audit journal would make one page-load produce another
 * entry, forever.
 *
 * `?format=ndjson` streams the FILTERED entries as a download instead of a
 * JSON page. The export goes through this route rather than being assembled
 * client-side from a fetched page precisely so what lands on disk is the
 * full filtered set, not whatever the table happened to have paged in.
// Lot « P2/P3 » §3 -- annuaire des pairs.
// ---------------------------------------------------------------------

/**
 * `POST /api/admin/peers` -- replace `slack.peer_agents` by agent NAME.
 *
 * Names only: the implementation resolves each one to the Slack id already
 * on disk (`state/slack-identity.json`). Accepting an id from the browser
 * would let a request declare a peer pointing at an arbitrary Slack account,
 * which the anti-loop counter and the designated-responder rule both trust.
 */
async function handleSetPeerAgents(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    writeJson(res, 400, { error: errorMessage(error) });
    return;
  }
  const b = body as Record<string, unknown>;
  const agent = typeof b['agent'] === 'string' ? b['agent'] : undefined;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('peers.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  const peers = toStringArray(b['peers']);
  if (peers === undefined) {
    await ctx.auditRefused('peers.updated', agent, 'peers requis');
    writeJson(res, 400, { error: 'peers (liste de noms) requis' });
    return;
  }
  const limitRaw = b['exchangeLimit'];
  const exchangeLimit =
    typeof limitRaw === 'number' && Number.isInteger(limitRaw) && limitRaw >= 1
      ? limitRaw
      : undefined;
  try {
    const result = await admin.setPeerAgents({
      agent,
      peers,
      ...(exchangeLimit !== undefined ? { exchangeLimit } : {}),
    });
    if (!result.ok) {
      await ctx.auditRefused('peers.updated', agent, result.error ?? 'echec');
      writeJson(res, 400, result);
      return;
    }
    await ctx.auditAdmin('admin.peers.updated', agent, {
      peers,
      exchangeLimit: exchangeLimit ?? null,
    });
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('peers.updated', agent, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}
// ---------------------------------------------------------------------
// Skills & capabilities (phase 8).
// ---------------------------------------------------------------------

/** `GET /api/admin/skills?agent=` -- read-only, never journaled. */
async function handleListSkills(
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
    const result = await admin.listSkills(agent);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

/** `GET /api/admin/skills/catalog` -- the curated catalogue, read-only. */
async function handleListSkillCatalog(
  ctx: RouteContext,
  admin: NonNullable<RouteContext['admin']>,
): Promise<void> {
  const { res } = ctx;
  try {
    const result = await admin.listSkillCatalog();
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `POST /api/admin/skills/acquire` -- the real `skill_acquire` clone/scan/
 * build/lock path, run from the dashboard/CLI as the human decision (see
 * `@aziz/cli`'s `acquireAgentSkill`).
 */
async function handleAcquireSkill(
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
  const name = typeof b['name'] === 'string' ? b['name'] : undefined;
  if (agent === undefined || agent.trim() === '' || name === undefined || name.trim() === '') {
    await ctx.auditRefused('skills.acquired', agent ?? 'inconnu', 'agent et name requis');
    writeJson(res, 400, { error: 'agent et name requis' });
    return;
  }
  try {
    const result = await admin.acquireSkill({ agent, name });
    if (result.ok) {
      await ctx.auditAdmin('admin.skills.acquired', agent, { name, scan: result.scan ?? null });
    } else {
      await ctx.auditRefused('skills.acquired', agent, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('skills.acquired', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/skills/remove` -- drops the lock entry, then the built plugin directory. */
async function handleRemoveSkill(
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
  const name = typeof b['name'] === 'string' ? b['name'] : undefined;
  if (agent === undefined || agent.trim() === '' || name === undefined || name.trim() === '') {
    await ctx.auditRefused('skills.removed', agent ?? 'inconnu', 'agent et name requis');
    writeJson(res, 400, { error: 'agent et name requis' });
    return;
  }
  try {
    const result = await admin.removeSkill({ agent, name });
    if (result.ok) {
      await ctx.auditAdmin('admin.skills.removed', agent, { name });
    } else {
      await ctx.auditRefused('skills.removed', agent, result.error ?? 'echec');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('skills.removed', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/capabilities` -- additive patch of `agent.yaml`'s `capabilities:` block. */
async function handleSetCapabilities(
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
  const patch = (
    b['patch'] && typeof b['patch'] === 'object' ? b['patch'] : {}
  ) as AdminCapabilitiesPatch;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('capabilities.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.setCapabilities(agent, patch);
    if (result.ok) {
      await ctx.auditAdmin('admin.capabilities.updated', agent, { fields: Object.keys(patch) });
    } else {
      await ctx.auditRefused('capabilities.updated', agent, result.error ?? 'echec de validation');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('capabilities.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/tier`: change which model an agent runs on.
 *
 * The tier VALUES are journaled in clear (unlike a persona or a secret):
 * which model an agent is allowed to spend on is governance, exactly like
 * a policy rule, and an operator reading the audit trail needs to see the
 * before/after without opening `agent.yaml`.
 */
async function handleSetTier(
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
  const patch = (b['patch'] && typeof b['patch'] === 'object' ? b['patch'] : {}) as AdminTierPatch;
  if (agent === undefined || agent.trim() === '') {
    await ctx.auditRefused('tier.updated', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  try {
    const result = await admin.setTier(agent, patch);
    if (result.ok) {
      await ctx.auditAdmin('admin.tier.updated', agent, {
        tier: patch.tier,
        tierConversation: patch.tier_conversation,
      });
    } else {
      await ctx.auditRefused('tier.updated', agent, result.error ?? 'echec de validation');
    }
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('tier.updated', agent, message);
    writeJson(res, 400, { error: message });
  }
}
