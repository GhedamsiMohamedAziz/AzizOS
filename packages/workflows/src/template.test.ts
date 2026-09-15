/**
 * Real tests for `${{ … }}` and `when`.
 *
 * Half of this file is adversarial: the whole security argument of the
 * feature is "a definition cannot execute anything", and the way that claim
 * dies is a path grammar that quietly resolves `constructor` or `__proto__`.
 */

import { describe, expect, it } from 'vitest';

import {
  evaluateWhen,
  parseWhen,
  render,
  resolveList,
  TemplateError,
  WhenSyntaxError,
  type TemplateContext,
} from './template.js';

const context: TemplateContext = {
  vars: { cible: 'aziz@heal.dev', ton: 'bref' },
  trigger: { event: { number: 42, repo: 'heal/aziz', labels: ['bug', 'urgent'] } },
  steps: {
    cout: { output: { total_usd: 12.5, verified: true } },
    liste: { output: { items: ['un', 'deux'], vide: [] } },
    objet: { output: { bloc: { a: 1 } } },
  },
  item: 'PR #7',
};

describe('render', () => {
  it('substitue chaque racine de la grammaire', () => {
    expect(render('a ${{ vars.cible }}', context)).toBe('a aziz@heal.dev');
    expect(render('#${{ trigger.event.number }}', context)).toBe('#42');
    expect(render('${{ steps.cout.output.total_usd }} $', context)).toBe('12.5 $');
    expect(render('sur ${{ item }}', context)).toBe('sur PR #7');
  });

  it('rend deux substitutions sur une meme ligne', () => {
    expect(render('${{ vars.ton }}/${{ vars.cible }}', context)).toBe('bref/aziz@heal.dev');
  });

  it('rend un booleen et un nombre comme du texte', () => {
    expect(render('${{ steps.cout.output.verified }}', context)).toBe('true');
  });

  it('indexe une liste par son rang', () => {
    expect(render('${{ trigger.event.labels.0 }}', context)).toBe('bug');
  });

  it('leve une erreur -- pas une chaine vide -- sur une valeur absente', () => {
    expect(() => render('${{ steps.cout.output.absent }}', context)).toThrow(TemplateError);
    expect(() => render('${{ steps.cout.output.absent }}', context)).toThrow(/valeur absente/);
  });

  it("leve une erreur sur une etape qui n'a rien produit", () => {
    expect(() => render('${{ steps.jamais.output.x }}', context)).toThrow(/valeur absente/);
  });

  it("default('…') est le seul moyen d'accepter le vide", () => {
    expect(render("${{ steps.cout.output.absent | default('n/a') }}", context)).toBe('n/a');
    expect(render('${{ steps.cout.output.absent | default("") }}', context)).toBe('');
    // Une valeur presente n'est jamais remplacee par le defaut.
    expect(render("${{ vars.ton | default('autre') }}", context)).toBe('bref');
  });

  it("default('…') tolere une barre verticale dans son texte", () => {
    expect(render("${{ vars.absent | default('a|b') }}", context)).toBe('a|b');
  });

  it('refuse une valeur non textuelle sans "| json" ni "| lines"', () => {
    expect(() => render('${{ steps.objet.output.bloc }}', context)).toThrow(/non textuelle/);
    expect(render('${{ steps.objet.output.bloc | json }}', context)).toBe('{"a":1}');
    expect(render('${{ steps.liste.output.items | lines }}', context)).toBe('un\ndeux');
  });

  it('"| lines" refuse ce qui n\'est pas une liste', () => {
    expect(() => render('${{ vars.ton | lines }}', context)).toThrow(/attend une liste/);
  });

  it('"| upper" met en majuscules', () => {
    expect(render('${{ vars.ton | upper }}', context)).toBe('BREF');
  });

  it('enchaine les filtres de gauche a droite', () => {
    expect(render("${{ vars.absent | default('ok') | upper }}", context)).toBe('OK');
  });

  it('refuse un filtre inconnu', () => {
    expect(() => render('${{ vars.ton | shell }}', context)).toThrow(/filtre inconnu/);
  });
});

