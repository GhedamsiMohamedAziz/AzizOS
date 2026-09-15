/**
 * Domaine « integrations » : les identites externes d'un agent (Slack,
 * GitHub, mail) et les reglages operationnels de son courrier.
 *
 * ```
 * POST /api/admin/slack                     depose les deux jetons Slack au coffre
 * POST /api/admin/mail/settings             la moitie operationnelle du bloc `mail:`
 * GET  /api/admin/integrations?agent        PRESENCE seule, jamais un secret
 * POST /api/admin/integrations/github       exactement `aziz connect github --pat`
 * POST /api/admin/integrations/mail         exactement `aziz connect mail`
 * POST /api/admin/integrations/disconnect   retire les cles d'un `kind`
 * POST /api/admin/integrations/check        un vrai ping borne (10 s)
 * ```
 *
 * Aucun secret n'atteint jamais la reponse, un journal ou la piste d'audit :
 * seuls l'agent, le `kind` et l'issue y sont.
 *
 * Deplace tel quel de `dashboard-server.ts` (ADR-0017).
 */

import type {
  AdminConnectMailParams,
  AdminIntegrationKind,
  AdminMailSettingsPatch,
} from '../admin-actions.js';
import type { RouteContext, RouteSpec } from '../server/context.js';
import { errorMessage, readJsonBody, toStringArray, writeJson } from '../server/http.js';

export const domain = 'integrations';

/**
 * The integrations the dashboard may connect, check and disconnect. A body's
 * `kind` is untrusted input, so it is narrowed here rather than cast --
 * widened in phase 9 with `mail`.
 */
function isIntegrationKind(value: unknown): value is AdminIntegrationKind {
  return value === 'github' || value === 'slack' || value === 'mail';
}

/** Same narrowing for `POST /api/admin/integrations/mail`'s `provider`. */
function isMailProvider(value: unknown): value is AdminConnectMailParams['provider'] {
  return value === 'gmail' || value === 'yahoo' || value === 'outlook' || value === 'custom';
}

export const routes: readonly RouteSpec[] = [
  { method: 'POST', path: '/api/admin/slack', role: 'operator', handler: 'handleConnectSlack' },
  {
    method: 'POST',
    path: '/api/admin/mail/settings',
    role: 'operator',
    handler: 'handleSetMailSettings',
  },
  {
    method: 'GET',
    path: '/api/admin/integrations',
    role: 'viewer',
    handler: 'handleListIntegrations',
  },
  {
    method: 'POST',
    path: '/api/admin/integrations/github',
    role: 'operator',
    handler: 'handleConnectGithub',
  },
  {
    method: 'POST',
    path: '/api/admin/integrations/mail',
    role: 'operator',
    handler: 'handleConnectMail',
  },
  {
    method: 'POST',
    path: '/api/admin/integrations/disconnect',
    role: 'operator',
    handler: 'handleDisconnectIntegration',
  },
  {
    method: 'POST',
    path: '/api/admin/integrations/check',
    role: 'operator',
    handler: 'handleCheckIntegration',
  },
];

/* ---- Dispatch ---- */

const INTEGRATION_ACTIONS: readonly string[] = ['github', 'mail', 'disconnect', 'check'];

function isSlack(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'slack';
}

function isMailSettings(s: readonly string[]): boolean {
  return (
    s.length === 4 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'mail' && s[3] === 'settings'
  );
}

function isIntegrationsList(s: readonly string[]): boolean {
  return s.length === 3 && s[0] === 'api' && s[1] === 'admin' && s[2] === 'integrations';
}

function isIntegrationAction(s: readonly string[]): boolean {
  return (
    s.length === 4 &&
    s[0] === 'api' &&
    s[1] === 'admin' &&
    s[2] === 'integrations' &&
    INTEGRATION_ACTIONS.includes(s[3] ?? '')
  );
}

export function matches(segments: readonly string[]): boolean {
  return (
    isSlack(segments) ||
    isMailSettings(segments) ||
    isIntegrationsList(segments) ||
    isIntegrationAction(segments)
  );
}

