import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildStandup, PR_OPENED_EVENT_TYPE } from './standup.js';

let dir: string;
let filePath: string;
let hmacKey: Buffer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-standup-'));
  filePath = join(dir, 'audit.ndjson');
  hmacKey = randomBytes(32);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('buildStandup (real hash-chained journal)', () => {
  it('aggregates task status, PRs, approvals and spend into an exact summary', async () => {
    const journal = FileEventJournal.create({ filePath, hmacKey });
    const since = new Date('2026-01-01T00:00:00.000Z');

    // Before the window: must not be counted.
    await journal.append({
      ts: '2025-12-31T23:00:00.000Z',
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task-old', from: 'ready', to: 'in_progress' },
    });

    await journal.append({
      ts: '2026-01-01T09:00:00.000Z',
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task-1', from: 'ready', to: 'in_progress' },
    });
    // task-1 later finishes: only the latest status counts.
    await journal.append({
      ts: '2026-01-01T15:00:00.000Z',
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task-1', from: 'in_progress', to: 'done' },
    });
    await journal.append({
      ts: '2026-01-01T10:00:00.000Z',
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task-2', from: 'ready', to: 'in_progress' },
    });
    await journal.append({
      ts: '2026-01-01T11:00:00.000Z',
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task-3', from: 'in_progress', to: 'blocked' },
    });
    await journal.append({
      ts: '2026-01-01T12:00:00.000Z',
      agent: 'leo',
      type: PR_OPENED_EVENT_TYPE,
      data: {
        task: 'task-1',
        repo: 'aziz/playground',
        url: 'https://github.com/aziz/playground/pull/7',
      },
    });
    await journal.append({
      ts: '2026-01-01T13:00:00.000Z',
      agent: 'leo',
      type: 'approval.granted',
      data: { tool: 'Bash' },
    });
    await journal.append({
      ts: '2026-01-01T13:05:00.000Z',
      agent: 'leo',
      type: 'approval.denied',
      data: { tool: 'Bash' },
    });
    await journal.append({
      ts: '2026-01-01T14:00:00.000Z',
      agent: 'leo',
      type: 'company.spend.recorded',
      data: { agent: 'leo', usd: 1.25, task: 'task-1' },
    });
    await journal.append({
      ts: '2026-01-01T14:30:00.000Z',
      agent: 'leo',
      type: 'company.spend.recorded',
      data: { agent: 'leo', usd: 0.5, task: 'task-2' },
    });

    const summary = await buildStandup(journal, since);

    expect(summary.tasksDone).toEqual(['task-1']);
    expect(summary.tasksInProgress).toEqual(['task-2']);
    expect(summary.tasksBlocked).toEqual(['task-3']);
    expect(summary.prs).toEqual([
      { task: 'task-1', repo: 'aziz/playground', url: 'https://github.com/aziz/playground/pull/7' },
    ]);
    expect(summary.approvalsGranted).toBe(1);
    expect(summary.approvalsDenied).toBe(1);
    expect(summary.totalCostUsd).toBeCloseTo(1.75, 10);
    expect(summary.text).toContain('Tâches terminées (1) : task-1');
    expect(summary.text).toContain('Tâches en cours (1) : task-2');
    expect(summary.text).toContain('Tâches bloquées (1) : task-3');
    expect(summary.text).toContain('PR (1) : https://github.com/aziz/playground/pull/7');
    expect(summary.text).toContain('Approbations : 1 accordée(s), 1 refusée(s)');
    expect(summary.text).toContain('Coût total : 1.75 $');
  });

  it('produces an empty-but-factual summary for a window with no events', async () => {
    const journal = FileEventJournal.create({ filePath, hmacKey });
    const summary = await buildStandup(journal, new Date('2026-06-01T00:00:00.000Z'));

    expect(summary.tasksDone).toEqual([]);
    expect(summary.tasksInProgress).toEqual([]);
    expect(summary.tasksBlocked).toEqual([]);
    expect(summary.prs).toEqual([]);
    expect(summary.approvalsGranted).toBe(0);
    expect(summary.approvalsDenied).toBe(0);
    expect(summary.totalCostUsd).toBe(0);
    expect(summary.text).toContain('Tâches terminées : aucune');
    expect(summary.text).toContain('PR : aucune');
    expect(summary.text).toContain('Coût total : 0.00 $');
  });
});
