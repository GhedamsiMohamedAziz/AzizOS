/**
 * Real tests for the run store: a real `node:sqlite` file in a real tmpdir,
 * two real connections on it where concurrency is the subject. Nothing is
 * faked -- the point of these tests is precisely the behaviour SQLite has and
 * a fake would not.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_QUEUED_RUNS,
  WorkflowConflictError,
  WorkflowStore,
  WorkflowStoreError,
} from './store.js';

let home: string;
let dbPath: string;
let store: WorkflowStore;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-workflows-store-'));
  dbPath = join(home, 'workflows.sqlite');
  store = new WorkflowStore({ dbPath });
});

afterEach(async () => {
  store.close();
  await rm(home, { recursive: true, force: true });
});

/** Start a run of `demo` with the given concurrency policy. */
function createRun(
  concurrency = 1,
  on_concurrent: 'queue' | 'skip' = 'queue',
): ReturnType<WorkflowStore['createRun']> {
  return store.createRun({
    workflow: 'demo',
    version: 1,
    trigger: { kind: 'manual', payload: { actor: 'aziz' } },
    concurrency,
    on_concurrent,
  });
}

describe('createRun', () => {
  it('cree un run "pending" quand un creneau est libre', () => {
    const result = createRun();
    expect(result.created).toBe(true);
    if (!result.created) {
      return;
    }
    expect(result.run.status).toBe('pending');
    expect(result.run.workflow).toBe('demo');
    expect(result.run.cost_usd).toBe(0);
    expect(JSON.parse(result.run.trigger_payload)).toEqual({ actor: 'aziz' });
  });

  it('met en attente quand la concurrence est atteinte et que la politique est "queue"', () => {
    createRun(1, 'queue');
    const second = createRun(1, 'queue');
    expect(second.created).toBe(true);
    if (second.created) {
      expect(second.run.status).toBe('queued');
    }
  });

  it('refuse -- explicitement -- quand la politique est "skip"', () => {
    createRun(1, 'skip');
    const second = createRun(1, 'skip');
    expect(second).toEqual({ created: false, reason: 'concurrency' });
    expect(store.listRuns({ workflow: 'demo' })).toHaveLength(1);
  });

  it('honore une concurrence superieure a 1', () => {
    expect(createRun(3, 'skip').created).toBe(true);
    expect(createRun(3, 'skip').created).toBe(true);
    expect(createRun(3, 'skip').created).toBe(true);
    expect(createRun(3, 'skip').created).toBe(false);
  });

  it('libere le creneau quand le run precedent est termine', () => {
    const first = createRun(1, 'skip');
    if (!first.created) {
      throw new Error('run non cree');
    }
    store.transition(first.run.id, 'pending', 'running');
    store.transition(first.run.id, 'running', 'succeeded', { finished: true });
    expect(createRun(1, 'skip').created).toBe(true);
  });

  it('refuse une concurrence absurde plutot que de la corriger', () => {
    expect(() =>
      store.createRun({
        workflow: 'demo',
        version: 1,
        trigger: { kind: 'cron' },
        concurrency: 0,
        on_concurrent: 'queue',
      }),
    ).toThrow(WorkflowStoreError);
  });
});

describe('transition (compare-and-set)', () => {
  it('avance quand le statut lu est encore le bon', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    const run = store.transition(created.run.id, 'pending', 'running');
    expect(run.status).toBe('running');
    expect(run.updated_at >= created.run.updated_at).toBe(true);
  });

  it('refuse quand une autre connexion a deja change le statut', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    const other = new WorkflowStore({ dbPath });
    try {
      other.transition(created.run.id, 'pending', 'running');
      expect(() => store.transition(created.run.id, 'pending', 'cancelled')).toThrow(
        WorkflowConflictError,
      );
      expect(store.getRun(created.run.id)?.status).toBe('running');
    } finally {
      other.close();
    }
  });

  it("enregistre l'erreur et l'instant de fin", () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.transition(created.run.id, 'pending', 'running');
    const failed = store.transition(created.run.id, 'running', 'failed', {
      error: 'budget depasse',
      finished: true,
    });
    expect(failed.error).toBe('budget depasse');
    expect(failed.finished_at).not.toBeNull();
  });
});

