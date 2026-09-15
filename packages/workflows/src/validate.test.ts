/**
 * Real tests for the semantic layer: the graph, and whether a reference can
 * actually be resolved when the step runs.
 */

import { describe, expect, it } from 'vitest';

import { WorkflowValidationError } from './errors.js';
import { parseWorkflowDefinition, workflowFailureCycles } from './validate.js';
import type { WorkflowDefinition } from './schema.js';

function definition(steps: string, head = ''): string {
  return `name: demo
description: Un workflow de demonstration
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1.0
vars:
  cible: aziz@heal.dev
${head}steps:
${steps}`;
}

function issuesOf(yamlText: string): { path: string; message: string }[] {
  try {
    parseWorkflowDefinition(yamlText);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowValidationError);
    return [...(error as WorkflowValidationError).issues];
  }
  throw new Error('la definition aurait du etre refusee');
}

describe('DAG', () => {
  it('calcule un ordre topologique stable, dependances en premier', () => {
    const { order } = parseWorkflowDefinition(
      definition(`  - id: c
    type: command
    agent: leo
    needs: [a, b]
    run: aziz status
  - id: b
    type: command
    agent: leo
    needs: [a]
    run: aziz status
  - id: a
    type: command
    agent: leo
    run: aziz status
`),
    );
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('refuse une dependance inconnue, en donnant son chemin exact', () => {
    expect(
      issuesOf(
        definition(`  - id: a
    type: command
    agent: leo
    needs: [fantome]
    run: aziz status
`),
      ),
    ).toContainEqual({ path: 'steps[0].needs[0]', message: 'dépendance inconnue : "fantome"' });
  });

  it("refuse une etape qui depend d'elle-meme", () => {
    expect(
      issuesOf(
        definition(`  - id: a
    type: command
    agent: leo
    needs: [a]
    run: aziz status
`),
      )[0],
    ).toEqual({
      path: 'steps[0].needs[0]',
      message: 'une étape ne peut pas dépendre d\'elle-même ("a")',
    });
  });

  it('refuse un cycle, en nommant les etapes concernees', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: command
    agent: leo
    needs: [c]
    run: aziz status
  - id: b
    type: command
    agent: leo
    needs: [a]
    run: aziz status
  - id: c
    type: command
    agent: leo
    needs: [b]
    run: aziz status
`),
    );
    expect(issues).toContainEqual({
      path: 'steps',
      message: 'cycle de dépendances entre les étapes : a, b, c',
    });
  });

  it('refuse deux etapes de meme identifiant', () => {
    expect(
      issuesOf(
        definition(`  - id: a
    type: command
    agent: leo
    run: aziz status
  - id: a
    type: command
    agent: leo
    run: aziz cost
`),
      ),
    ).toContainEqual({ path: 'steps[1].id', message: 'identifiant en double : "a"' });
  });
});

describe('references entre etapes', () => {
  it('accepte une reference a un ancetre transitif', () => {
    expect(() =>
      parseWorkflowDefinition(
        definition(`  - id: a
    type: ask
    agent: leo
    prompt: Bonjour
  - id: b
    type: command
    agent: leo
    needs: [a]
    run: aziz status
  - id: c
    type: ask
    agent: leo
    needs: [b]
    prompt: Reprends \${{ steps.a.output.texte }}
`),
      ),
    ).not.toThrow();
  });

  it('refuse une reference a une etape concurrente (non atteinte)', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: ask
    agent: leo
    prompt: Bonjour
  - id: b
    type: ask
    agent: leo
    prompt: Reprends \${{ steps.a.output.texte }}
`),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe('steps[1].prompt');
    expect(issues[0]?.message).toContain('référence à une étape non atteinte');
  });

  it('refuse une reference a une etape inexistante', () => {
    expect(
      issuesOf(
        definition(`  - id: a
    type: ask
    agent: leo
    prompt: Reprends \${{ steps.fantome.output.x }}
`),
      )[0]?.message,
    ).toContain('référence à une étape inconnue');
  });

  it('applique la meme regle a une condition "when"', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: ask
    agent: leo
    prompt: Bonjour
  - id: b
    type: ask
    agent: leo
    when: steps.a.output.items not empty
    prompt: Suite
`),
    );
    expect(issues[0]?.path).toBe('steps[1].when');
    expect(issues[0]?.message).toContain('non atteinte');
  });

  it('remonte une expression malformee avec le chemin du champ', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: ask
    agent: leo
    prompt: Bonjour \${{ steps.a.ouput.x }}
`),
    );
    expect(issues[0]?.path).toBe('steps[0].prompt');
    expect(issues[0]?.message).toContain('steps.<id>.output');
  });

  it('remonte une condition "when" malformee', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: ask
    agent: leo
    when: vars.cible ~= 'x'
    prompt: Bonjour
`),
    );
    expect(issues[0]?.path).toBe('steps[0].when');
    expect(issues[0]?.message).toContain('attendu');
  });
});

describe('garde-fous', () => {
  it('refuse une substitution dans une commande', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: ask
    agent: leo
    prompt: Bonjour
  - id: b
    type: command
    agent: leo
    needs: [a]
    run: aziz status \${{ steps.a.output.x }}
`),
    );
    expect(issues).toContainEqual({
      path: 'steps[1].run',
      message:
        'une commande ne peut pas contenir de substitution ${{ … }} : la liste blanche porte sur le texte écrit',
    });
  });

  it("exige une substitution dans le for_each d'un fan_out", () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: fan_out
    agent: leo
    for_each: une liste
    prompt: Traite \${{ item }}
`),
    );
    expect(issues[0]?.path).toBe('steps[0].for_each');
  });

  it('refuse une expression cron invalide dans le fuseau declare', () => {
    const issues = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - cron: 'tous les vendredis'
limits:
  budget_usd: 1
steps:
  - id: a
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(issues[0]?.path).toBe('triggers[0].cron');
    expect(issues[0]?.message).toContain('expression cron invalide');
  });

  it("refuse qu'un workflow s'abonne a son propre echec", () => {
    const withoutFilter = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - event: workflow.failed
limits:
  budget_usd: 1
steps:
  - id: a
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(withoutFilter[0]?.path).toBe('triggers[0]');
    expect(withoutFilter[0]?.message).toContain('lui-même');

    const selfFilter = issuesOf(
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - event: workflow.failed
    filters:
      workflow: demo
limits:
  budget_usd: 1
steps:
  - id: a
    type: command
    agent: leo
    run: aziz status
`,
    );
    expect(selfFilter).toHaveLength(1);
  });

  it("accepte un abonnement a l'echec d'un AUTRE workflow", () => {
    expect(() =>
      parseWorkflowDefinition(
        `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - event: workflow.failed
    filters:
      workflow: rapport-hebdo
limits:
  budget_usd: 1
steps:
  - id: a
    type: command
    agent: leo
    run: aziz status
`,
      ),
    ).not.toThrow();
  });

  it('liste TOUS les problemes, pas seulement le premier', () => {
    const issues = issuesOf(
      definition(`  - id: a
    type: command
    agent: leo
    needs: [fantome]
    run: aziz status
  - id: a
    type: ask
    agent: leo
    prompt: \${{ steps.autre.output.x }}
`),
    );
    expect(issues.length).toBeGreaterThanOrEqual(3);
  });
});

