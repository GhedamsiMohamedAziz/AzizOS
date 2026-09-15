/**
 * The system prompt's version history, against a REAL agent created by the
 * REAL CLI: real `agent.yaml`, real `voice.md`, real files under
 * `state/persona-history/`. No mocks.
 *
 * The two behaviours worth pinning down are the ones a careless implementation
 * gets wrong: the cap must evict the OLDEST versions (never the newest, and
 * never the current state, which does not live here at all), and a restore
 * must APPEND rather than rewrite — otherwise undoing an undo is impossible.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { writeAgentConfig } from './admin-actions.js';
import {
  diffPersonaVersion,
  getPersona,
  getPersonaVersion,
  listPersonaHistory,
  PERSONA_HISTORY_CAP,
  recordPersonaVersion,
  restorePersonaVersion,
  setPersona,
  writeVoiceMd,
} from './commands/persona.js';
import { agentPaths } from './home.js';
import { buildProgram } from './main.js';

const AGENT = 'leo';

let azizHome: string;
let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await promisify(execFile)('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-persona-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Create a real agent through the real CLI. Returns false (loudly) when ssh-keygen is missing. */
async function createAgent(): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not on PATH -- cannot create a real agent');
    return false;
  }
  const previous = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await buildProgram().parseAsync(
      [
        'agent',
        'create',
        AGENT,
        '--role',
        'senior-engineer',
        '--first-name',
        'Leo',
        '--email',
        `${AGENT}@example.com`,
      ],
      { from: 'user' },
    );
  } finally {
    if (previous === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = previous;
  }
  return true;
}

/** The injected writers `setPersona`/`restorePersonaVersion` take — the real ones. */
const writers = {
  config: (agent: string, yaml: string) => writeAgentConfig(azizHome, agent, yaml),
  voice: (agent: string, voiceMd: string) => writeVoiceMd(azizHome, agent, voiceMd),
};

async function save(persona: string, voiceMd: string, note?: string): Promise<void> {
  const result = await setPersona(
    azizHome,
    AGENT,
    { persona, voiceMd, ...(note !== undefined ? { note } : {}) },
    writers.config,
    writers.voice,
  );
  expect(result.ok).toBe(true);
}