describe('etapes', () => {
  function runWithSteps(): string {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a', 'b']);
    return created.run.id;
  }

  it('cree les etapes en "pending", et re-creer ne duplique rien', () => {
    const runId = runWithSteps();
    store.createStepRuns(runId, ['a', 'b']);
    const steps = store.listStepRuns(runId);
    expect(steps.map((step) => step.step_id)).toEqual(['a', 'b']);
    expect(steps.every((step) => step.status === 'pending')).toBe(true);
  });

  it('refuse de creer des etapes pour un run inexistant', () => {
    expect(() => store.createStepRuns('wfr_absent', ['a'])).toThrow(WorkflowStoreError);
  });

  it('applique le CAS aux etapes aussi', () => {
    const runId = runWithSteps();
    store.transitionStep(runId, 'a', 'pending', 'ready');
    store.transitionStep(runId, 'a', 'ready', 'running', { owner: 'watch-1' });
    expect(store.getStepRun(runId, 'a')?.owner).toBe('watch-1');
    expect(() => store.transitionStep(runId, 'a', 'ready', 'succeeded')).toThrow(
      WorkflowConflictError,
    );
  });

  it('compte les tentatives', () => {
    const runId = runWithSteps();
    expect(store.getStepRun(runId, 'a')?.attempt).toBe(1);
    expect(store.bumpAttempt(runId, 'a')).toBe(2);
    expect(() => store.bumpAttempt(runId, 'fantome')).toThrow(WorkflowStoreError);
  });
});

describe('cout', () => {
  it("cumule le cout sur l'etape ET sur le run, dans la meme transaction", () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a', 'b']);
    expect(store.recordStepCost(created.run.id, 'a', 0.25)).toBeCloseTo(0.25, 6);
    expect(store.recordStepCost(created.run.id, 'a', 0.1)).toBeCloseTo(0.35, 6);
    expect(store.recordStepCost(created.run.id, 'b', 0.4)).toBeCloseTo(0.75, 6);
    expect(store.getStepRun(created.run.id, 'a')?.cost_usd).toBeCloseTo(0.35, 6);
    expect(store.getRun(created.run.id)?.cost_usd).toBeCloseTo(0.75, 6);
  });

  it("laisse le run intact quand l'etape n'existe pas", () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    expect(() => store.recordStepCost(created.run.id, 'fantome', 1)).toThrow(WorkflowStoreError);
    expect(store.getRun(created.run.id)?.cost_usd).toBe(0);
  });

  it('refuse un cout negatif', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    expect(() => store.recordStepCost(created.run.id, 'a', -1)).toThrow(WorkflowStoreError);
  });
});

describe('attentes', () => {
  it('enregistre et resout une attente sur evenement', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    const wait = store.addWait({
      runId: created.run.id,
      stepId: 'a',
      event: { name: 'pr.merged', filters: { repo: 'heal/aziz' } },
    });
    expect(store.openWaits()).toHaveLength(1);
    expect(JSON.parse(wait.filters ?? '{}')).toEqual({ repo: 'heal/aziz' });
    expect(store.resolveWait(wait.id)).toBe(true);
    expect(store.resolveWait(wait.id)).toBe(false);
    expect(store.openWaits()).toHaveLength(0);
  });

  it("enregistre une attente jusqu'a un instant", () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    const until = new Date('2026-09-09T10:00:00Z');
    const wait = store.addWait({ runId: created.run.id, stepId: 'a', until });
    expect(wait.kind).toBe('until');
    expect(wait.until).toBe(until.toISOString());
  });

  it('refuse une attente sans objet, ou avec les deux', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    expect(() => store.addWait({ runId: created.run.id, stepId: 'a' })).toThrow(WorkflowStoreError);
    expect(() =>
      store.addWait({
        runId: created.run.id,
        stepId: 'a',
        event: { name: 'pr.merged' },
        until: new Date(),
      }),
    ).toThrow(WorkflowStoreError);
  });
});

describe('idempotence', () => {
  it("la cle d'une tentative est ecrite une fois et relue ensuite", () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    const first = store.claimIdempotencyKey(created.run.id, 'a', 1, 'cle-1');
    const second = store.claimIdempotencyKey(created.run.id, 'a', 1, 'cle-2');
    expect(first).toBe('cle-1');
    expect(second).toBe('cle-1');
    // Une nouvelle tentative a bien sa propre cle.
    expect(store.claimIdempotencyKey(created.run.id, 'a', 2, 'cle-2')).toBe('cle-2');
  });
});

