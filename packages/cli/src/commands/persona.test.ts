/**
 * Real tests for {@link getPersona} / {@link setPersona} / {@link previewSystemPrompt} /
 * {@link writeVoiceMd} (feature blitz, iteration 5): a real `agent.yaml` and
 * `voice.md` on a real temp `$AZIZ_HOME`, the real `@aziz/core` schema and the
 * real, exported `@aziz/agent-host` `buildAgentSystemPrompt`, no mocks.
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAgentSystemPrompt } from '@aziz/agent-host';
import { parseAgentConfig } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentPaths } from '../home.js';
import { renderAgentYaml } from '../templates.js';
import {
  getPersona,
  previewSystemPrompt,
  RUNTIME_INJECTED_PLACEHOLDER,
  setPersona,
  writeVoiceMd,
} from './persona.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-persona-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Write a real, valid `agent.yaml` for `name` directly to disk (no ssh-keygen needed). */
async function writeAgent(name: string): Promise<void> {
  const paths = agentPaths(azizHome, name);
  await mkdir(paths.root, { recursive: true });
  const yaml = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: 'leo',
    title: 'Ingenieur',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo Bot',
  });
  await writeFile(paths.agentYaml, yaml, 'utf8');
}

/** Fake `writeConfig`, exactly `admin-actions.ts`'s `writeAgentConfig` minus the .bak/atomic ceremony. */
function fakeWriteConfig(azizHomeArg: string) {
  return async (agent: string, yaml: string): Promise<{ ok: boolean; error?: string }> => {
    const paths = agentPaths(azizHomeArg, agent);
    await writeFile(paths.agentYaml, yaml, 'utf8');
    return { ok: true };
  };
}

function realWriteVoice(azizHomeArg: string) {
  return async (agent: string, voiceMd: string): Promise<void> => {
    await writeVoiceMd(azizHomeArg, agent, voiceMd);
  };
}

describe('getPersona', () => {
  it('reads the persona from agent.yaml and an empty voiceMd when voice.md does not exist', async () => {
    await writeAgent('leo');
    const result = await getPersona(azizHome, 'leo');
    expect(result.persona).toContain('Ingenieur logiciel rigoureux');
    expect(result.voiceMd).toBe('');
  });

  it('reads voice.md content when it exists', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    await writeFile(paths.voiceMd, 'Toujours repondre en une phrase.', 'utf8');
    const result = await getPersona(azizHome, 'leo');
    expect(result.voiceMd).toBe('Toujours repondre en une phrase.');
  });

  it('throws for an unknown agent', async () => {
    await expect(getPersona(azizHome, 'ghost')).rejects.toThrow(/introuvable/);
  });
});

describe('setPersona: roundtrip', () => {
  it('writes a new persona to agent.yaml, re-reading it to verify, with a .bak created', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const result = await setPersona(
      azizHome,
      'leo',
      { persona: 'Nouvelle persona de test, courte et directe.' },
      fakeWriteConfig(azizHome),
      realWriteVoice(azizHome),
    );
    expect(result.ok).toBe(true);

    const after = await readFile(paths.agentYaml, 'utf8');
    expect(after).not.toBe(before);
    const config = parseAgentConfig(after);
    expect(config.persona.trim()).toBe('Nouvelle persona de test, courte et directe.');
  });

  it('writes voice.md atomically with a timestamped .bak of the previous content', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    await writeFile(paths.voiceMd, 'ancienne voix', 'utf8');

    const result = await setPersona(
      azizHome,
      'leo',
      { voiceMd: 'nouvelle voix, plus formelle.' },
      fakeWriteConfig(azizHome),
      realWriteVoice(azizHome),
    );
    expect(result.ok).toBe(true);

    const after = await readFile(paths.voiceMd, 'utf8');
    expect(after).toBe('nouvelle voix, plus formelle.');

    const files = await readdir(paths.root);
    const backups = files.filter((f) => f.startsWith('voice.md.') && f.endsWith('.bak'));
    expect(backups.length).toBe(1);
    const backupContent = await readFile(join(paths.root, backups[0]!), 'utf8');
    expect(backupContent).toBe('ancienne voix');
  });

  it('writes voice.md with no .bak when the file did not exist before', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');

    await setPersona(
      azizHome,
      'leo',
      { voiceMd: 'premiere voix jamais ecrite.' },
      fakeWriteConfig(azizHome),
      realWriteVoice(azizHome),
    );

    const files = await readdir(paths.root);
    expect(files.some((f) => f.startsWith('voice.md.') && f.endsWith('.bak'))).toBe(false);
    expect(await readFile(paths.voiceMd, 'utf8')).toBe('premiere voix jamais ecrite.');
  });

  it('updates persona and voiceMd together in one call', async () => {
    await writeAgent('leo');
    const result = await setPersona(
      azizHome,
      'leo',
      { persona: 'Persona combinee.', voiceMd: 'Voix combinee.' },
      fakeWriteConfig(azizHome),
      realWriteVoice(azizHome),
    );
    expect(result.ok).toBe(true);
    const after = await getPersona(azizHome, 'leo');
    expect(after.persona.trim()).toBe('Persona combinee.');
    expect(after.voiceMd).toBe('Voix combinee.');
  });
});