export async function handle(ctx: RouteContext): Promise<void> {
  const { res, segments, method } = ctx;

  if (ctx.admin === undefined) {
    writeJson(res, 404, { error: 'route inconnue' });
    return;
  }

  if (isIntegrationsList(segments)) {
    if (method !== 'GET') {
      writeJson(res, 405, { error: 'methode non autorisee' });
      return;
    }
    await handleListIntegrations(ctx, ctx.admin);
    return;
  }

  if (method !== 'POST') {
    writeJson(res, 405, { error: 'methode non autorisee' });
    return;
  }

  if (isSlack(segments)) {
    await handleConnectSlack(ctx, ctx.admin);
    return;
  }
  if (isMailSettings(segments)) {
    await handleSetMailSettings(ctx, ctx.admin);
    return;
  }
  switch (segments[3]) {
    case 'github':
      await handleConnectGithub(ctx, ctx.admin);
      return;
    case 'mail':
      await handleConnectMail(ctx, ctx.admin);
      return;
    case 'disconnect':
      await handleDisconnectIntegration(ctx, ctx.admin);
      return;
    default:
      await handleCheckIntegration(ctx, ctx.admin);
      return;
  }
}

async function handleConnectSlack(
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
  const botToken = typeof b['botToken'] === 'string' ? b['botToken'] : undefined;
  const appToken = typeof b['appToken'] === 'string' ? b['appToken'] : undefined;
  if (agent === undefined || botToken === undefined || appToken === undefined) {
    await ctx.auditRefused(
      'slack.connected',
      agent ?? 'inconnu',
      'agent, botToken et appToken requis',
    );
    writeJson(res, 400, { error: 'agent, botToken et appToken requis' });
    return;
  }
  try {
    const result = await admin.connectSlack({ agent, botToken, appToken });
    if (result.ok) {
      // NEVER the tokens -- only the agent name.
      await ctx.auditAdmin('admin.slack.connected', agent);
    } else {
      await ctx.auditRefused('slack.connected', agent, 'echec (voir logs)');
    }
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // NEVER the tokens -- only the agent name and the (non-secret) error message.
    await ctx.auditRefused('slack.connected', agent, message);
    writeJson(res, 400, { error: message });
  }
}
/**
 * `POST /api/admin/mail/settings` -- the operational half of `agent.yaml`'s
 * `mail:` block.
 *
 * The audit entry records WHICH FIELDS changed, never their values: an
 * `allow_senders` list is a list of real people's addresses, and an
 * append-only file is the last place to accumulate them.
 */
async function handleSetMailSettings(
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
    await ctx.auditRefused('mail.settings', 'inconnu', 'agent requis');
    writeJson(res, 400, { error: 'agent requis' });
    return;
  }
  const patch: AdminMailSettingsPatch = {};
  const allowSenders = toStringArray(b['allowSenders']);
  if (allowSenders !== undefined) patch.allowSenders = allowSenders;
  const autoSendDomains = toStringArray(b['autoSendDomains']);
  if (autoSendDomains !== undefined) patch.autoSendDomains = autoSendDomains;
  if (b['sendPolicy'] === 'ask' || b['sendPolicy'] === 'auto') {
    patch.sendPolicy = b['sendPolicy'];
  }
  if (typeof b['pollInterval'] === 'string' && b['pollInterval'].trim() !== '') {
    patch.pollInterval = b['pollInterval'].trim();
  }
  if (Object.keys(patch).length === 0) {
    await ctx.auditRefused('mail.settings', agent, 'aucun champ');
    writeJson(res, 400, { error: 'aucun réglage à appliquer' });
    return;
  }
  try {
    const result = await admin.setMailSettings(agent, patch);
    if (!result.ok) {
      await ctx.auditRefused('mail.settings', agent, result.error ?? 'echec');
      writeJson(res, 400, result);
      return;
    }
    await ctx.auditAdmin('admin.mail.settings.updated', agent, {
      fields: Object.keys(patch),
    });
    writeJson(res, 200, result);
  } catch (error) {
    const message = errorMessage(error);
    await ctx.auditRefused('mail.settings', agent, message);
    writeJson(res, 400, { ok: false, error: message });
  }
}

