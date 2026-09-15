/**
 * The six examples of `docs/plans/workflows-cron.md` §1 must all be valid.
 *
 * This is the acceptance test of lot 1 ("`aziz workflow validate` sur les 6
 * exemples"): the files really shipped in `workflows/examples/` are really
 * read from disk and really validated, so an example that drifts away from
 * the schema breaks the build instead of breaking an operator's first
 * `aziz workflow import`.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isCronTrigger, isEventTrigger } from './schema.js';
import { parseWorkflowDefinition } from './validate.js';

/** `<repo>/workflows/examples`, from `packages/workflows/src`. */
const EXAMPLES_DIR = join(import.meta.dirname, '..', '..', '..', 'workflows', 'examples');

/** The six use cases the plan promises, by file name. */
const EXPECTED = [
  'backlog-lundi.yaml',
  // Lot 2's own example: `rapport-hebdo` needs `ask`/`approval`/`notify`
  // (lot 3), so the engine's end-to-end proof runs this one instead -- the
  // same Friday report, cut down to the `command` + `task` half that lot 2
  // executes for real.
  'cout-hebdo.yaml',
  'post-merge-check.yaml',
  'rapport-hebdo.yaml',
  'retro-equipe-mensuelle.yaml',
  'revue-pr-quotidienne.yaml',
  'triage-mail.yaml',
];

describe('workflows/examples', () => {
  it('contient les six exemples du plan, plus celui du lot 2', async () => {
    expect((await readdir(EXAMPLES_DIR)).sort()).toEqual(EXPECTED);
  });

  it.each(EXPECTED)('%s est valide', async (fileName) => {
    const yamlText = await readFile(join(EXAMPLES_DIR, fileName), 'utf8');
    const { definition, order } = parseWorkflowDefinition(yamlText);
    expect(`${definition.name}.yaml`).toBe(fileName);
    expect(order).toHaveLength(definition.steps.length);
    expect(definition.limits.budget_usd).toBeGreaterThan(0);
  });

  it('couvre les deux familles de declencheurs du plan', async () => {
    const definitions = await Promise.all(
      EXPECTED.map(async (fileName) =>
        parseWorkflowDefinition(await readFile(join(EXAMPLES_DIR, fileName), 'utf8')),
      ),
    );
    const triggers = definitions.flatMap(({ definition }) => definition.triggers);
    expect(triggers.some(isCronTrigger)).toBe(true);
    expect(triggers.some(isEventTrigger)).toBe(true);
  });

  it("couvre les huit types d'etapes annonces... ou dit lesquels manquent", async () => {
    const definitions = await Promise.all(
      EXPECTED.map(async (fileName) =>
        parseWorkflowDefinition(await readFile(join(EXAMPLES_DIR, fileName), 'utf8')),
      ),
    );
    const used = new Set(
      definitions.flatMap(({ definition }) => definition.steps.map((step) => step.type)),
    );
    // `branch` n'est utilise par aucun exemple du plan : les six cas d'usage
    // expriment leurs conditions avec `when` sur l'etape concernee, ce qui est
    // la meme chose en plus lisible. Le type reste supporte par le schema.
    expect([...used].sort()).toEqual([
      'approval',
      'ask',
      'command',
      'fan_out',
      'notify',
      'task',
      'wait',
    ]);
  });
});
