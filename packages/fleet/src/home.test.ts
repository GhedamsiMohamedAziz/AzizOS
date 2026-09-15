import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InvalidAgentNameError } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  agentPaths,
  ensureAgentLayout,
  ensureAzizHome,
  readGlobalConfig,
  resolveAzizHome,
  writeGlobalConfig,
} from './home.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-fleet-home-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('resolveAzizHome', () => {
  it('takes AZIZ_HOME from the environment it is given, canonicalised', () => {
    expect(resolveAzizHome({ AZIZ_HOME: ` ${dir} ` })).toBe(resolveAzizHome({ AZIZ_HOME: dir }));
  });

  it('refuses to fall back on ~/.aziz under vitest (incident 2026-09-07)', () => {
    expect(() => resolveAzizHome({ VITEST: '1' })).toThrow(/AZIZ_HOME non defini sous vitest/);
  });
});

describe('agentPaths', () => {
  it('roots every path under agents/<name> and validates the name', () => {
    const paths = agentPaths(dir, 'leo');
    expect(paths.root).toBe(join(dir, 'agents', 'leo'));
    expect(paths.journal).toBe(join(paths.stateDir, 'audit.ndjson'));
    expect(paths.operatorToken).toBe(join(paths.stateDir, 'operator.token'));
    expect(() => agentPaths(dir, '../x')).toThrow(InvalidAgentNameError);
  });
});

describe('layout and config.json', () => {
  it('creates the home, agents/ and an agent layout in 0700, and round-trips config.json at 0600', async () => {
    await ensureAzizHome(dir);
    const paths = await ensureAgentLayout(dir, 'leo');
    for (const p of [dir, join(dir, 'agents'), paths.root, paths.identityDir, paths.stateDir]) {
      expect((await stat(p)).mode & 0o777).toBe(0o700);
    }
    expect(await readGlobalConfig(dir)).toBeNull();
    await writeGlobalConfig(dir, { version: 1, createdAt: '2026-09-14T00:00:00.000Z' });
    expect((await stat(join(dir, 'config.json'))).mode & 0o777).toBe(0o600);
    expect(await readGlobalConfig(dir)).toEqual({
      version: 1,
      createdAt: '2026-09-14T00:00:00.000Z',
    });
    expect(await readFile(join(dir, 'config.json'), 'utf8')).toMatch(/\n$/);
  });
});