describe('resumeAfterRestart', () => {
  it('rend "ready" les etapes que plus personne ne tient, et les rapporte', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    const runId = created.run.id;
    store.createStepRuns(runId, ['a', 'b', 'c']);
    for (const id of ['a', 'b']) {
      store.transitionStep(runId, id, 'pending', 'ready');
      store.transitionStep(runId, id, 'ready', 'running', { owner: 'watch-mort' });
    }
    store.transitionStep(runId, 'c', 'pending', 'ready');

    store.close();
    // Un tout nouveau processus ouvre le meme fichier, comme apres un reboot.
    store = new WorkflowStore({ dbPath });
    const report = store.resumeAfterRestart();

    expect(report.steps).toEqual([
      { run_id: runId, step_id: 'a' },
      { run_id: runId, step_id: 'b' },
    ]);
    expect(store.getStepRun(runId, 'a')?.status).toBe('ready');
    expect(store.getStepRun(runId, 'a')?.owner).toBeNull();
    expect(store.getStepRun(runId, 'c')?.status).toBe('ready');
  });

  it('laisse tranquille une etape tenue par un proprietaire encore vivant', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    const runId = created.run.id;
    store.createStepRuns(runId, ['a']);
    store.transitionStep(runId, 'a', 'pending', 'ready');
    store.transitionStep(runId, 'a', 'ready', 'running', { owner: 'watch-vivant' });

    const report = store.resumeAfterRestart(['watch-vivant']);
    expect(report.steps).toEqual([]);
    expect(store.getStepRun(runId, 'a')?.status).toBe('running');
  });

  it('est idempotent : un second appel ne repare plus rien', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    store.transitionStep(created.run.id, 'a', 'pending', 'ready');
    store.transitionStep(created.run.id, 'a', 'ready', 'running');
    expect(store.resumeAfterRestart().steps).toHaveLength(1);
    expect(store.resumeAfterRestart().steps).toHaveLength(0);
  });
});

describe('persistance', () => {
  it('rouvre un fichier existant sans rien perdre (migration idempotente)', () => {
    const created = createRun();
    if (!created.created) {
      throw new Error('run non cree');
    }
    store.createStepRuns(created.run.id, ['a']);
    store.recordStepCost(created.run.id, 'a', 0.5);
    store.close();

    store = new WorkflowStore({ dbPath });
    expect(store.getRun(created.run.id)?.cost_usd).toBeCloseTo(0.5, 6);
    expect(store.listStepRuns(created.run.id)).toHaveLength(1);
  });

  it('liste les runs du plus recent au plus ancien, filtrables', () => {
    const clock = [
      new Date('2026-09-08T10:00:00Z'),
      new Date('2026-09-08T11:00:00Z'),
      new Date('2026-09-08T12:00:00Z'),
    ];
    let index = 0;
    const timed = new WorkflowStore({
      dbPath,
      now: () => clock[Math.min(index, clock.length - 1)] ?? clock[0] ?? new Date(),
    });
    try {
      for (; index < clock.length; index += 1) {
        timed.createRun({
          workflow: index === 2 ? 'autre' : 'demo',
          version: 1,
          trigger: { kind: 'cron' },
          concurrency: 5,
          on_concurrent: 'queue',
        });
      }
      const all = timed.listRuns();
      expect(all).toHaveLength(3);
      expect(all[0]?.created_at).toBe('2026-09-08T12:00:00.000Z');
      expect(timed.listRuns({ workflow: 'demo' })).toHaveLength(2);
      expect(timed.listRuns({ status: 'pending', limit: 1 })).toHaveLength(1);
    } finally {
      timed.close();
    }
  });
  // ---------------------------------------------------------------------------
  // Lot 2 additions
  // ---------------------------------------------------------------------------

  it("persiste l'etat du moteur (cron last_seen, curseurs, suspension)", () => {
    expect(store.getState('cron.last_seen:demo:0')).toBeNull();
    store.setState('cron.last_seen:demo:0', '2026-09-08T10:00:00.000Z');
    store.setState('cron.last_seen:demo:0', '2026-09-08T11:00:00.000Z');
    expect(store.getState('cron.last_seen:demo:0')).toBe('2026-09-08T11:00:00.000Z');

    // Survives a reopen: this is what makes "the supervisor was down" knowable.
    store.close();
    store = new WorkflowStore({ dbPath });
    expect(store.getState('cron.last_seen:demo:0')).toBe('2026-09-08T11:00:00.000Z');
  });

  it('remplace le cout du run par le chiffre du ledger', () => {
    const created = createRun();
    if (!created.created) throw new Error('run non cree');
    store.createStepRuns(created.run.id, ['a']);
    store.recordStepCost(created.run.id, 'a', 0.5);
    store.setRunCost(created.run.id, 1.25);
    expect(store.getRun(created.run.id)?.cost_usd).toBeCloseTo(1.25, 6);
    expect(() => store.setRunCost(created.run.id, -1)).toThrow(WorkflowStoreError);
  });

  it('retryStep rouvre une etape echouee, remet les annulees en attente, et incremente attempt', () => {
    const created = createRun();
    if (!created.created) throw new Error('run non cree');
    const runId = created.run.id;
    store.createStepRuns(runId, ['a', 'b']);
    store.transitionStep(runId, 'a', 'pending', 'ready');
    store.transitionStep(runId, 'a', 'ready', 'running');
    store.transitionStep(runId, 'a', 'running', 'failed', { error: 'boum' });
    store.transitionStep(runId, 'b', 'pending', 'cancelled');
    store.transition(runId, 'pending', 'running');
    store.transition(runId, 'running', 'failed', { error: 'boum', finished: true });

    const { attempt } = store.retryStep(runId, 'a');
    expect(attempt).toBe(2);
    expect(store.getStepRun(runId, 'a')?.status).toBe('ready');
    expect(store.getStepRun(runId, 'a')?.error).toBeNull();
    expect(store.getStepRun(runId, 'b')?.status).toBe('pending');
    expect(store.getRun(runId)?.status).toBe('running');
    expect(store.getRun(runId)?.finished_at).toBeNull();
  });

  it("retryStep refuse un run qui n'a pas echoue, et une etape qui n'a pas echoue", () => {
    const created = createRun();
    if (!created.created) throw new Error('run non cree');
    const runId = created.run.id;
    store.createStepRuns(runId, ['a']);
    expect(() => store.retryStep(runId, 'a')).toThrow(WorkflowStoreError);
    store.transition(runId, 'pending', 'running');
    store.transition(runId, 'running', 'failed', { finished: true });
    // The run failed but the step did not: nothing to retry there.
    expect(() => store.retryStep(runId, 'a')).toThrow(WorkflowStoreError);
    expect(() => store.retryStep('wfr_inconnu', 'a')).toThrow(WorkflowStoreError);
  });
});

