/**
 * Lot « Tâches ++ » on the autonomy side: a blocked task is not eligible, and
 * a LATE task wins a tie at equal priority.
 *
 * Same posture as `autonomy.test.ts` — a real {@link Company} on a real
 * `company.sqlite`, a real {@link Inbox}, a real hash-chained journal, and no
 * `claude` session anywhere (the loop never spawns one, so the whole of its
 * behaviour is observable at the inbox boundary).
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company, type Actor, type Task } from '@aziz/company';
import { FileEventJournal, parseAgentConfig, type AgentConfig } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { testAgentYaml } from '../test/fixtures.js';
import { AutonomyLoop, selectCandidate, type Candidate } from './autonomy.js';
import { Inbox } from './inbox.js';

const AGENT = 'testbot';
const HUMAN: Actor = { name: 'boss', kind: 'human' };

interface Harness {
  dir: string;
  company: Company;
  inbox: Inbox;
  journal: FileEventJournal;
  config: AgentConfig;
  projectId: string;
  now: Date;
}

let harness: Harness;

/** The clock every component in the harness shares, so "late" is decidable. */
const NOW = new Date('2026-03-15T12:00:00.000Z');

async function makeHarness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-autonomy-plus-'));
  const journal = FileEventJournal.create({
    filePath: join(dir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  const now = NOW;
  const company = new Company({ dbPath: join(dir, 'company.sqlite'), journal, now: () => now });
  const inbox = new Inbox(join(dir, 'aziz.sqlite'));
  const config = parseAgentConfig(
    testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
  );
  const goal = await company.createGoal(HUMAN, { title: 'Livrer la v2', why: 'les clients' });
  const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'Facturation' });
  return { dir, company, inbox, journal, config, projectId: project.id, now };
}

/** An assigned task, walked to `ready` so the loop can see it. */
async function readyTask(
  h: Harness,
  title: string,
  extra: { priority?: number; dueAt?: string } = {},
): Promise<Task> {
  const task = await h.company.createTask(HUMAN, {
    projectId: h.projectId,
    title,
    description: 'peu importe',
    assignee: AGENT,
    priority: extra.priority ?? 10,
    ...(extra.dueAt !== undefined ? { dueAt: extra.dueAt } : {}),
  });
  return h.company.updateTaskStatus(HUMAN, task.id, 'ready');
}

function makeLoop(h: Harness): AutonomyLoop {
  return new AutonomyLoop({
    company: h.company,
    inbox: h.inbox,
    agentName: AGENT,
    config: h.config,
    journal: h.journal,
    stateDir: h.dir,
    now: () => h.now,
  });
}

beforeEach(async () => {
  harness = await makeHarness();
});

afterEach(async () => {
  harness.inbox.close();
  harness.company.close();
  await rm(harness.dir, { recursive: true, force: true });
});

describe('selectCandidate: lateness is a tie-break BELOW priority', () => {
  const base = { source: 'company' as const, title: '', description: '', url: null };

  it('prefers the late task when the priority is equal', () => {
    const candidates: Candidate[] = [
      { ...base, id: 'a', priority: 10, taskId: 'a', overdue: false },
      { ...base, id: 'b', priority: 10, taskId: 'b', overdue: true },
    ];
    expect(selectCandidate(candidates)?.id).toBe('b');
  });

  it('never lets lateness overturn a higher priority', () => {
    const candidates: Candidate[] = [
      { ...base, id: 'a', priority: 80, taskId: 'a', overdue: false },
      { ...base, id: 'b', priority: 10, taskId: 'b', overdue: true },
    ];
    expect(selectCandidate(candidates)?.id).toBe('a');
  });
});

describe('AutonomyLoop against a real company.sqlite', () => {
  it('picks the overdue task over an equally ranked one, and says so in the journal', async () => {
    const onTime = await readyTask(harness, 'A l heure', {
      priority: 10,
      dueAt: '2026-03-30',
    });
    const late = await readyTask(harness, 'En retard', { priority: 10, dueAt: '2026-03-10' });

    const result = await makeLoop(harness).tick();
    expect(result.action).toBe('enqueued');
    expect(harness.inbox.nextQueued()?.id).toBe(`task:${late.id}:attempt:1`);
    expect(onTime.id).not.toBe(late.id);

    const enqueued = (await harness.journal.read({ type: 'autonomy.task.enqueued' })).at(-1);
    expect(enqueued?.data).toMatchObject({ candidate: late.id, overdue: true });
  });

  it('never picks up a task that is still waiting on an unfinished dependency', async () => {
    const blocker = await readyTask(harness, 'Socle', { priority: 90 });
    const blocked = await readyTask(harness, 'Dessus', { priority: 99 });
    await harness.company.blockTask(HUMAN, blocked.id, blocker.id);

    // The blocked task outranks everything, and is still not the one taken.
    const loop = makeLoop(harness);
    expect((await loop.tick()).action).toBe('enqueued');
    expect(harness.inbox.nextQueued()?.id).toBe(`task:${blocker.id}:attempt:1`);
  });

  it('becomes eligible again as soon as the last blocker is done — no state to reset', async () => {
    const blocker = await readyTask(harness, 'Socle', { priority: 10 });
    const blocked = await readyTask(harness, 'Dessus', { priority: 99 });
    await harness.company.blockTask(HUMAN, blocked.id, blocker.id);

    for (const status of ['in_progress', 'review', 'done'] as const) {
      await harness.company.updateTaskStatus(HUMAN, blocker.id, status);
    }

    const result = await makeLoop(harness).tick();
    expect(result.action).toBe('enqueued');
    expect(harness.inbox.nextQueued()?.id).toBe(`task:${blocked.id}:attempt:1`);
  });

  it('does nothing at all when every eligible task is blocked', async () => {
    const blocker = await harness.company.createTask(HUMAN, {
      projectId: harness.projectId,
      title: 'Pas encore commence',
      assignee: 'quelqu-un-dautre',
      priority: 1,
    });
    const blocked = await readyTask(harness, 'Bloquee', { priority: 50 });
    await harness.company.blockTask(HUMAN, blocked.id, blocker.id);

    const result = await makeLoop(harness).tick();
    expect(result).toEqual({ action: 'skipped', reason: 'no_candidate' });
  });
});
