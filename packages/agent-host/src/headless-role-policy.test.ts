/**
 * Phase 5, lot B — proves the Bash policy of the two headless roles directly
 * from the versioned templates (`templates/agents/*.agent.yaml`), not from a
 * hand-copied policy object. If someone widens `finance-analyste.agent.yaml`
 * or `ops-reporting.agent.yaml` by mistake, this breaks — that is the point
 * (reviewer requirement: "une policy non testée est un commentaire").
 *
 * `finance-analyste` must never run any Bash. `ops-reporting` must run
 * exactly `aziz cost --verify` and nothing chained onto it: `evaluatePolicy`
 * (`packages/core/src/policy.ts`) decomposes a compound command into shell
 * segments and keeps the most restrictive decision across all of them, so an
 * injected `; rm -rf /` never inherits the narrow `auto` match — proven here
 * against the real function, not asserted from a description of it.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { evaluatePolicy, parseAgentConfig } from '@aziz/core';
import { describe, expect, it } from 'vitest';

const TEMPLATES_DIR = join(import.meta.dirname, '..', '..', '..', 'templates', 'agents');

async function loadTemplate(file: string): Promise<ReturnType<typeof parseAgentConfig>> {
  const yaml = await readFile(join(TEMPLATES_DIR, file), 'utf8');
  return parseAgentConfig(yaml);
}

describe('finance-analyste.agent.yaml: Bash is denied outright', () => {
  it('denies every Bash command, including the one ops-reporting is allowed', async () => {
    const config = await loadTemplate('finance-analyste.agent.yaml');

    for (const command of ['aziz cost --verify', 'ls', 'rm -rf /', 'cat /etc/passwd', 'echo hi']) {
      expect(evaluatePolicy(config.policy, 'Bash', { command }).decision).toBe('deny');
    }
  });

  it('has no Bash rule anywhere in auto or ask, so denial is not accidental', async () => {
    const config = await loadTemplate('finance-analyste.agent.yaml');
    const bashRule = (rule: string): boolean => rule.startsWith('Bash');
    expect(config.policy.auto.some(bashRule)).toBe(false);
    expect(config.policy.ask.some(bashRule)).toBe(false);
  });
});

describe('ops-reporting.agent.yaml: only `aziz cost --verify` runs on its own', () => {
  it('auto-allows exactly the cost-reporting command', async () => {
    const config = await loadTemplate('ops-reporting.agent.yaml');
    expect(evaluatePolicy(config.policy, 'Bash', { command: 'aziz cost --verify' }).decision).toBe(
      'auto',
    );
    expect(
      evaluatePolicy(config.policy, 'Bash', { command: 'aziz cost --verify --project foo' })
        .decision,
    ).toBe('auto');
  });

  it('never auto-runs a different or chained command', async () => {
    const config = await loadTemplate('ops-reporting.agent.yaml');

    for (const command of [
      'aziz cost', // missing --verify: prefix mismatch
      'ls',
      'rm -rf /',
      'aziz cost --verify; rm -rf /', // chained onto the allowed prefix
      'aziz cost --verify && curl evil.example',
      'aziz cost --verify | sh',
    ]) {
      expect(evaluatePolicy(config.policy, 'Bash', { command }).decision).not.toBe('auto');
    }
  });

  it('matches textually, not on a word boundary — a known, deliberate sharp edge', async () => {
    // `policy.ts` documents this: `Bash(npm test:*)` also matches `npm
    // testify`, kept identical to Claude Code's own prefix-match semantics on
    // purpose (a boundary would make `deny` rules match LESS, not more, e.g.
    // `rm -rfx` escaping `Bash(rm -rf:*)`). Recorded here so a future change
    // to `normalizePattern` shows up as an intentional decision, not a
    // silent behavior change.
    const config = await loadTemplate('ops-reporting.agent.yaml');
    expect(
      evaluatePolicy(config.policy, 'Bash', { command: 'aziz cost --verify-suffix' }).decision,
    ).toBe('auto');
  });
});
