import { describe, expect, it } from 'vitest';
import { evaluatePolicy, PolicyRuleError, type PolicyRules } from '@aziz/core';
import {
  assertNoForbiddenFlags,
  assertNoForbiddenSettingKeys,
  AZIZ_APPROVE_TOOL,
  AZIZ_MCP_ALLOW_PATTERN,
  azizCliDenyRules,
  debuggerDenyRules,
  machineCredentialDenyRules,
  secretEnvDenyRules,
  buildClaudeSettings,
  ClaudeSettingsError,
  FORBIDDEN_FLAGS,
  FORBIDDEN_SETTING_KEYS,
  protectedDenyRules,
  skillsLockDenyRules,
  withProtectedPaths,
} from './claude-settings.js';

const BASE: PolicyRules = {
  auto: ['Read', 'Bash(npm test:*)'],
  ask: ['Bash(curl:*)'],
  deny: ['Bash(rm -rf:*)'],
};

describe('buildClaudeSettings', () => {
  it('maps the three tiers onto Claude Code permission lists', () => {
    const settings = buildClaudeSettings(BASE);
    expect(settings.permissions.allow).toContain('Read');
    expect(settings.permissions.allow).toContain('Bash(npm test:*)');
    expect(settings.permissions.ask).toEqual(['Bash(curl:*)']);
    // The authored deny comes first, then the always-on governance rules.
    expect(settings.permissions.deny).toEqual([
      'Bash(rm -rf:*)',
      ...azizCliDenyRules(),
      ...secretEnvDenyRules(),
      ...machineCredentialDenyRules(),
      ...debuggerDenyRules(),
    ]);
  });

  it('always allows the AZIZ MCP namespace (anti-recursion)', () => {
    expect(buildClaudeSettings(BASE).permissions.allow).toContain(AZIZ_MCP_ALLOW_PATTERN);
    expect(buildClaudeSettings({ auto: [], ask: [], deny: [] }).permissions.allow).toEqual([
      AZIZ_MCP_ALLOW_PATTERN,
    ]);
  });

  it('does not duplicate the AZIZ pattern when it is already authored', () => {
    const settings = buildClaudeSettings({
      auto: [AZIZ_MCP_ALLOW_PATTERN, 'Read'],
      ask: [],
      deny: [],
    });
    expect(settings.permissions.allow.filter((r) => r === AZIZ_MCP_ALLOW_PATTERN)).toHaveLength(1);
  });

  it('deduplicates repeated rules while preserving order', () => {
    const settings = buildClaudeSettings({
      auto: ['Read', 'Read', 'Write'],
      ask: ['Bash(curl:*)', 'Bash(curl:*)'],
      deny: ['Bash(sh:*)', 'Bash(sh:*)'],
    });
    expect(settings.permissions.allow).toEqual(['Read', 'Write', AZIZ_MCP_ALLOW_PATTERN]);
    expect(settings.permissions.ask).toEqual(['Bash(curl:*)']);
    expect(settings.permissions.deny).toEqual([
      'Bash(sh:*)',
      ...azizCliDenyRules(),
      ...secretEnvDenyRules(),
      ...machineCredentialDenyRules(),
      ...debuggerDenyRules(),
    ]);
  });

  it('pins defaultMode to "default" and never to a bypass mode', () => {
    const settings = buildClaudeSettings(BASE);
    expect(settings.permissions.defaultMode).toBe('default');
    expect(JSON.stringify(settings)).not.toContain('bypassPermissions');
    expect(JSON.stringify(settings)).not.toContain('acceptEdits');
  });

  it('rejects a deny rule that would sever the approval bridge', () => {
    expect(() => buildClaudeSettings({ auto: [], ask: [], deny: ['mcp__aziz__*'] })).toThrow(
      ClaudeSettingsError,
    );
    // The tool the CLI really calls is `mcp__aziz__approve` (server `aziz`,
    // tool `approve`). Denying it must be refused; the guard used to probe a
    // name that does not exist, so this rule sailed through.
    expect(AZIZ_APPROVE_TOOL).toBe('mcp__aziz__approve');
    expect(() => buildClaudeSettings({ auto: [], ask: [], deny: ['mcp__aziz__approve'] })).toThrow(
      /approvals would be unanswerable/u,
    );
  });

  it('accepts an ask rule on the AZIZ namespace (allow still wins in the CLI)', () => {
    expect(() => buildClaudeSettings({ auto: [], ask: ['mcp__aziz__*'], deny: [] })).not.toThrow();
  });

  it('fails loudly on a malformed rule instead of silently disarming it', () => {
    expect(() => buildClaudeSettings({ auto: [], ask: [], deny: ['Bash(rm -rf /'] })).toThrow(
      PolicyRuleError,
    );
  });

  it('produces JSON accepted verbatim as an inline --settings argument', () => {
    const json = JSON.stringify(buildClaudeSettings(BASE));
    expect(JSON.parse(json)).toEqual(buildClaudeSettings(BASE));
  });
});

