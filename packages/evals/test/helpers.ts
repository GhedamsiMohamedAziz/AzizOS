/**
 * Test-only helpers for `@aziz/evals`'s own suite.
 *
 * Recreates the minimal schema-valid `agent.yaml` template used across this
 * monorepo's real end-to-end tests (see `packages/agent-host/test/fixtures.ts`,
 * `testAgentYaml`) rather than importing it: that file is another package's
 * test scaffolding, outside its published surface.
 */

import { execFileSync } from 'node:child_process';

/** Installed `claude` version, or `null` when the binary is absent. */
export function claudeVersion(): string | null {
  try {
    return execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** Policy knobs a test wants to vary; everything else is fixed boilerplate. */
export interface TestPolicy {
  auto: string[];
  ask: string[];
  deny: string[];
  ask_timeout: string;
  maxTurns?: number;
  persona?: string;
  memory?: boolean;
}

/** A minimal but schema-valid `agent.yaml` v2 for an eval test agent. */
export function testAgentYaml(policy: TestPolicy): string {
  const list = (values: string[]): string => JSON.stringify(values);
  return `version: 2
name: evalbot
role: engineer
tier: standard
identity:
  first_name: Eva
  handle: evalbot
  display_name: Eval Bot
  title: Ingenieure
  bio: "Agent IA · powered by Claude"
  email: evalbot@example.com
  timezone: Europe/Paris
  language: fr
  git:
    name: Eval Bot
persona: ${JSON.stringify(policy.persona ?? 'Reponds de maniere directe et concise.')}
packs: { method: [], roles: [], quality: [], humanize: [], local: [] }
accounts: {}
mcp: {}
workspace:
  repos: []
  volume: evalbot-workspace
slack:
  channels: []
  allow_users: []
  listen: [dm]
autonomy:
  level: guarded
  ask_only_for: []
  self_assign: []
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  auto: ${list(policy.auto)}
  ask: ${list(policy.ask)}
  deny: ${list(policy.deny)}
  ask_timeout: ${policy.ask_timeout}
capabilities:
  thinking: adaptive
  browser: false
  code_exec: true
  perception: []
  subagents: off
  workflows: off
  skill_acquisition: off
  account_request: off
  self_improvement: off
memory:
  backend: ${policy.memory === false ? 'claude-mem' : 'builtin-sqlite'}
  scopes: [tasks, lessons]
  nightly_retro: "0 3 * * *"
playbooks: []
rhythm: { heartbeat: 5m, schedule: [], watch: [] }
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: ${String(policy.maxTurns ?? 4)}
  budget_usd:
    per_task: 0.5
    per_day: 5
    per_month: 50
`;
}