describe('persona history', () => {
  it('records a full snapshot on every save, even for a partial edit', async () => {
    if (!(await createAgent())) return;
    await save('persona A', 'voix A');
    // Only the persona changes; the version must still carry the voice, or
    // restoring it would silently blank `voice.md`.
    await setPersona(azizHome, AGENT, { persona: 'persona B' }, writers.config, writers.voice);

    const history = await listPersonaHistory(azizHome, AGENT);
    expect(history.versions).toHaveLength(2);
    const newest = await getPersonaVersion(azizHome, AGENT, history.versions[0]!.id);
    expect(newest.persona).toBe('persona B');
    expect(newest.voiceMd).toBe('voix A');
  });

  it('stores the note when one is given, and omits it otherwise', async () => {
    if (!(await createAgent())) return;
    await save('a', 'v', 'raison du changement');
    await save('b', 'v');
    const history = await listPersonaHistory(azizHome, AGENT);
    expect(history.versions[0]?.note).toBeUndefined();
    expect(history.versions[1]?.note).toBe('raison du changement');
  });

  it('caps the history and evicts the OLDEST versions', async () => {
    if (!(await createAgent())) return;
    // Written directly rather than through `setPersona`: the cap is about the
    // directory, and this keeps the test to a few dozen file writes.
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    for (let i = 0; i < PERSONA_HISTORY_CAP + 5; i += 1) {
      await recordPersonaVersion(
        azizHome,
        AGENT,
        { persona: `v${String(i)}`, voiceMd: '', actor: 'boss' },
        new Date(base + i * 1000),
      );
    }

    const history = await listPersonaHistory(azizHome, AGENT);
    expect(history.versions).toHaveLength(PERSONA_HISTORY_CAP);
    // The five oldest are gone, the newest is still there.
    expect(history.versions[0]?.personaChars).toBe('v54'.length);
    const oldestKept = await getPersonaVersion(azizHome, AGENT, history.versions.at(-1)!.id);
    expect(oldestKept.persona).toBe('v5');

    const files = await readdir(join(agentPaths(azizHome, AGENT).stateDir, 'persona-history'));
    expect(files.filter((file) => file.endsWith('.json'))).toHaveLength(PERSONA_HISTORY_CAP);
  });

  it('never evicts the CURRENT state — it does not live in the history at all', async () => {
    if (!(await createAgent())) return;
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    for (let i = 0; i < PERSONA_HISTORY_CAP + 3; i += 1) {
      await recordPersonaVersion(
        azizHome,
        AGENT,
        { persona: `v${String(i)}`, voiceMd: '', actor: 'boss' },
        new Date(base + i * 1000),
      );
    }
    await save('la persona vivante', 'la voix vivante');
    // `agent.yaml` and `voice.md` are the current state; eviction cannot touch
    // them.
    expect((await getPersona(azizHome, AGENT)).persona).toBe('la persona vivante');
  });

  it('diffs a version against the current prompt', async () => {
    if (!(await createAgent())) return;
    await save('ligne un\nligne deux', 'voix');
    await save('ligne un\nligne DEUX', 'voix');

    const history = await listPersonaHistory(azizHome, AGENT);
    const diff = await diffPersonaVersion(azizHome, AGENT, history.versions[1]!.id, undefined);
    expect(diff.to).toBe('current');
    expect(diff.persona.added).toBe(1);
    expect(diff.persona.removed).toBe(1);
    expect(diff.voice.added + diff.voice.removed).toBe(0);
  });

  it('restores by SAVING again, so the state being replaced stays restorable', async () => {
    if (!(await createAgent())) return;
    await save('original', 'voix originale');
    await save('regrettable', 'voix regrettable');
    const history = await listPersonaHistory(azizHome, AGENT);
    const originalId = history.versions[1]!.id;

    const result = await restorePersonaVersion(
      azizHome,
      AGENT,
      originalId,
      writers.config,
      writers.voice,
    );
    expect(result.ok).toBe(true);

    const current = await getPersona(azizHome, AGENT);
    expect(current.persona).toBe('original');
    expect(current.voiceMd).toBe('voix originale');

    const after = await listPersonaHistory(azizHome, AGENT);
    expect(after.versions).toHaveLength(3);
    expect(after.versions[0]?.note).toContain(originalId);
    // The regrettable version was not removed: undoing the undo is possible.
    const regrettable = await getPersonaVersion(azizHome, AGENT, after.versions[1]!.id);
    expect(regrettable.persona).toBe('regrettable');
  });

  it('refuses to restore a version that does not exist', async () => {
    if (!(await createAgent())) return;
    const result = await restorePersonaVersion(
      azizHome,
      AGENT,
      '2020-01-01T00-00-00-000Z',
      writers.config,
      writers.voice,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('introuvable');
  });

  it('refuses an id that is really a path traversal', async () => {
    if (!(await createAgent())) return;
    await expect(getPersonaVersion(azizHome, AGENT, '../../agent.yaml')).rejects.toThrow(
      /introuvable/,
    );
  });

  it('ignores files in the history directory that are not versions', async () => {
    if (!(await createAgent())) return;
    await save('a', 'v');
    const dir = join(agentPaths(azizHome, AGENT).stateDir, 'persona-history');
    await writeFile(join(dir, 'notes.txt'), 'pas une version');
    await writeFile(join(dir, 'pas-un-id.json'), '{}');

    const history = await listPersonaHistory(azizHome, AGENT);
    expect(history.versions).toHaveLength(1);
  });

  it('does not fail the SAVE when the history cannot be written', async () => {
    if (!(await createAgent())) return;
    // A FILE where the history directory belongs: recording a version becomes
    // impossible, and the operator's edit must still land.
    const dir = join(agentPaths(azizHome, AGENT).stateDir, 'persona-history');
    await writeFile(dir, 'x');

    await save('la persona compte plus que son historique', 'voix');
    expect((await getPersona(azizHome, AGENT)).persona).toBe(
      'la persona compte plus que son historique',
    );
    // And the edit really reached `agent.yaml`, not just memory.
    expect(await readFile(agentPaths(azizHome, AGENT).agentYaml, 'utf8')).toContain(
      'la persona compte plus que son historique',
    );
  });

  it('is empty, not an error, for an agent that was never edited', async () => {
    if (!(await createAgent())) return;
    expect(await listPersonaHistory(azizHome, AGENT)).toEqual({
      versions: [],
      cap: PERSONA_HISTORY_CAP,
    });
  });
});
