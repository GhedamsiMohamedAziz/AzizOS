/**
 * Real tests for the definition registry: a real `$AZIZ_HOME` tmpdir, real
 * files, real renames. The three things worth proving are that an invalid
 * definition never lands on disk, that a comment written by an operator
 * survives `aziz workflow disable`, and that the history is capped.
 */

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorkflowValidationError } from './errors.js';
import {
  definitionPath,
  historyDir,
  HISTORY_CAP,
  importDefinition,
  listDefinitions,
  loadDefinition,
  saveDefinition,
  setEnabled,
  workflowsDir,
} from './registry.js';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-workflows-registry-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** A valid definition, with a comment an operator would resent losing. */
function source(name: string, options: { enabled?: boolean; version?: number } = {}): string {
  return `# Ce commentaire doit survivre a un enable/disable.
name: ${name}
description: Un workflow de demonstration
version: ${String(options.version ?? 1)}
enabled: ${String(options.enabled ?? true)} # etat courant
timezone: Africa/Tunis

triggers:
  - manual: true

limits:
  budget_usd: 1.0

steps:
  # L'etape la moins chere possible.
  - id: sonder
    type: command
    agent: leo
    run: aziz status
`;
}

describe('saveDefinition', () => {
  it('ecrit la definition sous son propre nom', async () => {
    const stored = await saveDefinition(home, source('rapport-hebdo'));
    expect(stored.path).toBe(definitionPath(home, 'rapport-hebdo'));
    expect(stored.definition.name).toBe('rapport-hebdo');
    expect(await readFile(stored.path, 'utf8')).toBe(source('rapport-hebdo'));
  });

  it("refuse une definition invalide -- et n'ecrit rien", async () => {
    await expect(saveDefinition(home, 'name: [casse\n')).rejects.toThrow(WorkflowValidationError);
    await expect(readdir(workflowsDir(home))).rejects.toThrow();
  });

  it('ne laisse aucun fichier temporaire derriere elle', async () => {
    await saveDefinition(home, source('demo'));
    await saveDefinition(home, source('demo', { version: 2 }));
    const entries = await readdir(workflowsDir(home));
    expect(entries.filter((entry) => entry.includes('.tmp-'))).toEqual([]);
  });

  it('archive la version precedente a chaque ecriture', async () => {
    await saveDefinition(home, source('demo'), new Date('2026-09-08T10:00:00Z'));
    // Rien a archiver la premiere fois : il n'y avait pas de version d'avant.
    await expect(readdir(historyDir(home, 'demo'))).rejects.toThrow();

    await saveDefinition(home, source('demo', { version: 2 }), new Date('2026-09-08T11:00:00Z'));
    const history = await readdir(historyDir(home, 'demo'));
    expect(history).toEqual(['2026-09-08T11-00-00-000Z.yaml']);
    expect(await readFile(join(historyDir(home, 'demo'), history[0] ?? ''), 'utf8')).toContain(
      'version: 1',
    );
  });

  it(`ne garde que ${String(HISTORY_CAP)} versions`, async () => {
    await saveDefinition(home, source('demo'));
    for (let index = 0; index < HISTORY_CAP + 5; index += 1) {
      await saveDefinition(
        home,
        source('demo', { version: index + 2 }),
        new Date(Date.UTC(2026, 8, 8, 10, index)),
      );
    }
    const history = (await readdir(historyDir(home, 'demo'))).sort();
    expect(history).toHaveLength(HISTORY_CAP);
    // Les plus anciennes sont parties, les plus recentes sont la.
    expect(history[0]).toBe('2026-09-08T10-05-00-000Z.yaml');
    expect(history.at(-1)).toBe('2026-09-08T10-54-00-000Z.yaml');
  });
});

