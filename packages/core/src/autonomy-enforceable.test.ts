/**
 * Threat model H8, second half: `autonomy.level: guarded` must not be
 * decorative.
 *
 * `guarded` only prunes from `auto` the rules an `ask_only_for` motif
 * *covers*. A strictly broader rule survives — `globMatch('gh pr merge*', '*')`
 * is false, so `Bash(*)` is untouched — and it is the rule Claude Code's own
 * settings act on, where `allow` outranks `ask`. The CLI then never prompts,
 * the host only sees the merge after the fact, and an `agent.yaml` that reads
 * "asks before merging" merges on its own.
 *
 * Since 2026-09-09 that document does not load at all.
 */

import { describe, expect, it } from 'vitest';

import { effectivePolicy, inertAskOnlyFor } from './policy.js';
import { parseAgentConfig } from './schema.js';

const BASE = `version: 2
name: demo
role: Ingenieur
tier: standard
profile: execution
identity:
  first_name: Demo
  handle: demo
  display_name: Demo
  title: Ingenieur
  bio: Agent de test
  email: demo@example.test
  timezone: Europe/Paris
  language: fr
  git:
    name: Demo
persona: |
  Agent de test.
packs:
  method: []
  roles: [engineer]
  quality: []
  humanize: []
  local: []
accounts: {}
mcp: {}
workspace:
  repos: []
  volume: /tmp/demo
slack:
  channels: []
  allow_users: []
  listen: [mention]
autonomy:
  level: LEVEL
  ask_only_for: ASK_ONLY_FOR
  self_assign: []
  presence:
    active_hours: '09:00-18:00'
    max_proactive_per_hour: 3
    status_emoji: ':robot_face:'
policy:
  auto: AUTO
  ask: []
  deny: []
  ask_timeout: 30m
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: static
  workflows: off
  skill_acquisition: ask
  account_request: ask
  self_improvement: off
memory:
  backend: builtin-sqlite
  scopes: [tasks]
  nightly_retro: '0 3 * * *'
playbooks: []
rhythm:
  heartbeat: 5m
  schedule: []
  watch: []
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: 40
  budget_usd:
    per_task: 1
    per_day: 5
    per_month: 50
`;

function agentYaml(level: string, auto: string, askOnlyFor: string): string {
  return BASE.replace('LEVEL', level).replace('ASK_ONLY_FOR', askOnlyFor).replace('AUTO', auto);
}

const ASK_ONLY = "['Bash(gh pr merge:*)', 'Bash(git push --force:*)']";

describe('un guarded inoperant ne se charge pas', () => {
  it('refuse Bash(*) en auto quand ask_only_for vise gh pr merge', () => {
    expect(() =>
      parseAgentConfig(agentYaml('guarded', "['Read', 'Bash(*)']", ASK_ONLY)),
    ).toThrowError(/guarded' est inoperant/);
  });

  it('nomme le motif et la regle fautive, en francais', () => {
    let message = '';
    try {
      parseAgentConfig(agentYaml('guarded', "['Bash(*)']", ASK_ONLY));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('Bash(gh pr merge:*)');
    expect(message).toContain('Bash(*)');
    expect(message).toContain('policy.auto');
  });

  it('refuse aussi une regle universelle tous outils confondus', () => {
    expect(() => parseAgentConfig(agentYaml('guarded', "['*']", ASK_ONLY))).toThrowError(
      /inoperant/,
    );
  });

  it('accepte une allowlist de prefixes qui ne couvre pas les motifs', () => {
    const config = parseAgentConfig(
      agentYaml(
        'guarded',
        "['Read', 'Bash(gh pr create*)', 'Bash(git push -u origin *)', 'Bash(pnpm test*)']",
        ASK_ONLY,
      ),
    );
    expect(config.autonomy.level).toBe('guarded');
  });

  it('laisse passer full : le niveau assume de ne rien restreindre', () => {
    const config = parseAgentConfig(agentYaml('full', "['Bash(*)']", ASK_ONLY));
    expect(config.policy.auto).toContain('Bash(*)');
  });
});

describe('inertAskOnlyFor', () => {
  it('ne signale pas deux orthographes de la meme portee', () => {
    expect(inertAskOnlyFor(['Bash(gh pr merge*)'], ['Bash(gh pr merge:*)'])).toEqual([]);
  });

  it('signale exactement la paire fautive', () => {
    expect(inertAskOnlyFor(['Read', 'Bash(*)'], ['Bash(gh pr merge:*)'])).toEqual([
      { entry: 'Bash(gh pr merge:*)', rule: 'Bash(*)' },
    ]);
  });

  it("correspond a ce qu'effectivePolicy laisse reellement passer", () => {
    // The property the refusal is derived from: `guarded` does NOT remove the
    // broad rule, so `auto` still carries it after the level is applied.
    const applied = effectivePolicy({ auto: ['Bash(*)'], ask: [], deny: [] }, 'guarded', [
      'Bash(gh pr merge:*)',
    ]);
    expect(applied.auto).toContain('Bash(*)');
  });
});
