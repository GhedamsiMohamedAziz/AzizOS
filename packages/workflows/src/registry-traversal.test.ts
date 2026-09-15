/**
 * Threat model H2: `$AZIZ_HOME/workflows/<name>.yaml` was built by
 * concatenation, with `<name>` coming percent-decoded from a URL path.
 * `../agents/leo/agent` therefore read another file entirely — and the
 * dashboard route that does it is `viewer+`, the weakest role there is.
 * `agent.yaml` carries the policy, `slack.allow_users`, `mail.allow_senders`
 * and every channel id.
 *
 * The tests run against a real `$AZIZ_HOME` on disk with a real witness file
 * next door, and assert that its content never comes back.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  definitionPath,
  historyDir,
  InvalidWorkflowNameError,
  isValidWorkflowName,
  loadDefinition,
} from './registry.js';

const WITNESS = 'TEMOIN-NE-DOIT-JAMAIS-SORTIR';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-wf-traversal-'));
  await mkdir(join(home, 'workflows'), { recursive: true, mode: 0o700 });
  await mkdir(join(home, 'agents', 'leo'), { recursive: true, mode: 0o700 });
  await writeFile(join(home, 'agents', 'leo', 'agent.yaml'), `secret: ${WITNESS}\n`);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('isValidWorkflowName', () => {
  it('accepte les noms reels du depot', () => {
    for (const name of ['rapport-hebdo', 'cout-hebdo', 'backlog-lundi', 'triage-mail']) {
      expect(isValidWorkflowName(name), name).toBe(true);
    }
  });

  it('refuse tout ce qui pourrait devenir un chemin', () => {
    for (const name of [
      '../agents/leo/agent',
      '..%2Fagents%2Fleo%2Fagent',
      '../../etc/passwd',
      'a/b',
      '.',
      '..',
      '.history',
      'A-Majuscule',
      '',
      'nom avec espace',
    ]) {
      expect(isValidWorkflowName(name), name).toBe(false);
    }
  });
});

describe('definitionPath / historyDir : la traversee est refusee, pas absorbee', () => {
  it('leve sur un nom traversant plutot que de composer un chemin', () => {
    expect(() => definitionPath(home, '../agents/leo/agent')).toThrow(InvalidWorkflowNameError);
    expect(() => historyDir(home, '../agents/leo/agent')).toThrow(InvalidWorkflowNameError);
  });

  it('reste sous $AZIZ_HOME/workflows pour un nom legitime', () => {
    expect(definitionPath(home, 'rapport-hebdo')).toBe(
      join(home, 'workflows', 'rapport-hebdo.yaml'),
    );
    expect(historyDir(home, 'rapport-hebdo')).toBe(
      join(home, 'workflows', '.history', 'rapport-hebdo'),
    );
  });
});

describe('loadDefinition', () => {
  it("ne lit jamais l'agent.yaml d'un agent, et ne renvoie pas son contenu", async () => {
    await expect(loadDefinition(home, '../agents/leo/agent')).rejects.toThrow(
      InvalidWorkflowNameError,
    );
    let seen = '';
    try {
      await loadDefinition(home, '../agents/leo/agent');
    } catch (error) {
      seen = error instanceof Error ? error.message : String(error);
    }
    expect(seen).not.toContain(WITNESS);
  });
});
