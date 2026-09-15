/**
 * Real tests for `aziz memory *` (mémoire v2 §8): a real `SqliteMemoryBackend`
 * file under a real temp `$AZIZ_HOME`, driven through the real commander
 * program. No mocks -- `resolveAzizHome` refuses to fall back to `~/.aziz`
 * under vitest, so every test sets `AZIZ_HOME` explicitly.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteMemoryBackend } from '@aziz/memory';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { buildProgram } from '../main.js';
import {
  consolidateMemory,
  exportMemory,
  forgetMemoryEntry,
  memoryDbPath,
  readMemory,
  setMemoryEntryPinned,
} from './memory.js';

const AGENT = 'leo';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-memory-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Open (creating the directory as needed) the memory `target` addresses. */
async function openMemory(target: string): Promise<SqliteMemoryBackend> {
  const path = memoryDbPath(azizHome, target);
  await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
  return new SqliteMemoryBackend(path);
}

/** Seed `target`'s memory with real notes, then close the connection. */
async function seed(target: string, rows: ReadonlyArray<[string, string, string]>): Promise<void> {
  const memory = await openMemory(target);
  try {
    for (const [scope, key, content] of rows) {
      await memory.note(scope as 'people', key, content);
    }
  } finally {
    memory.close();
  }
}

/** Run the real program with `AZIZ_HOME` set, capturing stdout. */
async function runCli(argv: string[]): Promise<string> {
  const program = buildProgram();
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg: unknown) => {
    logs.push(String(msg));
  };
  const prevHome = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await program.parseAsync(argv, { from: 'user' });
  } finally {
    console.log = originalLog;
    if (prevHome === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = prevHome;
  }
  return logs.join('\n');
}

describe('aziz memory list / search', () => {
  it("lists an agent's notes with their usage columns", async () => {
    await seed(AGENT, [
      ['people', 'ana', 'Ana prefere les revues courtes.'],
      ['lessons', 'l1', 'Toujours relire les tests.'],
    ]);

    const out = await runCli(['memory', 'list', AGENT]);
    expect(out).toContain('[people] ana');
    expect(out).toContain('rappels=0');
    expect(out).toContain('Ana prefere les revues courtes.');
  });

  it('filters by scope', async () => {
    await seed(AGENT, [
      ['people', 'ana', 'Ana prefere les revues courtes.'],
      ['lessons', 'l1', 'Toujours relire les tests.'],
    ]);

    const out = await runCli(['memory', 'list', AGENT, '--scope', 'lessons']);
    expect(out).toContain('[lessons] l1');
    expect(out).not.toContain('[people] ana');
  });

  it('searches, ranking the real match first', async () => {
    await seed(AGENT, [
      ['projects', 'p1', 'La migration kubernetes du cluster.'],
      ['projects', 'p2', 'Le budget marketing trimestriel.'],
    ]);

    const out = await runCli(['memory', 'search', AGENT, 'kubernetes']);
    expect(out).toContain('[projects] p1');
    expect(out).not.toContain('[projects] p2');
  });

  it('answers an empty list for an agent that has learned nothing', async () => {
    await mkdir(agentPaths(azizHome, AGENT).stateDir, { recursive: true });
    expect(await runCli(['memory', 'list', AGENT])).toContain('(aucune note)');
  });
});

describe('aziz memory pin / unpin / forget', () => {
  it('pins, refuses to forget while pinned, then forgets once unpinned', async () => {
    await seed(AGENT, [['lessons', 'l1', 'Une lecon a garder.']]);

    expect(await runCli(['memory', 'pin', AGENT, 'lessons', 'l1'])).toContain('epinglee');
    expect(await runCli(['memory', 'forget', AGENT, 'lessons', 'l1'])).toContain('entree epinglee');

    // Still there, and really pinned in the real file.
    const stillThere = await readMemory(azizHome, AGENT, {});
    expect(stillThere.entries[0]?.pinned).toBe(true);

    expect(await runCli(['memory', 'unpin', AGENT, 'lessons', 'l1'])).toContain('desepinglee');
    expect(await runCli(['memory', 'forget', AGENT, 'lessons', 'l1'])).toContain('oubliee');
    expect((await readMemory(azizHome, AGENT, {})).entries).toEqual([]);
  });

  it('reports an unknown key rather than pretending to have deleted one', async () => {
    await seed(AGENT, [['lessons', 'l1', 'Une lecon.']]);
    expect(
      await forgetMemoryEntry(azizHome, { agent: AGENT, scope: 'lessons', key: 'absente' }),
    ).toEqual({ ok: false, error: 'introuvable' });
  });

  it('rejects a scope that is not a memory scope', async () => {
    await seed(AGENT, [['lessons', 'l1', 'Une lecon.']]);
    expect(
      await setMemoryEntryPinned(azizHome, {
        agent: AGENT,
        scope: 'secrets',
        key: 'l1',
        pinned: true,
      }),
    ).toEqual({ ok: false, error: 'scope inconnu : secrets' });
  });
});