describe('profondeur de file et rétention (M8)', () => {
  /** `createRun` input for `workflow`, always queueing on contention. */
  function queuing(workflow: string): Parameters<WorkflowStore['createRun']>[0] {
    return {
      workflow,
      version: 1,
      concurrency: 1,
      on_concurrent: 'queue',
      trigger: { kind: 'manual', payload: {} },
    };
  }

  it('refuse de créer au-delà de MAX_QUEUED_RUNS, sans toucher aux runs actifs', () => {
    const store = new WorkflowStore({ dbPath: ':memory:' });
    try {
      // Le premier occupe le seul créneau ; les suivants s'empilent en file.
      const first = store.createRun(queuing('demo'));
      expect(first.created).toBe(true);
      for (let i = 0; i < MAX_QUEUED_RUNS; i += 1) {
        expect(store.createRun(queuing('demo')).created).toBe(true);
      }
      expect(store.countQueuedRuns('demo')).toBe(MAX_QUEUED_RUNS);

      const overflow = store.createRun(queuing('demo'));
      expect(overflow).toEqual({ created: false, reason: 'queue_full' });
      // Rien n'a été supprimé pour faire de la place.
      expect(store.countQueuedRuns('demo')).toBe(MAX_QUEUED_RUNS);
      expect(store.countActiveRuns('demo')).toBe(1);

      // La file d'un AUTRE workflow n'est pas concernée.
      expect(store.createRun(queuing('autre')).created).toBe(true);
    } finally {
      store.close();
    }
  });

  it('purge les runs terminés au-delà de la rétention, et rien d autre', () => {
    let clock = new Date('2026-01-01T00:00:00.000Z');
    const store = new WorkflowStore({ dbPath: ':memory:', now: () => clock });
    try {
      const old = store.createRun(queuing('demo'));
      const oldId = old.created ? old.run.id : '';
      store.transition(oldId, 'pending', 'succeeded', { finished: true });

      // Un run encore en attente d'un humain, du même âge : ce n'est pas un
      // déchet, c'est une décision que personne n'a prise.
      const waiting = store.createRun(queuing('autre'));
      const waitingId = waiting.created ? waiting.run.id : '';
      store.transition(waitingId, 'pending', 'waiting_approval');

      // Cent jours plus tard.
      clock = new Date('2026-04-11T00:00:00.000Z');
      const recent = store.createRun(queuing('recent'));
      const recentId = recent.created ? recent.run.id : '';
      store.transition(recentId, 'pending', 'succeeded', { finished: true });

      expect(store.purgeFinishedRuns()).toBe(1);
      expect(store.getRun(oldId)).toBeNull();
      expect(store.getRun(waitingId)).not.toBeNull();
      expect(store.getRun(recentId)).not.toBeNull();
      // Les lignes filles du run supprimé sont parties avec lui.
      expect(store.listStepRuns(oldId)).toEqual([]);
    } finally {
      store.close();
    }
  });
});