/**
 * `POST /api/admin/peers` -- replace `slack.peer_agents` by agent NAME.
 *
 * Names only: the implementation resolves each one to the Slack id already
 * on disk (`state/slack-identity.json`). Accepting an id from the browser
 * would let a request declare a peer pointing at an arbitrary Slack account,
 * which the anti-loop counter and the designated-responder rule both trust.

// ---------------------------------------------------------------------
// Integrations (phase 8): GitHub/Slack/Claude, manageable from the
// dashboard. `listIntegrations` is read-only (vault PRESENCE only, never
// journaled); the other three mutate or ping a live provider and are
// always journaled, success or refusal -- never with the secret itself.
// ---------------------------------------------------------------------

/** `GET /api/admin/integrations?agent=` -- read-only, never journaled. */
async function handleListIntegrations(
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
    const result = await admin.listIntegrations(agent);
    writeJson(res, 200, result);
  } catch (error) {
    writeJson(res, 404, { error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * `POST /api/admin/integrations/github` -- exactly `aziz connect github --pat`'s
 * path. `pat` NEVER appears in the response, a log line, or the audit
 * journal -- only the agent name and the outcome (`ok`/`kind`) are.
 */
async function handleConnectGithub(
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
  const pat = typeof b['pat'] === 'string' ? b['pat'] : undefined;
  if (agent === undefined || agent.trim() === '' || pat === undefined || pat.trim() === '') {
    await ctx.auditAdmin('admin.integration.connected.refused', agent ?? 'inconnu', {
      kind: 'github',
      ok: false,
    });
    writeJson(res, 400, { error: 'agent et pat requis' });
    return;
  }
  try {
    const result = await admin.connectGitHub({ agent, pat });
    await ctx.auditAdmin(
      result.ok ? 'admin.integration.connected' : 'admin.integration.connected.refused',
      agent,
      { kind: 'github', ok: result.ok },
    );
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditAdmin('admin.integration.connected.refused', agent, {
      kind: 'github',
      ok: false,
    });
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/integrations/mail` -- exactly `aziz connect mail`'s path.
 * `appPassword` NEVER appears in the response, a log line, or the audit
 * journal: only the agent, the provider and the outcome are journaled.
 */
async function handleConnectMail(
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
  const provider = b['provider'];
  const address = typeof b['address'] === 'string' ? b['address'] : undefined;
  const appPassword = typeof b['appPassword'] === 'string' ? b['appPassword'] : undefined;
  const rawSenders = b['allowSenders'];
  const allowSenders = Array.isArray(rawSenders)
    ? rawSenders.filter((entry): entry is string => typeof entry === 'string')
    : undefined;
  if (
    agent === undefined ||
    agent.trim() === '' ||
    !isMailProvider(provider) ||
    address === undefined ||
    address.trim() === '' ||
    appPassword === undefined ||
    appPassword.trim() === ''
  ) {
    await ctx.auditAdmin('admin.integration.connected.refused', agent ?? 'inconnu', {
      kind: 'mail',
      ok: false,
    });
    writeJson(res, 400, {
      error: 'agent, provider (gmail|yahoo|outlook|custom), address et appPassword requis',
    });
    return;
  }
  try {
    const result = await admin.connectMail({
      agent,
      provider,
      address,
      appPassword,
      ...(allowSenders === undefined ? {} : { allowSenders }),
    });
    await ctx.auditAdmin(
      result.ok ? 'admin.integration.connected' : 'admin.integration.connected.refused',
      agent,
      { kind: 'mail', provider, ok: result.ok },
    );
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditAdmin('admin.integration.connected.refused', agent, {
      kind: 'mail',
      ok: false,
    });
    writeJson(res, 400, { error: message });
  }
}

/** `POST /api/admin/integrations/disconnect` -- removes `kind`'s vault keys for the agent. */
async function handleDisconnectIntegration(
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
  const kind = b['kind'];
  if (agent === undefined || agent.trim() === '' || !isIntegrationKind(kind)) {
    await ctx.auditRefused(
      'integration.disconnected',
      agent ?? 'inconnu',
      'agent et kind (github|slack|mail) requis',
    );
    writeJson(res, 400, { error: 'agent et kind (github|slack|mail) requis' });
    return;
  }
  try {
    const result = await admin.disconnectIntegration({ agent, kind });
    await ctx.auditAdmin('admin.integration.disconnected', agent, { kind, ok: result.ok });
    writeJson(res, result.ok ? 200 : 400, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('integration.disconnected', agent, message);
    writeJson(res, 400, { error: message });
  }
}

/**
 * `POST /api/admin/integrations/check` -- a REAL, bounded (10s) ping
 * against the live provider. `ok:false` is a normal outcome (a bad
 * credential, an unreachable API), not a refusal -- only a malformed
 * request or an unknown agent is journaled as `.refused`.
 */
async function handleCheckIntegration(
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
  const kind = b['kind'];
  if (agent === undefined || agent.trim() === '' || !isIntegrationKind(kind)) {
    await ctx.auditRefused(
      'integration.checked',
      agent ?? 'inconnu',
      'agent et kind (github|slack|mail) requis',
    );
    writeJson(res, 400, { error: 'agent et kind (github|slack|mail) requis' });
    return;
  }
  try {
    const result = await admin.checkIntegration({ agent, kind });
    await ctx.auditAdmin('admin.integration.checked', agent, { kind, ok: result.ok });
    writeJson(res, 200, result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.auditRefused('integration.checked', agent, message);
    writeJson(res, 404, { error: message });
  }
}