describe('aziz memory stats / consolidate / export', () => {
  it('reports per-scope counters', async () => {
    await seed(AGENT, [
      ['people', 'ana', 'a'],
      ['people', 'bob', 'b'],
      ['lessons', 'l1', 'c'],
    ]);
    await setMemoryEntryPinned(azizHome, {
      agent: AGENT,
      scope: 'people',
      key: 'ana',
      pinned: true,
    });

    const out = await runCli(['memory', 'stats', AGENT]);
    expect(out).toContain('people  notes=2  epinglees=1');
    expect(out).toContain('lessons  notes=1  epinglees=0');
  });

  it('consolidates duplicates and prints what it removed', async () => {
    await seed(AGENT, [
      ['lessons', 'a', 'Toujours relire les tests avant de pousser.'],
      ['lessons', 'b', 'toujours  relire LES tests, avant de pousser !!'],
    ]);

    const out = await runCli(['memory', 'consolidate', AGENT]);
    expect(out).toContain('lessons  doublons=1');
    expect((await readMemory(azizHome, AGENT, {})).entries).toHaveLength(1);
  });

  it('honours an explicit per-scope cap', async () => {
    await seed(
      AGENT,
      Array.from(
        { length: 5 },
        (_, i) => ['tasks', `t-${String(i)}`, `tache ${String(i)}`] as const,
      ),
    );
    const result = await consolidateMemory(azizHome, AGENT, 2);
    expect(result.reports?.[0]).toMatchObject({ scope: 'tasks', evicted: 3, remaining: 2 });
  });

  it('exports every note as JSON', async () => {
    await seed(AGENT, [['people', 'ana', 'Ana prefere les revues courtes.']]);
    const out = await runCli(['memory', 'export', AGENT]);
    const parsed = JSON.parse(out) as { entries: Array<{ key: string }> };
    expect(parsed.entries.map((entry) => entry.key)).toEqual(['ana']);
    expect(await exportMemory(azizHome, AGENT)).toEqual(parsed);
  });
});

describe('aziz memory team (shared database)', () => {
  it('addresses $AZIZ_HOME/memory/team.sqlite, not an agent state directory', () => {
    expect(memoryDbPath(azizHome, 'team')).toBe(join(azizHome, 'memory', 'team.sqlite'));
    expect(memoryDbPath(azizHome, AGENT)).toBe(
      join(agentPaths(azizHome, AGENT).stateDir, 'memory.sqlite'),
    );
  });

  it('lists, pins and forgets in the shared memory', async () => {
    await seed('team', [['team', 'process-revue', 'Les revues d equipe se tiennent le mardi.']]);

    expect(await runCli(['memory', 'list', 'team'])).toContain('[team] process-revue');
    expect(await runCli(['memory', 'pin', 'team', 'team', 'process-revue'])).toContain('epinglee');
    expect(await runCli(['memory', 'forget', 'team', 'team', 'process-revue'])).toContain(
      'entree epinglee',
    );
  });

  it('a scope: team read is routed to the shared database whatever the agent', async () => {
    await seed('team', [['team', 'process-revue', 'Les revues d equipe se tiennent le mardi.']]);
    await seed(AGENT, [['people', 'ana', 'Ana prefere les revues courtes.']]);

    const teamOnly = await readMemory(azizHome, AGENT, { scope: 'team' });
    expect(teamOnly.entries.map((entry) => entry.key)).toEqual(['process-revue']);
  });
});
