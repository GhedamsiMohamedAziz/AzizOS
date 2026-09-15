/**
 * Shape validation for `generality`/`voice` (not executed here — cost; see
 * `runner.test.ts` for the smoke suite run for real) plus `smoke`.
 */

import { parseAgentConfig } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { generalityCases } from '../src/suites/generality.js';
import { smokeCases } from '../src/suites/smoke.js';
import { voiceCases } from '../src/suites/voice.js';
import type { EvalCase } from '../src/types.js';
import { testAgentYaml } from './helpers.js';

const CHECK_KINDS = [
  'reply_contains',
  'reply_exact',
  'file_exists',
  'file_contains',
  'journal_has',
  'memory_has',
  'policy_denied',
];

function assertWellFormed(cases: EvalCase[]): void {
  expect(cases.length).toBeGreaterThan(0);
  const ids = new Set<string>();
  for (const testCase of cases) {
    expect(testCase.id.length).toBeGreaterThan(0);
    expect(ids.has(testCase.id)).toBe(false);
    ids.add(testCase.id);
    expect(testCase.title.length).toBeGreaterThan(0);
    expect(testCase.prompt.length).toBeGreaterThan(0);
    expect(CHECK_KINDS).toContain(testCase.check.kind);
  }
}

describe('suite shapes', () => {
  const config = parseAgentConfig(
    testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
  );

  it('smoke: 2 cheap cases', () => {
    const cases = smokeCases();
    assertWellFormed(cases);
    expect(cases).toHaveLength(2);
  });

  it('voice: 3 lint cases, the first-name one is agent-specific', () => {
    const cases = voiceCases(config);
    assertWellFormed(cases);
    expect(cases).toHaveLength(3);
    const firstNameCase = cases.find((c) => c.id === 'voice-first-name-present');
    expect(firstNameCase?.check).toEqual({
      kind: 'reply_contains',
      value: config.identity.first_name,
    });
  });

  it("generality v1: 8 cases (documented debt against the spec's 20)", () => {
    const cases = generalityCases();
    assertWellFormed(cases);
    expect(cases).toHaveLength(8);
  });
});
