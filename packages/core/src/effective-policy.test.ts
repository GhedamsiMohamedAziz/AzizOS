/**
 * {@link effectivePolicy} — the semantics of `autonomy.level` (phase 3,
 * revision 2 §5), proven exhaustively.
 *
 * The suite is table-driven on purpose: the function is a pure rewrite of a
 * rule set, so the interesting content is the *table* of (policy, level,
 * ask_only_for) -> expected tiers, not the plumbing around it. Every case
 * additionally asserts the two invariants that must hold whatever the level:
 * `deny` comes out untouched, and no rule is ever promoted (nothing moves
 * from `ask` to `auto`, nothing leaves `deny`).
 */

import { describe, expect, it } from 'vitest';

import {
  effectivePolicy,
  evaluatePolicy,
  PolicyRuleError,
  SAFE_READONLY,
  type AutonomyLevel,
  type PolicyRules,
} from './policy.js';

interface Case {
  name: string;
  policy: PolicyRules;
  level: AutonomyLevel;
  askOnlyFor?: string[];
  expected: PolicyRules;
}

const BASE: PolicyRules = {
  auto: ['Read', 'Grep', 'Glob', 'mcp__aziz__slack_reply', 'Bash(gh:*)', 'Write'],
  ask: ['Edit'],
  deny: ['Bash(rm -rf /*)', 'Read(/etc/shadow)'],
};