describe('destinataires de notification (M5)', () => {
  it("refuse un destinataire de mail issu de la sortie d'une etape", () => {
    const issues = issuesOf(
      definition(`  - id: analyse
    type: ask
    agent: leo
    prompt: A qui envoyer ?
  - id: envoi
    type: notify
    agent: leo
    needs: [analyse]
    mail:
      to: \${{ steps.analyse.output.adresse }}
      subject: Rapport
      body: Corps
`),
    );
    expect(issues.map((issue) => issue.path)).toContain('steps[1].mail.to');
  });

  it('refuse un canal Slack issu du declencheur', () => {
    const issues = issuesOf(
      definition(`  - id: envoi
    type: notify
    agent: leo
    slack:
      channel: \${{ trigger.event.channel }}
      text: Bonjour
`),
    );
    expect(issues.map((issue) => issue.path)).toContain('steps[0].slack.channel');
  });

  it("accepte un destinataire litteral ou issu de vars : c'est un operateur qui le nomme", () => {
    expect(() =>
      parseWorkflowDefinition(
        definition(`  - id: envoi
    type: notify
    agent: leo
    mail:
      to: \${{ vars.cible }}
      subject: Rapport
      body: Corps
    slack:
      channel: C0C0PBUEC56
      text: Bonjour
`),
      ),
    ).not.toThrow();
  });

  it("le CORPS, lui, peut toujours citer la sortie d'une etape", () => {
    expect(() =>
      parseWorkflowDefinition(
        definition(`  - id: analyse
    type: ask
    agent: leo
    prompt: Resume la semaine
  - id: envoi
    type: notify
    agent: leo
    needs: [analyse]
    mail:
      to: aziz@heal.dev
      subject: \${{ steps.analyse.output.titre }}
      body: \${{ steps.analyse.output.corps }}
`),
      ),
    ).not.toThrow();
  });
});

