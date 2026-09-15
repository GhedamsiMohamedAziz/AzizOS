/**
 * The coordinator against a REAL `memory.sqlite` and a real shared
 * `team.sqlite`; the behaviour of digest, recall and consolidation as seen
 * from a running host is covered by `runtime-memory.test.ts`, so this file
 * only pins what the coordinator adds: opening, closing, counting.
 */

import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentConfig } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { testAgentYaml } from '../../test/fixtures.js';
import { MemoryCoordinator } from './memory-coordinator.js';

const CONFIG = parseAgentConfig(
  testAgentYaml({ auto: [], ask: ['Bash(*)'], deny: [], ask_timeout: '30m', channels: [] }).replace(
    'backend: claude-mem',
    'backend: builtin-sqlite',
  ),
);

let dir: string;
const journaled: string[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-memory-coord-'));
  journaled.length = 0;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function coordinator(azizHome: string | undefined): MemoryCoordinator {
  return new MemoryCoordinator({
    config: CONFIG,
    stateDir: join(dir, 'state'),
    azizHome,
    journal: (type) => {
      journaled.push(type);
      return Promise.resolve();
    },
  });
}

describe('MemoryCoordinator', () => {
  it('opens the own memory and the team memory under $AZIZ_HOME/memory, and closes both', async () => {
    await mkdir(join(dir, 'state'), { recursive: true });
    const memory = coordinator(dir);
    await memory.open();
    expect(memory.hasOwn()).toBe(true);
    expect(memory.hasAny()).toBe(true);
    expect(memory.sources()).toHaveLength(2);
    await stat(join(dir, 'memory', 'team.sqlite'));
    memory.close();
    expect(memory.hasOwn()).toBe(false);
    expect(memory.hasAny()).toBe(false);
  });

  it('runs on its own memory only when there is no $AZIZ_HOME', async () => {
    await mkdir(join(dir, 'state'), { recursive: true });
    const memory = coordinator(undefined);
    await memory.open();
    expect(memory.sources()).toHaveLength(1);
    expect(memory.team).toBeUndefined();
    memory.close();
  });

  it('starts with an empty digest and recall, and counts notes', async () => {
    await mkdir(join(dir, 'state'), { recursive: true });
    const memory = coordinator(dir);
    await memory.open();
    await memory.refreshDigest();
    expect(memory.digestText()).toBe('');
    await memory.refreshRecall('rien a rappeler');
    expect(memory.recallText()).toBe('');
    expect(memory.noteCount()).toBe(0);
    memory.countNote();
    expect(memory.noteCount()).toBe(1);
    expect(await memory.consolidate()).toEqual([]);
    memory.close();
  });
});