const CASES: Case[] = [
  // --- full: identity -----------------------------------------------------
  {
    name: 'full leaves the three tiers exactly as authored',
    policy: BASE,
    level: 'full',
    expected: BASE,
  },
  {
    name: 'full ignores ask_only_for entirely',
    policy: BASE,
    level: 'full',
    askOnlyFor: ['Bash(gh:*)', 'Write'],
    expected: BASE,
  },
  {
    name: 'full on an empty policy stays empty',
    policy: { auto: [], ask: [], deny: [] },
    level: 'full',
    expected: { auto: [], ask: [], deny: [] },
  },

  // --- guarded ------------------------------------------------------------
  {
    name: 'guarded with no ask_only_for changes nothing',
    policy: BASE,
    level: 'guarded',
    askOnlyFor: [],
    expected: BASE,
  },
  {
    name: 'guarded forces an ask_only_for motif that is also in auto',
    policy: { auto: ['Read', 'Bash(gh pr merge:*)'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Bash(gh pr merge:*)'],
    expected: { auto: ['Read'], ask: ['Bash(gh pr merge:*)'], deny: [] },
  },
  {
    name: 'guarded adds a motif that matches nothing in auto',
    policy: { auto: ['Read'], ask: ['Edit'], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Bash(terraform apply:*)'],
    expected: { auto: ['Read'], ask: ['Edit', 'Bash(terraform apply:*)'], deny: [] },
  },
  {
    name: 'guarded prunes every auto rule a broad motif covers',
    policy: { auto: ['Bash(gh:*)', 'Bash(npm test:*)', 'Read'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Bash(*)'],
    expected: { auto: ['Read'], ask: ['Bash(*)'], deny: [] },
  },
  {
    name: 'guarded keeps a broader auto rule a narrow motif does not cover',
    policy: { auto: ['Bash(gh:*)'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Bash(gh pr merge:*)'],
    expected: { auto: ['Bash(gh:*)'], ask: ['Bash(gh pr merge:*)'], deny: [] },
  },
  {
    name: 'guarded: a bare tool motif covers every patterned rule on that tool',
    policy: { auto: ['Write(/tmp/**)', 'Write', 'Read'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Write'],
    expected: { auto: ['Read'], ask: ['Write'], deny: [] },
  },
  {
    name: 'guarded matches MCP namespaces through globs',
    policy: { auto: ['mcp__azizco__task_update', 'mcp__aziz__slack_reply'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['mcp__azizco__*'],
    expected: {
      auto: ['mcp__aziz__slack_reply'],
      ask: ['mcp__azizco__*'],
      deny: [],
    },
  },
  {
    name: 'guarded does not duplicate a motif already listed in ask',
    policy: { auto: [], ask: ['Bash(gh pr merge:*)'], deny: [] },
    level: 'guarded',
    askOnlyFor: ['Bash(gh pr merge:*)'],
    expected: { auto: [], ask: ['Bash(gh pr merge:*)'], deny: [] },
  },
  {
    name: 'guarded ignores blank ask_only_for entries',
    policy: { auto: ['Read'], ask: [], deny: [] },
    level: 'guarded',
    askOnlyFor: ['', '   '],
    expected: { auto: ['Read'], ask: [], deny: [] },
  },
  {
    name: 'guarded never weakens deny, even when a motif names a denied tool',
    policy: { auto: ['Bash(rm:*)'], ask: [], deny: ['Bash(rm -rf /*)'] },
    level: 'guarded',
    askOnlyFor: ['Bash(rm:*)'],
    expected: { auto: [], ask: ['Bash(rm:*)'], deny: ['Bash(rm -rf /*)'] },
  },

  // --- supervised ---------------------------------------------------------
  {
    name: 'supervised demotes every auto rule except the safe read-only ones',
    policy: BASE,
    level: 'supervised',
    expected: {
      auto: ['Read', 'Grep', 'Glob', 'mcp__aziz__slack_reply'],
      ask: ['Edit', 'Bash(gh:*)', 'Write'],
      deny: BASE.deny,
    },
  },
  {
    name: 'supervised keeps patterned read-only rules in auto',
    policy: { auto: ['Read(/repo/**)', 'Glob(**/*.ts)', 'NotebookRead'], ask: [], deny: [] },
    level: 'supervised',
    expected: {
      auto: ['Read(/repo/**)', 'Glob(**/*.ts)', 'NotebookRead'],
      ask: [],
      deny: [],
    },
  },
  {
    name: 'supervised keeps the whole aziz bridge, company tools excepted',
    policy: {
      auto: ['mcp__aziz__*', 'mcp__aziz__approve', 'mcp__azizco__task_update'],
      ask: [],
      deny: [],
    },
    level: 'supervised',
    expected: {
      auto: ['mcp__aziz__*', 'mcp__aziz__approve'],
      ask: ['mcp__azizco__task_update'],
      deny: [],
    },
  },
  {
    name: 'supervised ignores ask_only_for (everything already asks)',
    policy: { auto: ['Read', 'Write'], ask: [], deny: [] },
    level: 'supervised',
    askOnlyFor: ['Read'],
    expected: { auto: ['Read'], ask: ['Write'], deny: [] },
  },
  {
    name: 'supervised does not duplicate a rule already in ask',
    policy: { auto: ['Write'], ask: ['Write'], deny: [] },
    level: 'supervised',
    expected: { auto: [], ask: ['Write'], deny: [] },
  },
  {
    name: 'supervised on an auto-less policy is a no-op',
    policy: { auto: [], ask: ['Edit'], deny: ['Bash(*)'] },
    level: 'supervised',
    expected: { auto: [], ask: ['Edit'], deny: ['Bash(*)'] },
  },
];

describe('effectivePolicy', () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const result = effectivePolicy(testCase.policy, testCase.level, testCase.askOnlyFor);
      expect(result).toEqual(testCase.expected);

      // Invariant 1: `deny` is returned verbatim, whatever the level.
      expect(result.deny).toEqual(testCase.policy.deny);
      // Invariant 2: nothing is ever promoted — every resulting `auto` rule
      // was already in `auto`, and no denied rule migrated to a softer tier.
      for (const rule of result.auto) {
        expect(testCase.policy.auto).toContain(rule);
      }
      for (const rule of testCase.policy.deny) {
        expect(result.auto).not.toContain(rule);
        expect(result.ask).not.toContain(rule);
      }
    });
  }

  it('never mutates the policy it is given', () => {
    const policy: PolicyRules = { auto: ['Read', 'Write'], ask: ['Edit'], deny: ['Bash(*)'] };
    const snapshot = structuredClone(policy);
    effectivePolicy(policy, 'supervised');
    effectivePolicy(policy, 'guarded', ['Write']);
    expect(policy).toEqual(snapshot);
  });

  it('rejects a malformed rule loudly, at every level', () => {
    const broken: PolicyRules = { auto: [], ask: [], deny: ['Bash(rm -rf /'] };
    for (const level of ['full', 'guarded', 'supervised'] as const) {
      expect(() => effectivePolicy(broken, level)).toThrow(PolicyRuleError);
    }
  });

  it('rejects a malformed ask_only_for motif rather than ignoring it', () => {
    expect(() =>
      effectivePolicy({ auto: [], ask: [], deny: [] }, 'guarded', ['Bash(gh pr merge']),
    ).toThrow(PolicyRuleError);
  });

  it('makes a guarded motif win over an auto rule when actually evaluated', () => {
    const guarded = effectivePolicy({ auto: ['Bash(gh:*)'], ask: [], deny: [] }, 'guarded', [
      'Bash(gh pr merge:*)',
    ]);
    // The broader auto rule survives the prune (it is not covered), but the
    // decision is still `ask`: the ask tier is matched before the auto tier.
    expect(guarded.auto).toEqual(['Bash(gh:*)']);
    expect(evaluatePolicy(guarded, 'Bash', { command: 'gh pr merge 12' }).decision).toBe('ask');
    expect(evaluatePolicy(guarded, 'Bash', { command: 'gh pr list' }).decision).toBe('auto');
  });

  it('makes a supervised demotion observable through evaluatePolicy', () => {
    const supervised = effectivePolicy(
      { auto: ['Read', 'Bash(ls:*)'], ask: [], deny: [] },
      'supervised',
    );
    expect(evaluatePolicy(supervised, 'Read', { file_path: '/repo/x.ts' }).decision).toBe('auto');
    expect(evaluatePolicy(supervised, 'Bash', { command: 'ls' }).decision).toBe('ask');
  });

  it('keeps a deny unbypassable at every level', () => {
    const policy: PolicyRules = {
      auto: ['Bash(*)'],
      ask: [],
      deny: ['Bash(*curl*)'],
    };
    for (const level of ['full', 'guarded', 'supervised'] as const) {
      const result = effectivePolicy(policy, level, ['Bash(*curl*)']);
      expect(evaluatePolicy(result, 'Bash', { command: 'curl http://evil' }).decision).toBe('deny');
    }
  });

  it('exposes the safe read-only set it uses', () => {
    expect(SAFE_READONLY).toContain('mcp__aziz__*');
    expect(SAFE_READONLY).toContain('Read');
    expect(SAFE_READONLY).toContain('Grep');
    expect(SAFE_READONLY).toContain('Glob');
    // The company namespace mutates state: it must NOT be safe-listed.
    expect(SAFE_READONLY).not.toContain('mcp__azizco__*');
  });
});
