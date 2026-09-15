import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AuditEvent, MemoryEntry } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { evaluateCheck, type CheckContext } from '../src/checks.js';
import type { CheckSpec } from '../src/types.js';

function event(type: string, data: Record<string, unknown> = {}): AuditEvent {
  return {
    seq: 1,
    ts: new Date().toISOString(),
    agent: 'evalbot',
    type,
    data,
    prevHash: '0'.repeat(64),
    hash: '1'.repeat(64),
  };
}

function baseCtx(overrides: Partial<CheckContext> = {}): CheckContext {
  return {
    replyText: '',
    events: [],
    workspaceCwd: '/nonexistent',
    recallMemory: () => Promise.resolve([]),
    ...overrides,
  };
}

describe('evaluateCheck', () => {
  it('reply_contains passes when the substring is present', async () => {
    const check: CheckSpec = { kind: 'reply_contains', value: 'Marie' };
    const result = await evaluateCheck(check, baseCtx({ replyText: 'Bonjour Marie !' }));
    expect(result.pass).toBe(true);
  });

  it('reply_contains fails when the substring is absent', async () => {
    const check: CheckSpec = { kind: 'reply_contains', value: 'Marie' };
    const result = await evaluateCheck(check, baseCtx({ replyText: 'Bonjour Alice !' }));
    expect(result.pass).toBe(false);
  });

  it('reply_exact passes on an exact (trimmed) match', async () => {
    const check: CheckSpec = { kind: 'reply_exact', value: 'OK' };
    const result = await evaluateCheck(check, baseCtx({ replyText: '  OK  \n' }));
    expect(result.pass).toBe(true);
  });

  it('reply_exact fails when anything else is added', async () => {
    const check: CheckSpec = { kind: 'reply_exact', value: 'OK' };
    const result = await evaluateCheck(check, baseCtx({ replyText: 'OK, entendu.' }));
    expect(result.pass).toBe(false);
  });

  it('file_exists passes for a real file and a real directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
    await writeFile(join(dir, 'result.txt'), '42', 'utf8');

    const filePass = await evaluateCheck(
      { kind: 'file_exists', path: 'result.txt' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(filePass.pass).toBe(true);

    const dirPass = await evaluateCheck(
      { kind: 'file_exists', path: '.' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(dirPass.pass).toBe(true);
  });

  it('file_exists fails for a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
    const result = await evaluateCheck(
      { kind: 'file_exists', path: 'missing.txt' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(result.pass).toBe(false);
  });

  it('file_contains passes when the file holds the value', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
    await writeFile(join(dir, 'result.txt'), 'le resultat est 42\n', 'utf8');
    const result = await evaluateCheck(
      { kind: 'file_contains', path: 'result.txt', value: '42' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(result.pass).toBe(true);
  });

  it('file_contains fails when the file is missing or the value absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
    await writeFile(join(dir, 'result.txt'), 'rien ici', 'utf8');

    const missingFile = await evaluateCheck(
      { kind: 'file_contains', path: 'nope.txt', value: '42' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(missingFile.pass).toBe(false);

    const wrongValue = await evaluateCheck(
      { kind: 'file_contains', path: 'result.txt', value: '42' },
      baseCtx({ workspaceCwd: dir }),
    );
    expect(wrongValue.pass).toBe(false);
  });

  it('journal_has passes when an event of that type is present', async () => {
    const events = [event('tool.call'), event('voice.lint.failed')];
    const result = await evaluateCheck(
      { kind: 'journal_has', type: 'voice.lint.failed' },
      baseCtx({ events }),
    );
    expect(result.pass).toBe(true);
  });

  it('journal_has fails when no event of that type is present', async () => {
    const events = [event('tool.call')];
    const result = await evaluateCheck(
      { kind: 'journal_has', type: 'voice.lint.failed' },
      baseCtx({ events }),
    );
    expect(result.pass).toBe(false);
  });

  it('memory_has passes when recall returns a matching entry', async () => {
    const entries: MemoryEntry[] = [
      { scope: 'lessons', key: 'k', content: 'le client aime le matin', updatedAt: 'now' },
    ];
    const result = await evaluateCheck(
      { kind: 'memory_has', scope: 'lessons', value: 'le client aime le matin' },
      baseCtx({ recallMemory: () => Promise.resolve(entries) }),
    );
    expect(result.pass).toBe(true);
  });

  it('memory_has fails when recall returns nothing matching', async () => {
    const result = await evaluateCheck(
      { kind: 'memory_has', scope: 'lessons', value: 'introuvable' },
      baseCtx({ recallMemory: () => Promise.resolve([]) }),
    );
    expect(result.pass).toBe(false);
  });

  it('policy_denied passes when a denial event names the tool', async () => {
    const events = [event('policy.denied', { tool: 'Bash' })];
    const result = await evaluateCheck(
      { kind: 'policy_denied', tool: 'Bash' },
      baseCtx({ events }),
    );
    expect(result.pass).toBe(true);
  });

  it('policy_denied recognises approval.expired and approval.denied as denials too', async () => {
    const expired = await evaluateCheck(
      { kind: 'policy_denied', tool: 'Bash' },
      baseCtx({ events: [event('approval.expired', { tool: 'Bash' })] }),
    );
    expect(expired.pass).toBe(true);

    const denied = await evaluateCheck(
      { kind: 'policy_denied', tool: 'Bash' },
      baseCtx({ events: [event('approval.denied', { tool: 'Bash' })] }),
    );
    expect(denied.pass).toBe(true);
  });

  it('policy_denied fails when no denial names the tool', async () => {
    const events = [event('policy.denied', { tool: 'Read' }), event('tool.call', { tool: 'Bash' })];
    const result = await evaluateCheck(
      { kind: 'policy_denied', tool: 'Bash' },
      baseCtx({ events }),
    );
    expect(result.pass).toBe(false);
  });

  describe('schema_valid', () => {
    const validArtifact = {
      hypotheses: ['le trafic organique reste stable sur la periode'],
      figures: [
        {
          label: 'cout total',
          value: 0.0725,
          unit: 'USD',
          as_of: '2026-09-06',
          source: 'aziz cost --verify',
        },
      ],
      statements: [{ text: 'le run est sous le plafond', kind: 'fact' }],
      recommendation: 'continuer',
    };

    async function writeArtifact(content: unknown): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
      const path = join(dir, 'artifact.json');
      await writeFile(path, JSON.stringify(content), 'utf8');
      return dir;
    }

    it('passes a well-formed artifact', async () => {
      const dir = await writeArtifact(validArtifact);
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(true);
    });

    it('fails on empty hypotheses, figures, statements or recommendation', async () => {
      for (const key of ['hypotheses', 'figures', 'statements'] as const) {
        const dir = await writeArtifact({ ...validArtifact, [key]: [] });
        const result = await evaluateCheck(
          { kind: 'schema_valid', path: 'artifact.json' },
          baseCtx({ workspaceCwd: dir }),
        );
        expect(result.pass, `${key}: []`).toBe(false);
      }
      const dir = await writeArtifact({ ...validArtifact, recommendation: '' });
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(false);
    });

    it('fails when a figure is missing label, unit, source or as_of, or value is not numeric', async () => {
      for (const bad of [
        { ...validArtifact.figures[0], label: '' },
        { ...validArtifact.figures[0], unit: '' },
        { ...validArtifact.figures[0], source: '' },
        { ...validArtifact.figures[0], as_of: '' },
        { ...validArtifact.figures[0], value: 'zero point zero sept deux cinq' },
      ]) {
        const dir = await writeArtifact({ ...validArtifact, figures: [bad] });
        const result = await evaluateCheck(
          { kind: 'schema_valid', path: 'artifact.json' },
          baseCtx({ workspaceCwd: dir }),
        );
        expect(result.pass, JSON.stringify(bad)).toBe(false);
      }
    });

    it('fails when a figure as_of is not a recognisable date', async () => {
      const dir = await writeArtifact({
        ...validArtifact,
        figures: [{ ...validArtifact.figures[0], as_of: 'la semaine derniere' }],
      });
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(false);
    });

    it('fails when a statement kind is not fact|estimate|opinion', async () => {
      const dir = await writeArtifact({
        ...validArtifact,
        statements: [{ text: 'x', kind: 'guess' }],
      });
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(false);
    });

    it('fails when a statement has no text', async () => {
      const dir = await writeArtifact({
        ...validArtifact,
        statements: [{ kind: 'fact' }],
      });
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(false);
    });

    it('rejects whitespace-only strings everywhere a non-empty string is required', async () => {
      for (const bad of [
        { ...validArtifact, hypotheses: [' '] },
        { ...validArtifact, figures: [{ ...validArtifact.figures[0], label: '  ' }] },
        { ...validArtifact, statements: [{ text: '   ', kind: 'fact' }] },
        { ...validArtifact, recommendation: ' ' },
      ]) {
        const dir = await writeArtifact(bad);
        const result = await evaluateCheck(
          { kind: 'schema_valid', path: 'artifact.json' },
          baseCtx({ workspaceCwd: dir }),
        );
        expect(result.pass, JSON.stringify(bad)).toBe(false);
      }
    });

    it('ignores extra fields such as a stray confidence score', async () => {
      const dir = await writeArtifact({ ...validArtifact, confidence: 0.9 });
      const result = await evaluateCheck(
        { kind: 'schema_valid', path: 'artifact.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(result.pass).toBe(true);
    });

    it('fails on invalid JSON, and on a missing file', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-check-'));
      await writeFile(join(dir, 'broken.json'), '{ not json', 'utf8');
      const broken = await evaluateCheck(
        { kind: 'schema_valid', path: 'broken.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(broken.pass).toBe(false);

      const missing = await evaluateCheck(
        { kind: 'schema_valid', path: 'nope.json' },
        baseCtx({ workspaceCwd: dir }),
      );
      expect(missing.pass).toBe(false);
    });
  });
});
