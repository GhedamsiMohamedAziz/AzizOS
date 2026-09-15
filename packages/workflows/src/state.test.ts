/**
 * Real tests for the two state machines. The interesting half is exhaustive:
 * every pair (from, to) that the tables do NOT allow must throw -- a state
 * machine whose forbidden transitions are only tested on three examples is a
 * state machine with an untested hole.
 */

import { describe, expect, it } from 'vitest';

import {
  advance,
  assertRunTransition,
  assertStepTransition,
  canTransitionRun,
  canTransitionStep,
  initialSnapshot,
  TERMINAL_RUN_STATUSES,
  WorkflowStateError,
  type RunStatus,
  type StepRunStatus,
} from './state.js';

const RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'pending',
  'running',
  'waiting_approval',
  'waiting_event',
  'waiting_agent',
  'suspended',
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
];

const STEP_STATUSES: readonly StepRunStatus[] = [
  'pending',
  'ready',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'skipped',
  'cancelled',
];

describe('transitions de run', () => {
  it('autorise le chemin nominal', () => {
    expect(() => assertRunTransition('pending', 'running')).not.toThrow();
    expect(() => assertRunTransition('running', 'waiting_approval')).not.toThrow();
    expect(() => assertRunTransition('waiting_approval', 'running')).not.toThrow();
    expect(() => assertRunTransition('running', 'succeeded')).not.toThrow();
  });

  it('leve sur CHAQUE transition interdite', () => {
    let refused = 0;
    for (const from of RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        if (canTransitionRun(from, to)) {
          continue;
        }
        refused += 1;
        expect(() => assertRunTransition(from, to)).toThrow(WorkflowStateError);
      }
    }
    expect(refused).toBeGreaterThan(0);
  });

  it('les etats terminaux ne menent nulle part, blocage budgetaire compris', () => {
    for (const from of TERMINAL_RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        expect(canTransitionRun(from, to)).toBe(false);
      }
    }
  });

  it('un run en attente peut etre bloque par le budget', () => {
    expect(canTransitionRun('waiting_agent', 'blocked')).toBe(true);
  });
});

describe("transitions d'etape", () => {
  it('autorise le chemin nominal et la reprise apres attente', () => {
    expect(() => assertStepTransition('pending', 'ready')).not.toThrow();
    expect(() => assertStepTransition('ready', 'running')).not.toThrow();
    expect(() => assertStepTransition('running', 'waiting')).not.toThrow();
    expect(() => assertStepTransition('waiting', 'ready')).not.toThrow();
    expect(() => assertStepTransition('running', 'succeeded')).not.toThrow();
  });

  it('leve sur CHAQUE transition interdite', () => {
    let refused = 0;
    for (const from of STEP_STATUSES) {
      for (const to of STEP_STATUSES) {
        if (canTransitionStep(from, to)) {
          continue;
        }
        refused += 1;
        expect(() => assertStepTransition(from, to)).toThrow(WorkflowStateError);
      }
    }
    expect(refused).toBeGreaterThan(0);
  });

  it('une etape ne peut pas sauter de pending a running', () => {
    expect(() => assertStepTransition('pending', 'running')).toThrow(
      /transition interdite pour étape : "pending" -> "running"/,
    );
  });
});

describe('advance', () => {
  const steps = [
    { id: 'a', needs: [], on_failure: 'fail' as const },
    { id: 'b', needs: ['a'], on_failure: 'fail' as const },
    { id: 'c', needs: ['a'], on_failure: 'continue' as const },
    { id: 'd', needs: ['b', 'c'], on_failure: 'fail' as const },
  ];

  it('demarre par les etapes sans dependance', () => {
    const outcome = advance(initialSnapshot(steps), { kind: 'start' });
    expect(outcome.ready).toEqual(['a']);
    expect(outcome.run.status).toBe('running');
  });

  /** Claim then finish a step, the way the engine really does it. */
  const finish = (
    snapshot: ReturnType<typeof initialSnapshot>,
    step: string,
    status: 'succeeded' | 'failed',
  ): ReturnType<typeof advance> =>
    advance(advance(snapshot, { kind: 'step_started', step }).run, {
      kind: 'step_finished',
      step,
      status,
    });

  it('ouvre les dependants quand une etape reussit', () => {
    const started = advance(initialSnapshot(steps), { kind: 'start' }).run;
    const outcome = finish(started, 'a', 'succeeded');
    expect([...outcome.ready].sort()).toEqual(['b', 'c']);
    expect(outcome.run.steps.find((step) => step.id === 'd')?.status).toBe('pending');
  });

  it('une etape sautee satisfait quand meme ses dependants', () => {
    const started = advance(initialSnapshot(steps), { kind: 'start' }).run;
    const afterA = finish(started, 'a', 'succeeded').run;
    // `when` faux : l'etape passe de `ready` a `skipped` sans jamais tourner.
    const afterB = advance(afterA, { kind: 'step_finished', step: 'b', status: 'skipped' }).run;
    const outcome = finish(afterB, 'c', 'succeeded');
    expect(outcome.ready).toEqual(['d']);
  });

  it('un echec "continue" laisse passer, un echec "fail" arrete le run', () => {
    const started = advance(initialSnapshot(steps), { kind: 'start' }).run;
    const afterA = finish(started, 'a', 'succeeded').run;

    const continued = finish(afterA, 'c', 'failed');
    expect(continued.run.status).toBe('running');

    const stopped = finish(continued.run, 'b', 'failed');
    expect(stopped.run.status).toBe('failed');
    expect(stopped.ready).toEqual([]);
    expect(stopped.run.steps.find((step) => step.id === 'd')?.status).toBe('cancelled');
  });

  it('un run se termine quand toutes les etapes sont terminales', () => {
    let snapshot = advance(initialSnapshot(steps), { kind: 'start' }).run;
    for (const id of ['a', 'b', 'c', 'd']) {
      snapshot = finish(snapshot, id, 'succeeded').run;
    }
    expect(snapshot.status).toBe('succeeded');
  });

  it('refuse un evenement sur une etape inconnue ou deja terminale', () => {
    const started = advance(initialSnapshot(steps), { kind: 'start' }).run;
    expect(() => advance(started, { kind: 'step_started', step: 'fantome' })).toThrow(
      WorkflowStateError,
    );
    const done = finish(started, 'a', 'succeeded').run;
    expect(() => advance(done, { kind: 'step_started', step: 'a' })).toThrow(WorkflowStateError);
  });

  it("refuse de terminer une etape que personne n'a reclamee", () => {
    const started = advance(initialSnapshot(steps), { kind: 'start' }).run;
    expect(() =>
      advance(started, { kind: 'step_finished', step: 'a', status: 'succeeded' }),
    ).toThrow(/"ready" -> "succeeded"/);
  });

  it('refuse tout evenement sur un run termine', () => {
    const finished = { status: 'succeeded' as const, steps: [] };
    expect(() => advance(finished, { kind: 'start' })).toThrow(WorkflowStateError);
  });
});