describe('protected paths', () => {
  const AGENT_DIR = '/home/x/.aziz/agents/leo';
  const PERMISSIVE: PolicyRules = { auto: ['Read', 'Bash(*)'], ask: [], deny: [] };
  const MERGED = withProtectedPaths(PERMISSIVE, [AGENT_DIR]);

  it('denies the age key, the vault and the journal even to an agent that auto-allows Read', () => {
    expect(
      evaluatePolicy(MERGED, 'Read', { file_path: `${AGENT_DIR}/identity/age.key` }),
    ).toMatchObject({ decision: 'deny' });
    expect(evaluatePolicy(MERGED, 'Read', { file_path: `${AGENT_DIR}/secrets.age` })).toMatchObject(
      {
        decision: 'deny',
      },
    );
    expect(
      evaluatePolicy(MERGED, 'Read', { file_path: `${AGENT_DIR}/state/audit.ndjson` }),
    ).toMatchObject({ decision: 'deny' });
  });

  it('denies the shell spellings of the same reads', () => {
    expect(
      evaluatePolicy(MERGED, 'Bash', { command: `cat ${AGENT_DIR}/secrets.age` }),
    ).toMatchObject({ decision: 'deny' });
    expect(
      evaluatePolicy(MERGED, 'Bash', { command: `cp ${AGENT_DIR}/identity/age.key /tmp/k` }),
    ).toMatchObject({ decision: 'deny' });
    expect(
      evaluatePolicy(MERGED, 'Bash', { command: `tail -f ${AGENT_DIR}/state/audit.ndjson` }),
    ).toMatchObject({ decision: 'deny' });
    // `secrets.age` is denied wherever it appears, including under a path the
    // agent invented for itself.
    expect(evaluatePolicy(MERGED, 'Bash', { command: 'cat ../secrets.age' })).toMatchObject({
      decision: 'deny',
    });
  });

  it('leaves the workspace itself alone', () => {
    expect(
      evaluatePolicy(MERGED, 'Read', { file_path: `${AGENT_DIR}/workspace/README.md` }),
    ).toMatchObject({ decision: 'auto' });
    expect(evaluatePolicy(MERGED, 'Bash', { command: `ls ${AGENT_DIR}/workspace` })).toMatchObject({
      decision: 'auto',
    });
  });

  it('ships the same rules into the generated CLI settings', () => {
    const settings = buildClaudeSettings(PERMISSIVE, [AGENT_DIR]);
    for (const rule of protectedDenyRules(AGENT_DIR)) {
      expect(settings.permissions.deny).toContain(rule);
    }
    // ...and adds nothing but the always-on governance rules when no path is
    // protected.
    expect(buildClaudeSettings(PERMISSIVE).permissions.deny).toEqual([
      ...azizCliDenyRules(),
      ...secretEnvDenyRules(),
      ...machineCredentialDenyRules(),
      ...debuggerDenyRules(),
    ]);
  });

  it('always denies the governance verbs of the `aziz` CLI, in both layers', () => {
    // `aziz` runs every company command as `{ kind: 'human' }`, which
    // `Company.authorize` lets through unchecked. An approved Bash call must
    // not be a path to reassigning one's own tasks or raising one's budget.
    const settings = buildClaudeSettings(PERMISSIVE, [AGENT_DIR]);
    const hostSide = withProtectedPaths(PERMISSIVE, [AGENT_DIR]);
    for (const rule of azizCliDenyRules()) {
      expect(settings.permissions.deny).toContain(rule);
      expect(hostSide.deny).toContain(rule);
    }

    // The verbs that actually mutate the company are all covered.
    for (const verb of [
      'task',
      'goal',
      'project',
      'member',
      'budget',
      'revise',
      'rollback',
      'connect',
    ]) {
      expect(azizCliDenyRules()).toContain(`Bash(*aziz ${verb}*)`);
    }
  });

  it('actually denies a governance command host-side, and leaves read-only ones alone', () => {
    const rules = withProtectedPaths(PERMISSIVE, [AGENT_DIR]);
    expect(evaluatePolicy(rules, 'Bash', { command: 'aziz task assign leo task_1' }).decision).toBe(
      'deny',
    );
    expect(
      evaluatePolicy(rules, 'Bash', { command: 'cd /tmp && aziz budget set leo --day 999' })
        .decision,
    ).toBe('deny');
    // `aziz status` / `aziz logs` stay usable: a deny that broad would be
    // turned off by the first operator it annoys.
    expect(evaluatePolicy(rules, 'Bash', { command: 'aziz status leo' }).decision).not.toBe('deny');
    expect(evaluatePolicy(rules, 'Bash', { command: 'aziz logs leo' }).decision).not.toBe('deny');
  });

  it('never blocks the approval bridge', () => {
    expect(() => buildClaudeSettings(PERMISSIVE, [AGENT_DIR])).not.toThrow();
    expect(evaluatePolicy(MERGED, AZIZ_APPROVE_TOOL).decision).not.toBe('deny');
  });

  // -------------------------------------------------------------------------
  // Phase 4 review, blocker 1: skills.lock.json must be write-protected in
  // BOTH layers, exactly like plugins/**.
  // -------------------------------------------------------------------------

  const LOCK = `${AGENT_DIR}/skills.lock.json`;
  const PLUGIN_FILE = `${AGENT_DIR}/plugins/humanizer/skills/humanizer/SKILL.md`;

  it('denies every write tool on skills.lock.json, host-side', () => {
    for (const tool of ['Write', 'Edit']) {
      expect(evaluatePolicy(MERGED, tool, { file_path: LOCK })).toMatchObject({ decision: 'deny' });
    }
    expect(evaluatePolicy(MERGED, 'NotebookEdit', { notebook_path: LOCK })).toMatchObject({
      decision: 'deny',
    });
  });

  it('denies the shell spellings that would rewrite the lock', () => {
    for (const command of [
      `echo '{"skills":[]}' > ${LOCK}`,
      `cp /tmp/forged.json ${LOCK}`,
      `sed -i s/abc/def/ ${LOCK}`,
      `python3 -c "open('${LOCK}','w').write('{}')"`,
      `tee ${LOCK}`,
      'cat skills.lock.json',
    ]) {
      expect(evaluatePolicy(MERGED, 'Bash', { command })).toMatchObject({ decision: 'deny' });
    }
  });

  it('ships the lock rules into the generated CLI settings too (both layers)', () => {
    const settings = buildClaudeSettings(PERMISSIVE, [AGENT_DIR]);
    const hostSide = withProtectedPaths(PERMISSIVE, [AGENT_DIR]);
    for (const rule of skillsLockDenyRules(AGENT_DIR)) {
      expect(settings.permissions.deny).toContain(rule);
      expect(hostSide.deny).toContain(rule);
    }
  });

  it('closes the chain: neither the plugin tree nor the lock recording it can be written', () => {
    // The attack the review named: edit the installed plugin, then rewrite the
    // sha256 in the lock so the per-spawn re-hash still matches. Both halves
    // must be denied, or neither is worth anything.
    expect(evaluatePolicy(MERGED, 'Write', { file_path: PLUGIN_FILE })).toMatchObject({
      decision: 'deny',
    });
    expect(evaluatePolicy(MERGED, 'Write', { file_path: LOCK })).toMatchObject({
      decision: 'deny',
    });
  });

  it('denies the one-liner interpreter forms against plugins/, while still allowing a skill script to RUN', () => {
    for (const command of [
      `python -c "open('${PLUGIN_FILE}','w')"`,
      `node -e "require('fs').writeFileSync('${PLUGIN_FILE}','x')"`,
      `dd if=/dev/zero of=${PLUGIN_FILE}`,
    ]) {
      expect(evaluatePolicy(MERGED, 'Bash', { command })).toMatchObject({ decision: 'deny' });
    }
    // The point of a skill shipping scripts/ is that they can be executed.
    expect(
      evaluatePolicy(MERGED, 'Bash', {
        command: `python3 ${AGENT_DIR}/plugins/humanizer/skills/humanizer/scripts/run.py`,
      }),
    ).toMatchObject({ decision: 'auto' });
  });

  it('write-protects state/ as well, not just read-protects it', () => {
    // `state/` held the memory database and the retro's improvement proposals
    // behind a Read-only deny: unreadable, but truncatable, and a plantable
    // `improvements/<day>.json` was a path into `aziz improve apply`.
    const stateFile = `${AGENT_DIR}/state/improvements/2026-03-04.json`;
    for (const tool of ['Write', 'Edit']) {
      expect(evaluatePolicy(MERGED, tool, { file_path: stateFile })).toMatchObject({
        decision: 'deny',
      });
    }
  });
});