describe('avertissements', () => {
  it('signale un workflow sans aucune etape visible, sans le refuser', () => {
    const { warnings } = parseWorkflowDefinition(
      definition(`  - id: a
    type: command
    agent: leo
    run: aziz status
`),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.path).toBe('steps');
    expect(warnings[0]?.message).toContain('sans que personne ne le voie');
  });

  it("n'avertit pas des qu'une etape produit quelque chose d'observable", () => {
    const { warnings } = parseWorkflowDefinition(
      definition(`  - id: a
    type: command
    agent: leo
    run: aziz status
  - id: b
    type: notify
    agent: leo
    needs: [a]
    mail:
      to: aziz@heal.dev
      subject: Fait
      body: Fait
`),
    );
    expect(warnings).toEqual([]);
  });
});

describe('boucles workflow.failed (M6)', () => {
  /** A definition subscribing to `workflow.failed` of `target`. */
  function reacting(name: string, target: string): WorkflowDefinition {
    return parseWorkflowDefinition(
      `name: ${name}
description: Reagit a l'echec de ${target}
version: 1
timezone: Africa/Tunis
triggers:
  - event: workflow.failed
    filters:
      workflow: ${target}
limits:
  budget_usd: 1.0
vars: {}
steps:
  - id: a
    type: notify
    agent: leo
    mail:
      to: aziz@heal.dev
      subject: Echec
      body: Echec
`,
    ).definition;
  }

  it('detecte une boucle mutuelle A vers B vers A', () => {
    const a = reacting('alpha', 'beta');
    const b = reacting('beta', 'alpha');
    const cycles = workflowFailureCycles(a, [b]);
    expect(cycles).toHaveLength(1);
    expect(cycles[0]?.message).toContain('alpha');
    expect(cycles[0]?.message).toContain('beta');
  });

  it('detecte une boucle plus longue A vers B vers C vers A', () => {
    const a = reacting('alpha', 'gamma');
    const b = reacting('beta', 'alpha');
    const c = reacting('gamma', 'beta');
    expect(workflowFailureCycles(a, [b, c])).toHaveLength(1);
  });

  it('ne signale rien pour une chaine qui ne revient pas', () => {
    const a = reacting('alpha', 'beta');
    const b = parseWorkflowDefinition(
      `name: beta
description: Sans declencheur d'echec
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1.0
vars: {}
steps:
  - id: a
    type: notify
    agent: leo
    mail:
      to: aziz@heal.dev
      subject: Ok
      body: Ok
`,
    ).definition;
    expect(workflowFailureCycles(a, [b])).toEqual([]);
  });
});
