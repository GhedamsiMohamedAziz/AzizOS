/**
 * Le dispatch par domaine (ADR-0017).
 *
 * L'ancien `route()` etait une chaine de `if` lineaire de ~1 900 lignes. Elle
 * est remplacee par une boucle SYNCHRONE sur {@link ROUTE_MODULES} : chaque
 * module repond `matches(segments, method)` sans jamais rendre la main a la
 * boucle d'evenements, et seul le module retenu est `await`e. Le nombre de
 * sauts de microtache avant un gestionnaire est donc exactement celui d'avant
 * (zero), ce qui est la propriete que ce fichier defend depuis qu'un `await`
 * inconditionnel a transforme trois `405` en `400` (voir `context.ts`).
 *
 * L'ORDRE DU TABLEAU suit celui de l'ancienne chaine, pour qu'une lecture
 * cote a cote reste possible. Il n'est cependant pas porteur de correction :
 * les jeux de chemins des modules sont DISJOINTS, et le test d'inventaire
 * (`routes-inventory.test.ts`) le verifie route par route.
 */

import * as alerts from '../routes/alerts.js';
import * as company from '../routes/company.js';
import * as consoleRoutes from '../routes/console.js';
import * as agents from '../routes/agents.js';
import * as costs from '../routes/costs.js';
import * as github from '../routes/github.js';
import * as system from '../routes/system.js';
import * as users from '../routes/users.js';
import * as approvals from '../routes/approvals.js';
import * as integrations from '../routes/integrations.js';
import * as audit from '../routes/audit.js';
import * as backup from '../routes/backup.js';
import * as journal from '../routes/journal.js';
import * as supervision from '../routes/supervision.js';
import * as workflows from '../routes/workflows.js';
import * as policy from '../routes/policy.js';
import * as lifecycle from '../routes/lifecycle.js';
import * as memory from '../routes/memory.js';
import type { RouteContext, RouteModule, RouteSpec } from './context.js';
import { writeJson } from './http.js';

/** Tous les domaines, dans l'ordre de l'ancienne chaine de `if`. */
export const ROUTE_MODULES: readonly RouteModule[] = [
  system,
  agents,
  workflows,
  consoleRoutes,
  costs,
  alerts,
  journal,
  approvals,
  company,
  github,
  integrations,
  supervision,
  lifecycle,
  policy,
  audit,
  backup,
  memory,
  users,
];

/** Une entree d'inventaire, avec le domaine qui la sert. */
export interface InventoryEntry extends RouteSpec {
  domain: string;
}

/** L'inventaire complet, tel que `docs/web/routes.md` doit le decrire. */
export function allRoutes(): InventoryEntry[] {
  return ROUTE_MODULES.flatMap((module) =>
    module.routes.map((route) => ({ ...route, domain: module.domain })),
  );
}

/**
 * Dispatch une requete deja authentifiee ET autorisee vers le premier domaine
 * qui la reconnait ; `404 { error: 'route inconnue' }` quand aucun ne la
 * reconnait -- exactement la derniere ligne de l'ancien `route()`.
 *
 * La boucle est SYNCHRONE jusqu'au module retenu : voir l'en-tete du fichier.
 */
export async function dispatch(ctx: RouteContext): Promise<void> {
  for (const module of ROUTE_MODULES) {
    if (module.matches(ctx.segments, ctx.method)) {
      await module.handle(ctx);
      return;
    }
  }
  writeJson(ctx.res, 404, { error: 'route inconnue' });
}
