import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InvalidAgentNameError } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentRoot, listAgentNames } from './agents.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-fleet-agents-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('listAgentNames', () => {
  it('is empty when agents/ does not exist yet', async () => {
    expect(await listAgentNames(home)).toEqual([]);
  });

  it('lists valid agent directories, sorted, and ignores files and invalid names', async () => {
    await mkdir(join(home, 'agents', 'zoe'), { recursive: true });
    await mkdir(join(home, 'agents', 'leo'), { recursive: true });
    await mkdir(join(home, 'agents', 'Not-Valid'), { recursive: true });
    await mkdir(join(home, 'agents', '..hidden'), { recursive: true });
    await writeFile(join(home, 'agents', 'stray.txt'), 'x');
    expect(await listAgentNames(home)).toEqual(['leo', 'zoe']);
  });
});

describe('agentRoot', () => {
  it('joins a valid name under agents/', () => {
    expect(agentRoot(home, 'leo')).toBe(join(home, 'agents', 'leo'));
  });

  it('refuses a name that would leave agents/ (path traversal)', () => {
    expect(() => agentRoot(home, '../other')).toThrow(InvalidAgentNameError);
    expect(() => agentRoot(home, 'Leo')).toThrow(InvalidAgentNameError);
  });
});