describe('render : injections', () => {
  it('refuse les segments qui menent au prototype', () => {
    for (const expression of [
      '${{ constructor }}',
      '${{ vars.__proto__ }}',
      '${{ steps.cout.output.constructor }}',
      '${{ steps.cout.output.__proto__.polluted }}',
      '${{ item.prototype }}',
      '${{ vars.constructor.constructor }}',
    ]) {
      expect(() => render(expression, context)).toThrow(TemplateError);
    }
  });

  it("ne pollue rien : un objet ordinaire n'a pas gagne de propriete", () => {
    expect(() =>
      render('${{ steps.cout.output.__proto__ }}', {
        ...context,
        steps: { cout: { output: JSON.parse('{"__proto__": {"pwned": true}}') as unknown } },
      }),
    ).toThrow(TemplateError);
    expect(({} as Record<string, unknown>)['pwned']).toBeUndefined();
  });

  it('refuse une racine inconnue', () => {
    expect(() => render('${{ process.env.HOME }}', context)).toThrow(/racine inconnue/);
    expect(() => render('${{ globalThis }}', context)).toThrow(/racine inconnue/);
  });

  it('refuse une traversee de chemin ou un segment malforme', () => {
    expect(() => render('${{ vars../secrets }}', context)).toThrow(TemplateError);
    expect(() => render('${{ steps.a/b.output.x }}', context)).toThrow(TemplateError);
    expect(() => render('${{ vars.a b }}', context)).toThrow(TemplateError);
  });

  it("n'evalue rien : une expression n'est pas du code", () => {
    expect(() => render('${{ 1 + 1 }}', context)).toThrow(TemplateError);
    expect(() => render("${{ require('fs') }}", context)).toThrow(TemplateError);
  });

  it('exige un chemin complet pour chaque racine', () => {
    expect(() => render('${{ vars }}', context)).toThrow(/vars.<clé>/);
    expect(() => render('${{ trigger.payload.x }}', context)).toThrow(/trigger.event/);
    expect(() => render('${{ steps.cout.result.x }}', context)).toThrow(/steps.<id>.output/);
  });

  it('refuse une expression vide ou un guillemet non ferme', () => {
    expect(() => render('${{ }}', context)).toThrow(/expression vide/);
    expect(() => render("${{ vars.a | default('x }}", context)).toThrow(TemplateError);
  });

  it('laisse intact un texte sans substitution', () => {
    expect(render('rien a faire ici', context)).toBe('rien a faire ici');
  });
});

describe('when', () => {
  const evaluate = (source: string): boolean => evaluateWhen(parseWhen(source), context);

  it('compare avec == et !=', () => {
    expect(evaluate("vars.ton == 'bref'")).toBe(true);
    expect(evaluate("vars.ton != 'bref'")).toBe(false);
    expect(evaluate("trigger.event.number == '42'")).toBe(true);
  });

  it('accepte un operande enveloppe dans ${{ }}', () => {
    expect(evaluate("${{ vars.ton }} == 'bref'")).toBe(true);
  });

  it('compare deux chemins entre eux', () => {
    expect(evaluate('vars.ton == vars.ton')).toBe(true);
  });

  it('"contains" marche sur un texte et sur une liste', () => {
    expect(evaluate("trigger.event.repo contains 'aziz'")).toBe(true);
    expect(evaluate("trigger.event.labels contains 'urgent'")).toBe(true);
    expect(evaluate("trigger.event.labels contains 'calme'")).toBe(false);
  });

  it('"empty" et "not empty" couvrent absence, vide et liste vide', () => {
    expect(evaluate('steps.liste.output.vide empty')).toBe(true);
    expect(evaluate('steps.liste.output.items not empty')).toBe(true);
    expect(evaluate('steps.cout.output.absent empty')).toBe(true);
    expect(evaluate('steps.jamais.output.x empty')).toBe(true);
  });

  it('une valeur absente vaut la chaine vide dans une comparaison', () => {
    expect(evaluate("steps.cout.output.absent == ''")).toBe(true);
  });

  it('refuse une condition hors grammaire', () => {
    for (const source of ["vars.ton ~= 'x'", 'vars.ton && true', "process.exit(1) == '0'", '']) {
      expect(() => parseWhen(source)).toThrow(WhenSyntaxError);
    }
  });

  it('refuse un chemin interdit dans une condition', () => {
    expect(() => parseWhen("vars.__proto__ == 'x'")).toThrow(WhenSyntaxError);
  });
});

describe('resolveList (for_each, lot 3)', () => {
  const context = {
    vars: { depot: 'heal/aziz' },
    trigger: {},
    steps: { liste: { output: { items: ['a', 'b'], titre: 'x' } } },
  };

  it('rend la liste elle-meme, pas son rendu textuel', () => {
    expect(resolveList('${{ steps.liste.output.items }}', context)).toEqual(['a', 'b']);
    expect(resolveList('  ${{ steps.liste.output.items }}  ', context)).toEqual(['a', 'b']);
  });

  it('refuse tout ce qui n’est pas exactement une expression designant une liste', () => {
    expect(() => resolveList('PR : ${{ steps.liste.output.items }}', context)).toThrow(
      TemplateError,
    );
    expect(() => resolveList('${{ steps.liste.output.items }}${{ vars.depot }}', context)).toThrow(
      TemplateError,
    );
    expect(() => resolveList('${{ steps.liste.output.items | json }}', context)).toThrow(
      TemplateError,
    );
    expect(() => resolveList('${{ steps.liste.output.titre }}', context)).toThrow(TemplateError);
    expect(() => resolveList('${{ steps.liste.output.absent }}', context)).toThrow(TemplateError);
  });
});
