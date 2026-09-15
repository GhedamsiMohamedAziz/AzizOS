import { describe, expect, it } from 'vitest';

import { describeOutputSchema, validateOutput } from './output-schema.js';
import { parseWorkflowDefinition } from './validate.js';

/** The `output_schema` of the first step of a definition, parsed for real. */
function schemaOf(yaml: string): ReturnType<typeof parseWorkflowDefinition> {
  return parseWorkflowDefinition(yaml);
}

const DEFINITION = `name: demo
description: Demo
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1
steps:
  - id: demander
    type: ask
    agent: leo
    prompt: Bonjour
    output_schema:
      type: object
      required: [titre, total]
      properties:
        titre: { type: string }
        total: { type: number }
        ok: { type: boolean }
        etiquettes: { type: array, items: { type: string } }
`;

const schema = (() => {
  const step = schemaOf(DEFINITION).definition.steps[0];
  return step?.type === 'ask' ? step.output_schema : undefined;
})();

describe('validateOutput', () => {
  it('accepte un objet conforme, et laisse passer les cles en trop', () => {
    const result = validateOutput(
      { titre: 'a', total: 3, ok: true, etiquettes: ['x'], bonus: 'ignoré' },
      schema,
    );
    expect(result.ok).toBe(true);
  });

  it('refuse ce qui n’est pas un objet JSON', () => {
    expect(validateOutput('texte', schema)).toMatchObject({ ok: false });
    expect(validateOutput([1, 2], schema)).toMatchObject({ ok: false });
    expect(validateOutput(null, schema)).toMatchObject({ ok: false });
  });

  it('nomme chaque manquement en francais, pour le renvoyer a l’agent', () => {
    const result = validateOutput({ total: 'douze', etiquettes: ['a', 3] }, schema);
    expect(result.ok).toBe(false);
    const errors = result.ok ? [] : result.errors;
    expect(errors).toContain('propriété obligatoire absente : "titre"');
    expect(errors).toContain('attendu un nombre pour "total", reçu une chaîne');
    expect(errors).toContain(
      'attendu un tableau de chaînes pour "etiquettes" : l\'élément 1 est un nombre',
    );
  });

  it('refuse un nombre non fini', () => {
    expect(validateOutput({ titre: 'a', total: Number.NaN }, schema)).toMatchObject({ ok: false });
  });

  it('sans schema, tout objet passe', () => {
    expect(validateOutput({ n_importe: 1 }, undefined)).toMatchObject({ ok: true });
    expect(validateOutput('texte', undefined)).toMatchObject({ ok: false });
  });
});

describe('describeOutputSchema', () => {
  it('genere le contrat que lit l’agent', () => {
    const text = describeOutputSchema(schema);
    expect(text).toContain('- titre : string (obligatoire)');
    expect(text).toContain('- total : number (obligatoire)');
    expect(text).toContain('- ok : boolean');
    expect(text).toContain('- etiquettes : array<string>');
    expect(text).not.toContain('ok : boolean (obligatoire)');
  });

  it('le dit quand il n’y a pas de schema', () => {
    expect(describeOutputSchema(undefined)).toContain('aucun schéma déclaré');
  });
});
