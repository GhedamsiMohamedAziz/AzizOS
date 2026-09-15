/**
 * L'inventaire des routes (ADR-0017, point 1) et sa preuve de non-derive.
 *
 * `docs/web/routes.md` est ecrit a la main -- c'est de la documentation, elle
 * explique. Mais une doc de routes qui derive est pire que pas de doc : elle
 * fait perdre du temps a celui qui la croit. Ce test ferme la porte de trois
 * facons :
 *
 *  1. la TABLE du document doit etre exactement l'inventaire que les modules
 *     declarent (`allRoutes()`) -- ni une route en trop, ni une en moins ;
 *  2. chaque route declaree doit etre RECONNUE par le `matches()` de son
 *     domaine, sur un chemin concret derive de son motif ;
 *  3. le role documente doit etre celui que `requiredRole` calcule vraiment,
 *     puisque c'est lui, et lui seul, qui autorise avant le dispatch.
 *
 * Ce que le test ne peut pas verifier : qu'aucune route n'existe en dehors de
 * cet inventaire. Le dispatch passe par `matches()`, et un `matches()` plus
 * large que ses `routes` resterait invisible ici -- c'est la suite HTTP
 * existante (`dashboard-server.test.ts` et ses voisins) qui couvre ce cas.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { requiredRole } from './server/auth.js';
import { allRoutes, ROUTE_MODULES } from './server/router.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DOC = join(REPO_ROOT, 'docs', 'web', 'routes.md');

/** `/api/agents/<agent>/now` -> `['api','agents','x','now']`. */
function sampleSegments(path: string): string[] {
  return path
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith('<') ? 'x' : s));
}

/** Une ligne du tableau du document, normalisee. */
interface DocRow {
  method: string;
  path: string;
  role: string;
  domain: string;
  handler: string;
}

function parseDoc(markdown: string): DocRow[] {
  const rows: DocRow[] = [];
  for (const line of markdown.split('\n')) {
    if (!line.startsWith('| `')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim().replace(/^`|`$/g, ''));
    const [method, path, role, domain, handler] = cells;
    if (
      method === undefined ||
      path === undefined ||
      role === undefined ||
      domain === undefined ||
      handler === undefined
    ) {
      continue;
    }
    rows.push({ method, path, role, domain, handler });
  }
  return rows;
}

function key(row: { method: string; path: string }): string {
  return `${row.method} ${row.path}`;
}

describe('inventaire des routes', () => {
  const inventory = allRoutes();

  it('declare au moins une centaine de routes, sur tous les domaines', () => {
    expect(inventory.length).toBeGreaterThan(100);
    expect(new Set(inventory.map((r) => r.domain)).size).toBe(ROUTE_MODULES.length);
  });

  it('ne declare jamais deux fois la meme (methode, chemin)', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];
    for (const route of inventory) {
      const existing = seen.get(key(route));
      if (existing !== undefined) duplicates.push(`${key(route)} (${existing} + ${route.domain})`);
      else seen.set(key(route), route.domain);
    }
    expect(duplicates).toEqual([]);
  });

  it('chaque route est reconnue par le matches() de son domaine', () => {
    const unmatched: string[] = [];
    for (const route of inventory) {
      const module = ROUTE_MODULES.find((m) => m.domain === route.domain);
      expect(module, `domaine inconnu : ${route.domain}`).toBeDefined();
      if (!module!.matches(sampleSegments(route.path), route.method)) {
        unmatched.push(`${key(route)} -> ${route.domain}`);
      }
    }
    expect(unmatched).toEqual([]);
  });

  it('le role declare est celui que requiredRole calcule', () => {
    const wrong: string[] = [];
    for (const route of inventory) {
      const actual = requiredRole(sampleSegments(route.path), route.method);
      if (actual !== route.role) wrong.push(`${key(route)} : doc ${route.role}, moteur ${actual}`);
    }
    expect(wrong).toEqual([]);
  });

  it('docs/web/routes.md decrit exactement cet inventaire', async () => {
    const documented = parseDoc(await readFile(DOC, 'utf8'));
    const documentedKeys = documented.map(key).sort();
    const actualKeys = inventory.map(key).sort();
    expect(documentedKeys).toEqual(actualKeys);

    const byKey = new Map(inventory.map((r) => [key(r), r]));
    const drifted: string[] = [];
    for (const row of documented) {
      const route = byKey.get(key(row))!;
      if (row.role !== route.role || row.domain !== route.domain || row.handler !== route.handler) {
        drifted.push(
          `${key(row)} : doc ${row.role}/${row.domain}/${row.handler}, code ${route.role}/${route.domain}/${route.handler}`,
        );
      }
    }
    expect(drifted).toEqual([]);
  });

  it('documente `GET /healthz`, la seule route servie avant authentification', async () => {
    const markdown = await readFile(DOC, 'utf8');
    expect(markdown).toContain('## Avant authentification');
    expect(markdown).toContain('GET /healthz');
    // Elle n'est PAS dans la table du routeur : `DashboardServer.handle` y
    // repond avant de resoudre un principal.
    expect(inventory.some((r) => r.path === '/healthz')).toBe(false);
  });
});
