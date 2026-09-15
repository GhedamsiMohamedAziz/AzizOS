import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MAX_PENDING_ASKS, PendingAskStore } from './pending-asks.js';

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'aziz-pending-asks-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe('PendingAskStore', () => {
  it('answers a question once, and only a question that was asked (threat model M4)', async () => {
    const store = new PendingAskStore(stateDir);
    expect(await store.consume('never-asked')).toBe(false);
    await store.remember('run1.step1.1');
    expect(await store.consume('run1.step1.1')).toBe(true);
    expect(await store.consume('run1.step1.1')).toBe(false);
  });

  it('survives a restart: the file is the registry', async () => {
    await new PendingAskStore(stateDir).remember('q1');
    expect(await new PendingAskStore(stateDir).consume('q1')).toBe(true);
  });

  it('re-asking the same id keeps ONE entry, newest last, and the list is capped', async () => {
    const store = new PendingAskStore(stateDir);
    for (let i = 0; i < MAX_PENDING_ASKS + 5; i += 1) {
      await store.remember(`q${String(i)}`);
    }
    await store.remember('q10');
    const ids = await store.read();
    expect(ids).toHaveLength(MAX_PENDING_ASKS);
    expect(ids[ids.length - 1]).toBe('q10');
    expect(ids.filter((id) => id === 'q10')).toHaveLength(1);
    // The five oldest were evicted; q10 was re-remembered so it survived.
    expect(ids).not.toContain('q0');
    const raw = JSON.parse(await readFile(join(stateDir, 'workflow-asks.json'), 'utf8')) as {
      ids: string[];
    };
    expect(raw.ids).toEqual(ids);
  });

  it('names the reply and approval directories under state/', () => {
    const store = new PendingAskStore(stateDir);
    expect(store.repliesDir).toBe(join(stateDir, 'workflow-replies'));
    expect(store.approvalsDir).toBe(join(stateDir, 'workflow-approvals'));
  });
});
