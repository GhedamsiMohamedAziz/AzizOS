/**
 * Real tests for the definition schema: what it accepts, what it refuses, and
 * that every refusal says WHERE in French.
 *
 * No mocks anywhere -- the schema is pure, and these are the real documents an
 * operator would write.
 */

import { describe, expect, it } from 'vitest';

import { WorkflowValidationError } from './errors.js';
import {
  COMMAND_ALLOWLIST,
  durationToMs,
  isAllowedCommand,
  MAX_CONCURRENCY,
  MAX_FAN_OUT,
  WORKFLOW_EVENTS,
} from './schema.js';
import { parseWorkflowDefinition } from './validate.js';

/** A minimal, valid definition; `extra` is appended verbatim under `steps:`. */
function definition(body: string): string {
  return `name: demo
description: Un workflow de demonstration
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1.0
${body}`;
}

/** Parse and return the issues of the refusal, or fail the test. */
function issuesOf(yamlText: string): { path: string; message: string }[] {
  try {
    parseWorkflowDefinition(yamlText);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowValidationError);
    return [...(error as WorkflowValidationError).issues];
  }
  throw new Error('la definition aurait du etre refusee');
}

describe('workflowDefinitionSchema', () => {
  it('accepte une definition minimale et applique les defauts', () => {
    const { definition: parsed } = parseWorkflowDefinition(
      definition(`steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`),
    );
    expect(parsed.enabled).toBe(true);
    expect(parsed.vars).toEqual({});
    expect(parsed.limits.concurrency).toBe(1);
    expect(parsed.limits.missed).toBe('skip');
    expect(parsed.limits.on_concurrent).toBe('queue');
    expect(parsed.steps[0]?.needs).toEqual([]);
    expect(parsed.steps[0]?.on_failure).toBe('fail');
    expect(parsed.steps[0]?.retries).toBe(0);
  });

  it('refuse une cle inconnue, en la nommant, avec son chemin', () => {
    const issues = issuesOf(
      definition(`steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
    retry_forever: true
`),
    );
    expect(issues).toEqual([{ path: 'steps[0]', message: 'clé(s) inconnue(s) : retry_forever' }]);
  });

  it('refuse un budget nul ou negatif', () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 0
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues).toEqual([
      { path: 'limits.budget_usd', message: 'attendu un plafond strictement positif, en dollars' },
    ]);
  });

  it('exige un budget : "oublie" ne veut pas dire "illimite"', () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits: {}
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues).toContainEqual({
      path: 'limits.budget_usd',
      message: 'champ obligatoire manquant',
    });
  });

  it('refuse un fuseau inconnu', () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Mars/Olympus
triggers:
  - manual: true
limits:
  budget_usd: 1
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues).toEqual([
      { path: 'timezone', message: 'fuseau IANA inconnu (ex. "Africa/Tunis")' },
    ]);
  });

  it(`refuse une concurrence au-dela de ${String(MAX_CONCURRENCY)}`, () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1
  concurrency: 6
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues[0]?.path).toBe('limits.concurrency');
    expect(issues[0]?.message).toContain('5 au plus');
  });

  it('refuse une commande hors liste blanche, et une commande qui ne commence pas par "aziz "', () => {
    const outside = issuesOf(
      definition(`steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz deploy leo
`),
    );
    expect(outside[0]?.path).toBe('steps[0].run');
    expect(outside[0]?.message).toContain('liste blanche');

    const shell = issuesOf(
      definition(`steps:
  - id: sonder
    type: command
    agent: leo
    run: rm -rf /
`),
    );
    expect(shell.map((issue) => issue.message)).toContain(
      'une commande doit commencer par "aziz "',
    );
  });

  it("refuse un type d'etape inconnu", () => {
    const issues = issuesOf(
      definition(`steps:
  - id: sonder
    type: teleport
    agent: leo
`),
    );
    expect(issues[0]?.path).toBe('steps[0].type');
  });

  it('exige un agent pour les etapes qui tournent chez un agent', () => {
    const issues = issuesOf(
      definition(`steps:
  - id: demander
    type: ask
    prompt: Bonjour
`),
    );
    expect(issues).toContainEqual({
      path: 'steps[0].agent',
      message: 'champ obligatoire manquant',
    });
  });

  it('accepte approval / branch / wait sans agent', () => {
    const { definition: parsed } = parseWorkflowDefinition(
      definition(`steps:
  - id: patienter
    type: wait
    duration: 15m
  - id: choisir
    type: branch
    needs: [patienter]
    when: vars.mode == 'complet'
  - id: valider
    type: approval
    needs: [choisir]
    to: slack:U12AB34CD
    via: leo
    summary: A valider
`),
    );
    expect(parsed.steps).toHaveLength(3);
  });

  it('exige "via" pour une approbation Slack ou mail, et le refuse pour un role', () => {
    expect(
      issuesOf(
        definition(`steps:
  - id: valider
    type: approval
    to: slack:U12AB34CD
    summary: A valider
`),
      ).map((issue) => issue.message),
    ).toContain('une approbation "slack:" ou "mail:" doit déclarer "via: <agent>"');

    expect(
      issuesOf(
        definition(`steps:
  - id: valider
    type: approval
    to: admin
    via: leo
    summary: A valider
`),
      ).map((issue) => issue.message),
    ).toContain('"via" n\'a de sens que pour une approbation "slack:" ou "mail:"');

    const { definition: parsed } = parseWorkflowDefinition(
      definition(`steps:
  - id: valider
    type: approval
    to: mail:patron@example.com
    via: leo
    summary: A valider
`),
    );
    expect(parsed.steps[0]?.type).toBe('approval');
  });

  it("refuse une cible d'approbation qui n'est ni un role, ni un utilisateur, ni un id Slack", () => {
    const issues = issuesOf(
      definition(`steps:
  - id: valider
    type: approval
    to: tout-le-monde
    summary: A valider
`),
    );
    expect(issues).toEqual([
      {
        path: 'steps[0].to',
        message: 'attendu "admin", "operator", "user:<id>", "slack:<Uxxxx>" ou "mail:<adresse>"',
      },
    ]);
  });

  it('refuse une etape "wait" sans attente, ou avec les deux', () => {
    expect(
      issuesOf(
        definition(`steps:
  - id: patienter
    type: wait
`),
      )[0]?.message,
    ).toContain('exactement un de "duration" ou "event"');
    expect(
      issuesOf(
        definition(`steps:
  - id: patienter
    type: wait
    duration: 5m
    event: pr.merged
`),
      )[0]?.message,
    ).toContain('exactement un de "duration" ou "event"');
  });

  it('refuse une etape "notify" sans canal', () => {
    expect(
      issuesOf(
        definition(`steps:
  - id: prevenir
    type: notify
    agent: leo
`),
      )[0]?.message,
    ).toContain('au moins "mail" ou "slack"');
  });

  it(`refuse un fan_out au-dela de ${String(MAX_FAN_OUT)}`, () => {
    const issues = issuesOf(
      definition(`steps:
  - id: lister
    type: ask
    agent: leo
    prompt: Liste
  - id: repartir
    type: fan_out
    agent: leo
    needs: [lister]
    for_each: \${{ steps.lister.output.items }}
    prompt: Traite \${{ item }}
    max: 26
`),
    );
    expect(issues[0]?.path).toBe('steps[1].max');
    expect(issues[0]?.message).toContain('25 au plus');
  });

  it('refuse plus de 3 tentatives', () => {
    const issues = issuesOf(
      definition(`steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
    on_failure: retry
    retries: 4
`),
    );
    expect(issues[0]?.path).toBe('steps[0].retries');
  });

  it('refuse un output_schema dont "required" sort de "properties"', () => {
    const issues = issuesOf(
      definition(`steps:
  - id: demander
    type: ask
    agent: leo
    prompt: Bonjour
    output_schema:
      type: object
      required: [absent]
      properties:
        present: { type: string }
`),
    );
    expect(issues[0]?.message).toContain('doit exister dans "properties"');
  });

  it('refuse un evenement inconnu et accepte chacun des evenements v1', () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - event: lune.pleine
limits:
  budget_usd: 1
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues[0]?.path).toBe('triggers[0]');

    for (const event of WORKFLOW_EVENTS.filter((name) => name !== 'workflow.failed')) {
      expect(() =>
        parseWorkflowDefinition(
          `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - event: ${event}
limits:
  budget_usd: 1
steps:
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`,
        ),
      ).not.toThrow();
    }
  });

  it('refuse un YAML illisible avec un message francais', () => {
    const issues = issuesOf('name: [demo\n');
    expect(issues[0]?.path).toBe('<racine>');
    expect(issues[0]?.message).toContain('document YAML illisible');
  });
});

describe('isAllowedCommand', () => {
  it('accepte exactement les prefixes de la liste blanche, et leurs arguments', () => {
    for (const prefix of COMMAND_ALLOWLIST) {
      expect(isAllowedCommand(prefix)).toBe(true);
      expect(isAllowedCommand(`${prefix} --json`)).toBe(true);
    }
  });

  it('refuse un prefixe qui ressemble sans en etre un', () => {
    expect(isAllowedCommand('aziz costume')).toBe(false);
    expect(isAllowedCommand('aziz')).toBe(false);
    expect(isAllowedCommand('/usr/bin/aziz cost')).toBe(false);
    expect(isAllowedCommand('aziz task remove')).toBe(false);
  });
});

describe('durationToMs', () => {
  it('convertit chaque unite', () => {
    expect(durationToMs('30s')).toBe(30_000);
    expect(durationToMs('15m')).toBe(900_000);
    expect(durationToMs('2h')).toBe(7_200_000);
    expect(durationToMs('7d')).toBe(604_800_000);
  });

  it('refuse une duree malformee plutot que de rendre NaN', () => {
    expect(() => durationToMs('2 heures')).toThrow(/durée invalide/);
  });
});
