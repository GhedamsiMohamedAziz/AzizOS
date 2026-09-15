/**
 * Real tests for cron arithmetic, on real IANA zones and a real DST change.
 *
 * The date under test is Sunday 25 October 2026, when the European Union
 * leaves summer time: `Europe/Paris` goes from UTC+2 to UTC+1 at 03:00 local.
 * `Africa/Tunis` sits at UTC+1 all year and is the control: the same wall
 * clock expression must NOT move there, and must move in Paris. A cron
 * implementation that quietly computes in UTC passes neither.
 */

import { describe, expect, it } from 'vitest';

import { isValidCronExpression, isValidTimezone, missedRuns, nextRun } from './cron.js';

/** The wall-clock hour `instant` shows in `timezone`, as `HH:MM`. */
function localTime(instant: Date, timezone: string): string {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
}

describe('isValidTimezone', () => {
  it('accepte les fuseaux du produit et refuse le reste', () => {
    expect(isValidTimezone('Africa/Tunis')).toBe(true);
    expect(isValidTimezone('Europe/Paris')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('Mars/Olympus')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
  });
});

describe('isValidCronExpression', () => {
  it('accepte les formes utilisees par les exemples', () => {
    expect(isValidCronExpression('0 17 * * 5', 'Africa/Tunis')).toBe(true);
    expect(isValidCronExpression('0 9 * * 1-5', 'Europe/Paris')).toBe(true);
    expect(isValidCronExpression('0 9 1 * *', 'Africa/Tunis')).toBe(true);
  });

  it("refuse ce qui n'est pas une expression cron", () => {
    expect(isValidCronExpression('tous les vendredis', 'Africa/Tunis')).toBe(false);
    expect(isValidCronExpression('* * *', 'Africa/Tunis')).toBe(false);
  });
});

describe('nextRun', () => {
  it('calcule le prochain vendredi 17:00 a Tunis', () => {
    const next = nextRun('0 17 * * 5', 'Africa/Tunis', new Date('2026-09-08T10:00:00Z'));
    expect(next?.toISOString()).toBe('2026-09-11T16:00:00.000Z');
    expect(localTime(next as Date, 'Africa/Tunis')).toBe('17:00');
  });

  it('est strictement posterieur au point de depart', () => {
    const at = new Date('2026-09-11T16:00:00Z');
    expect(nextRun('0 17 * * 5', 'Africa/Tunis', at)?.toISOString()).toBe(
      '2026-09-18T16:00:00.000Z',
    );
  });
});

describe("changement d'heure (25 octobre 2026)", () => {
  it("Europe/Paris : l'instant UTC recule d'une heure, l'heure locale ne bouge pas", () => {
    const before = nextRun('0 9 * * *', 'Europe/Paris', new Date('2026-10-23T12:00:00Z'));
    const after = nextRun('0 9 * * *', 'Europe/Paris', new Date('2026-10-26T00:00:00Z'));
    expect(before?.toISOString()).toBe('2026-10-24T07:00:00.000Z');
    expect(after?.toISOString()).toBe('2026-10-26T08:00:00.000Z');
    expect(localTime(before as Date, 'Europe/Paris')).toBe('09:00');
    expect(localTime(after as Date, 'Europe/Paris')).toBe('09:00');
  });

  it("Africa/Tunis : aucun changement d'heure, donc aucun decalage", () => {
    const before = nextRun('0 9 * * *', 'Africa/Tunis', new Date('2026-10-23T12:00:00Z'));
    const after = nextRun('0 9 * * *', 'Africa/Tunis', new Date('2026-10-26T00:00:00Z'));
    expect(before?.toISOString()).toBe('2026-10-24T08:00:00.000Z');
    expect(after?.toISOString()).toBe('2026-10-26T08:00:00.000Z');
    expect(localTime(after as Date, 'Africa/Tunis')).toBe('09:00');
  });

  it('les deux fuseaux coincident avant le changement et divergent apres', () => {
    const parisBefore = nextRun('0 9 * * *', 'Europe/Paris', new Date('2026-10-23T12:00:00Z'));
    const tunisBefore = nextRun('0 9 * * *', 'Africa/Tunis', new Date('2026-10-23T12:00:00Z'));
    expect(parisBefore?.getTime()).not.toBe(tunisBefore?.getTime());

    const parisAfter = nextRun('0 9 * * *', 'Europe/Paris', new Date('2026-10-26T00:00:00Z'));
    const tunisAfter = nextRun('0 9 * * *', 'Africa/Tunis', new Date('2026-10-26T00:00:00Z'));
    expect(parisAfter?.getTime()).toBe(tunisAfter?.getTime());
  });

  it("l'heure repetee ne declenche qu'une fois : 24 passages pour une nuit de 25 heures", () => {
    const from = new Date('2026-10-25T00:00:00+02:00');
    const to = new Date('2026-10-26T00:00:00+01:00');
    // La nuit dure physiquement 25 heures a Paris...
    expect(to.getTime() - from.getTime()).toBe(25 * 3_600_000);

    const paris = missedRuns('0 * * * *', 'Europe/Paris', from, to);
    const tunis = missedRuns(
      '0 * * * *',
      'Africa/Tunis',
      new Date('2026-10-25T00:00:00+01:00'),
      to,
    );
    // ...mais un cron est une heure de PENDULE : 02:00 revient deux fois et ne
    // declenche qu'une seule fois. C'est ce qu'on veut d'un rapport quotidien :
    // une nuit = un rapport, meme celle ou l'on recule les montres.
    expect(paris).toHaveLength(24);
    expect(tunis).toHaveLength(24);
    expect(paris.filter((at) => localTime(at, 'Europe/Paris') === '02:00')).toHaveLength(1);
  });
});

describe('missedRuns', () => {
  it('rend les passages manques, du plus ancien au plus recent', () => {
    const missed = missedRuns(
      '0 17 * * 5',
      'Africa/Tunis',
      new Date('2026-09-01T00:00:00Z'),
      new Date('2026-09-20T00:00:00Z'),
    );
    expect(missed.map((at) => at.toISOString())).toEqual([
      '2026-09-04T16:00:00.000Z',
      '2026-09-11T16:00:00.000Z',
      '2026-09-18T16:00:00.000Z',
    ]);
  });

  it("rend une liste vide quand rien n'a ete manque", () => {
    expect(
      missedRuns(
        '0 17 * * 5',
        'Africa/Tunis',
        new Date('2026-09-12T00:00:00Z'),
        new Date('2026-09-13T00:00:00Z'),
      ),
    ).toEqual([]);
    expect(
      missedRuns(
        '0 17 * * 5',
        'Africa/Tunis',
        new Date('2026-09-20T00:00:00Z'),
        new Date('2026-09-19T00:00:00Z'),
      ),
    ).toEqual([]);
  });

  it('borne la liste plutot que de rendre une annee de minutes', () => {
    const missed = missedRuns(
      '* * * * *',
      'Africa/Tunis',
      new Date('2025-09-01T00:00:00Z'),
      new Date('2026-09-01T00:00:00Z'),
    );
    expect(missed).toHaveLength(1000);
  });
});
