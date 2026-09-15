/**
 * {@link buildTeamBrief} tests (docs/plans/agents-behavior.md, volet 2 point
 * 2). Real tests only: a real SQLite `Company` in a temp dir and a real
 * {@link FileEventJournal} (real HMAC), same style as `company.test.ts`. No
 * mocks anywhere.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company, type Actor } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildTeamBrief } from './team-brief.js';

const HUMAN: Actor = { name: 'boss', kind: 'human' };

let dir: string;
let journal: FileEventJournal;
let company: Company;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-team-brief-'));
  journal = FileEventJournal.create({
    filePath: join(dir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  company = new Company({ dbPath: join(dir, 'company.sqlite'), journal });
});

afterEach(async () => {
  company.close();
  await rm(dir, { recursive: true, force: true });
});

describe('buildTeamBrief', () => {
  it('is empty for a company with nothing active, in progress, or notable', async () => {
    expect(await buildTeamBrief(company, 'leo', [])).toBe('');
  });

  it('lists active goals with their why, in_progress/review tasks of the agent AND its peers, and skips other statuses', async () => {
    const goal = await company.createGoal(HUMAN, { title: 'Ship v2', why: 'La v1 ne scale pas' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'Backend' });

    const mine = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'Migrer la DB',
      assignee: 'leo',
    });
    await company.updateTaskStatus(HUMAN, mine.id, 'ready');
    await company.updateTaskStatus(HUMAN, mine.id, 'in_progress');

    const peerTask = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'Revoir la PR',
      assignee: 'mia',
    });
    await company.updateTaskStatus(HUMAN, peerTask.id, 'ready');
    await company.updateTaskStatus(HUMAN, peerTask.id, 'in_progress');
    await company.updateTaskStatus(HUMAN, peerTask.id, 'review');

    // A stranger's task (not the agent, not a declared peer) must not appear.
    const strangerTask = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'Autre chose',
      assignee: 'quelqu-un-d-autre',
    });
    await company.updateTaskStatus(HUMAN, strangerTask.id, 'ready');
    await company.updateTaskStatus(HUMAN, strangerTask.id, 'in_progress');

    // A backlog task must not appear either — only in_progress/review count.
    await company.createTask(HUMAN, { projectId: project.id, title: 'Plus tard', assignee: 'leo' });

    const brief = await buildTeamBrief(company, 'leo', ['mia']);
    expect(brief).toContain('Ship v2');
    expect(brief).toContain('La v1 ne scale pas');
    expect(brief).toContain('Migrer la DB');
    expect(brief).toContain('Revoir la PR');
    expect(brief).not.toContain('Autre chose');
    expect(brief).not.toContain('Plus tard');
  });

  it('excludes a colleague not declared as a peer', async () => {
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    const task = await company.createTask(HUMAN, {
      projectId: project.id,
      title: 'Not my business',
      assignee: 'mia',
    });
    await company.updateTaskStatus(HUMAN, task.id, 'ready');
    await company.updateTaskStatus(HUMAN, task.id, 'in_progress');

    // 'mia' is NOT in the peers list this time.
    const brief = await buildTeamBrief(company, 'leo', []);
    expect(brief).not.toContain('Not my business');
  });

  it('summarizes the last 3 company.* events, most recent first, when a journal is given', async () => {
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    const project = await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    for (let i = 0; i < 5; i += 1) {
      await company.createTask(HUMAN, { projectId: project.id, title: `T${i}`, assignee: 'leo' });
    }

    const brief = await buildTeamBrief(company, 'leo', [], journal);
    expect(brief).toContain('Derniers evenements notables');
    const eventLines = brief.split('\n').filter((line) => line.startsWith('- company.'));
    expect(eventLines).toHaveLength(3);
    // Most recent first: the last task created (T4) is the last event too.
    expect(eventLines[0]).toContain('company.task.created');
  });

  it('omits the events section entirely without a journal', async () => {
    const goal = await company.createGoal(HUMAN, { title: 'G', why: 'W' });
    await company.createProject(HUMAN, { goalId: goal.id, title: 'P' });
    const brief = await buildTeamBrief(company, 'leo', []);
    expect(brief).not.toContain('Derniers evenements');
  });

  it('bounds the digest to the requested token budget (~length/4)', async () => {
    for (let i = 0; i < 50; i += 1) {
      await company.createGoal(HUMAN, {
        title: `Goal number ${i}`,
        why: `Ceci est une raison assez longue pour le goal numero ${i}, repetee pour peser sur le budget de tokens`,
      });
    }
    const brief = await buildTeamBrief(company, 'leo', [], undefined, 100);
    expect(Math.floor(brief.length / 4)).toBeLessThanOrEqual(100);
  });
});
