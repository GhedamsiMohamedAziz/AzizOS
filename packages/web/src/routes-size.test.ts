/**
 * Le garde-fou de taille du decoupage (ADR-0017, point 4).
 *
 * `dashboard-server.ts` a atteint 9 021 lignes parce que rien ne l'en
 * empechait : chaque lot y ajoutait « juste une route de plus ». Ces deux
 * bornes sont la reponse -- elles ne jugent pas la qualite du code, elles
 * rendent la derive VISIBLE au moment ou elle commence, pas trois ans apres.
 *
 * Depasser une borne n'est pas interdit : c'est le signal qu'un module porte
 * deux sujets et qu'il faut le couper (c'est exactement ce qui est arrive a
 * `routes/company.ts`, coupe en deux le jour ou il a franchi 900 lignes).
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SRC = dirname(fileURLToPath(import.meta.url));

/** Le routeur mince : cycle de vie, verrou d'instance, pipeline, reexports. */
const DASHBOARD_SERVER_MAX_LINES = 800;

/** Un module de domaine. Au-dela, il en porte deux. */
const ROUTE_MODULE_MAX_LINES = 900;

async function lineCount(path: string): Promise<number> {
  return (await readFile(path, 'utf8')).split('\n').length;
}

describe('taille des modules du dashboard', () => {
  it(`dashboard-server.ts reste sous ${String(DASHBOARD_SERVER_MAX_LINES)} lignes`, async () => {
    const lines = await lineCount(join(SRC, 'dashboard-server.ts'));
    expect(lines).toBeLessThanOrEqual(DASHBOARD_SERVER_MAX_LINES);
  });

  it(`aucun module de routes/ ne depasse ${String(ROUTE_MODULE_MAX_LINES)} lignes`, async () => {
    const dir = join(SRC, 'routes');
    const files = (await readdir(dir)).filter(
      (name) => name.endsWith('.ts') && !name.endsWith('.test.ts'),
    );
    // Le decoupage a bien produit des modules : un repertoire vide ferait
    // passer ce test sans rien verifier.
    expect(files.length).toBeGreaterThan(10);

    const oversized: Array<{ file: string; lines: number }> = [];
    for (const file of files) {
      const lines = await lineCount(join(dir, file));
      if (lines > ROUTE_MODULE_MAX_LINES) oversized.push({ file, lines });
    }
    expect(oversized).toEqual([]);
  });
});