describe('loadDefinition / listDefinitions', () => {
  it('relit ce qui a ete ecrit, avec son ordre topologique', async () => {
    await saveDefinition(home, source('demo'));
    const loaded = await loadDefinition(home, 'demo');
    expect(loaded.order).toEqual(['sonder']);
  });

  it('refuse un fichier dont le nom ne correspond pas a la definition', async () => {
    await saveDefinition(home, source('demo'));
    await writeFile(definitionPath(home, 'autre'), source('demo'));
    await expect(loadDefinition(home, 'autre')).rejects.toThrow(/ne correspond pas au fichier/);
    await expect(listDefinitions(home)).rejects.toThrow(WorkflowValidationError);
  });

  it('liste les definitions par ordre alphabetique', async () => {
    await saveDefinition(home, source('zebre'));
    await saveDefinition(home, source('alpha'));
    expect((await listDefinitions(home)).map((entry) => entry.definition.name)).toEqual([
      'alpha',
      'zebre',
    ]);
  });

  it("rend une liste vide quand le repertoire n'existe pas encore", async () => {
    expect(await listDefinitions(home)).toEqual([]);
  });

  it('echoue franchement sur un fichier corrompu plutot que de le cacher', async () => {
    await saveDefinition(home, source('demo'));
    await writeFile(definitionPath(home, 'demo'), 'name: demo\nversion: zero\n');
    await expect(listDefinitions(home)).rejects.toThrow(WorkflowValidationError);
  });
});

describe('setEnabled', () => {
  it('bascule enabled en preservant les commentaires et la mise en page', async () => {
    await saveDefinition(home, source('demo'));
    const disabled = await setEnabled(home, 'demo', false);
    expect(disabled.definition.enabled).toBe(false);

    const text = await readFile(disabled.path, 'utf8');
    expect(text).toContain('# Ce commentaire doit survivre a un enable/disable.');
    expect(text).toContain("# L'etape la moins chere possible.");
    expect(text).toContain('enabled: false # etat courant');
    expect(text).toContain('description: Un workflow de demonstration');
  });

  it('reactive de la meme facon', async () => {
    await saveDefinition(home, source('demo', { enabled: false }));
    const enabled = await setEnabled(home, 'demo', true);
    expect(enabled.definition.enabled).toBe(true);
    expect(await readFile(enabled.path, 'utf8')).toContain('# Ce commentaire doit survivre');
  });

  it("est un non-evenement quand l'etat est deja le bon (aucune version brulee)", async () => {
    await saveDefinition(home, source('demo'));
    await saveDefinition(home, source('demo', { version: 2 }));
    const before = await readdir(historyDir(home, 'demo'));
    await setEnabled(home, 'demo', true);
    expect(await readdir(historyDir(home, 'demo'))).toEqual(before);
  });

  it("archive l'ancienne version quand elle change vraiment", async () => {
    await saveDefinition(home, source('demo'));
    await setEnabled(home, 'demo', false, new Date('2026-09-08T12:00:00Z'));
    const history = await readdir(historyDir(home, 'demo'));
    expect(history).toEqual(['2026-09-08T12-00-00-000Z.yaml']);
    expect(await readFile(join(historyDir(home, 'demo'), history[0] ?? ''), 'utf8')).toContain(
      'enabled: true',
    );
  });
});

describe('importDefinition', () => {
  it("valide puis copie un fichier venu d'ailleurs", async () => {
    const external = join(home, 'ailleurs.yaml');
    await writeFile(external, source('demo'));
    const stored = await importDefinition(home, external);
    expect(stored.path).toBe(definitionPath(home, 'demo'));
    expect(await readFile(stored.path, 'utf8')).toBe(source('demo'));
  });

  it('refuse un fichier invalide sans rien copier', async () => {
    const external = join(home, 'casse.yaml');
    await writeFile(external, 'name: demo\n');
    await expect(importDefinition(home, external)).rejects.toThrow(WorkflowValidationError);
    await expect(readdir(workflowsDir(home))).rejects.toThrow();
  });
});