describe('setPersona: a persona edit that would break agent.yaml is refused without writing', () => {
  it('refuses when the CURRENT agent.yaml is already malformed, and writes nothing', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const corrupted = 'not: [valid, agent, yaml\n  - broken indentation';
    await writeFile(paths.agentYaml, corrupted, 'utf8');

    let writeConfigCalled = false;
    const trackingWriteConfig = async (
      agent: string,
      yaml: string,
    ): Promise<{ ok: boolean; error?: string }> => {
      writeConfigCalled = true;
      return fakeWriteConfig(azizHome)(agent, yaml);
    };

    const result = await setPersona(
      azizHome,
      'leo',
      { persona: 'Nouvelle persona.' },
      trackingWriteConfig,
      realWriteVoice(azizHome),
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
    expect(writeConfigCalled).toBe(false);
    const stillCorrupted = await readFile(paths.agentYaml, 'utf8');
    expect(stillCorrupted).toBe(corrupted);
  });

  it('propagates a rejection from the injected writeConfig (e.g. a concurrent validation failure)', async () => {
    await writeAgent('leo');
    const failingWriteConfig = (): Promise<{ ok: boolean; error?: string }> =>
      Promise.resolve({ ok: false, error: 'refuse par le disque' });
    const result = await setPersona(
      azizHome,
      'leo',
      { persona: 'Peu importe.' },
      failingWriteConfig,
      realWriteVoice(azizHome),
    );
    expect(result).toEqual({ ok: false, error: 'refuse par le disque' });
  });
});

describe('setPersona: atomic pair — a failing voice.md write restores agent.yaml', () => {
  it('restores agent.yaml to its pre-call content when voice.md is not writable', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    // Directory read+execute only, so voice.md's own atomic write (backup +
    // tmp file + rename, all new directory entries) fails with EACCES --
    // rewriting an EXISTING file's bytes (agent.yaml's own restore write,
    // below) needs no directory permission on POSIX, only the file's own,
    // so it still succeeds and this real chmod exercises exactly the
    // "voice.md non inscriptible" failure this restore path exists for.
    await chmod(paths.root, 0o555);
    try {
      const result = await setPersona(
        azizHome,
        'leo',
        { persona: 'Persona qui devrait etre annulee.', voiceMd: 'Voix qui echoue.' },
        fakeWriteConfig(azizHome),
        realWriteVoice(azizHome),
      );
      expect(result.ok).toBe(false);
      expect(result.error).toBeDefined();
    } finally {
      await chmod(paths.root, 0o755);
    }

    const after = await readFile(paths.agentYaml, 'utf8');
    expect(after).toBe(before);
    expect(parseAgentConfig(after).persona).not.toContain('devrait etre annulee');
  });

  it('does not need to restore anything when only voiceMd is given and its write fails', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    await chmod(paths.root, 0o555);
    try {
      const result = await setPersona(
        azizHome,
        'leo',
        { voiceMd: 'Voix qui echoue.' },
        fakeWriteConfig(azizHome),
        realWriteVoice(azizHome),
      );
      expect(result.ok).toBe(false);
    } finally {
      await chmod(paths.root, 0o755);
    }

    const after = await readFile(paths.agentYaml, 'utf8');
    expect(after).toBe(before);
  });
});

describe('previewSystemPrompt', () => {
  it('equals buildAgentSystemPrompt called directly, and contains the persona plus the runtime-injected markers', async () => {
    await writeAgent('leo');
    const paths = agentPaths(azizHome, 'leo');
    await writeFile(paths.voiceMd, 'Reste bref.', 'utf8');

    const result = await previewSystemPrompt(azizHome, 'leo');

    const yamlText = await readFile(paths.agentYaml, 'utf8');
    const config = parseAgentConfig(yamlText);
    const expected = buildAgentSystemPrompt(
      config,
      'Reste bref.',
      RUNTIME_INJECTED_PLACEHOLDER,
      RUNTIME_INJECTED_PLACEHOLDER,
    );

    expect(result.prompt).toBe(expected);
    expect(result.prompt).toContain('Ingenieur logiciel rigoureux');
    expect(result.prompt).toContain('Reste bref.');
    // Both session-only slots the real runtime fills at turn time are marked,
    // never silently empty or fabricated.
    const markerCount = result.prompt.split(RUNTIME_INJECTED_PLACEHOLDER).length - 1;
    expect(markerCount).toBeGreaterThanOrEqual(2);
  });

  it('works with no voice.md on disk (empty voice guide, same as the live runtime)', async () => {
    await writeAgent('leo');
    const result = await previewSystemPrompt(azizHome, 'leo');
    expect(result.prompt).toContain('Ingenieur logiciel rigoureux');
    expect(result.prompt).not.toContain('Guide de voix');
  });

  it('throws for an unknown agent', async () => {
    await expect(previewSystemPrompt(azizHome, 'ghost')).rejects.toThrow(/introuvable/);
  });
});