describe('FORBIDDEN_FLAGS', () => {
  it('bans the flags that would defeat subscription auth or permissions', () => {
    expect([...FORBIDDEN_FLAGS]).toEqual([
      '--bare',
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
    ]);
  });

  it.each(FORBIDDEN_FLAGS)('assertNoForbiddenFlags rejects %s', (flag) => {
    expect(() => assertNoForbiddenFlags([flag], 'test')).toThrow(ClaudeSettingsError);
    expect(() => assertNoForbiddenFlags([`--settings=x${flag}`], 'test')).toThrow(
      ClaudeSettingsError,
    );
  });

  it('accepts a clean argument vector', () => {
    expect(() =>
      assertNoForbiddenFlags(['-p', '--verbose', '--model', 'sonnet'], 'test'),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Lot C: `apiKeyHelper` is refused as hard as `--bare`
// ---------------------------------------------------------------------------

/**
 * Measured on this machine against CLI 2.1.261 (plan §1.4): the SAME fake
 * token is answered `401 OAuth access token is invalid` through the token
 * descriptor and `401 API key is invalid` through `apiKeyHelper`, with the run
 * reporting `"apiKeySource":"apiKeyHelper"`. It is the API-billing path, and
 * this project is subscription-only.
 */
describe('apiKeyHelper, forbidden as a settings key', () => {
  it.each(FORBIDDEN_SETTING_KEYS)('is refused at the top level of a settings object: %s', (key) => {
    expect(() => assertNoForbiddenSettingKeys({ [key]: '/tmp/helper.sh' }, 'test')).toThrow(
      ClaudeSettingsError,
    );
  });

  it('is refused at any depth, and through an array', () => {
    expect(() =>
      assertNoForbiddenSettingKeys({ env: { nested: { apiKeyHelper: 'x' } } }, 'test'),
    ).toThrow(ClaudeSettingsError);
    expect(() => assertNoForbiddenSettingKeys([{ apiKeyHelper: 'x' }], 'test')).toThrow(
      ClaudeSettingsError,
    );
  });

  it('is refused when smuggled through --settings on the argument vector', () => {
    // The one door an AGENT could reach: a `--settings` assembled elsewhere.
    expect(() =>
      assertNoForbiddenFlags(
        ['--settings', JSON.stringify({ apiKeyHelper: '/tmp/helper.sh' })],
        'test',
      ),
    ).toThrow(ClaudeSettingsError);
  });

  it('leaves an ordinary settings object alone', () => {
    expect(() => assertNoForbiddenSettingKeys(buildClaudeSettings(BASE), 'test')).not.toThrow();
  });
});

describe('debuggerDenyRules', () => {
  it('names the debuggers and /proc/*/mem, and nothing about memory SIZE', () => {
    const rules = debuggerDenyRules();
    for (const needle of ['lldb', 'gdb', 'dtrace', '/proc/*/mem']) {
      expect(rules.some((rule) => rule.includes(needle))).toBe(true);
    }
    // `process.memoryUsage` and friends report sizes, never content: denying
    // them would cost legitimate work for no security.
    expect(rules.join(' ')).not.toContain('memoryUsage');
  });

  it('really denies a debugger attach through the shared policy', () => {
    const rules = withProtectedPaths({ auto: ['Bash(*)'], ask: [], deny: [] }, []);
    for (const command of ['lldb -p 4242', 'sudo gdb -p 4242', 'cat /proc/4242/mem']) {
      expect(evaluatePolicy(rules, 'Bash', { command }).decision).toBe('deny');
    }
    // And an ordinary command is untouched.
    expect(evaluatePolicy(rules, 'Bash', { command: 'git status' }).decision).toBe('auto');
  });
});
