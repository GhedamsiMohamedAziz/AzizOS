import { describe, expect, it } from 'vitest';
import {
  parseAgentConfig,
  withClaudeConfigDir,
  withGitHubAccount,
  withPeerAgents,
} from './schema.js';

/** A complete, valid `agent.yaml` v2 document (every optional field populated). */
const FULL_VALID_YAML = `
version: 2
name: leo
role: senior-engineer
tier: standard
identity:
  first_name: Leo
  handle: leo
  display_name: Leo B.
  title: Senior Engineer
  bio: Builds things.
  email: leo@example.com
  avatar: ./avatars/leo.png
  timezone: Europe/Paris
  language: en
  git:
    name: Leo Bot
    signing_key: ABCDEF1234567890
  voice: ./voices/leo.mp3
persona: |
  Calm, precise, terse.
packs:
  method: [tdd]
  roles: [engineer]
  quality: [lint]
  humanize: [tone]
  local: [fr-tz]
accounts:
  slack:
    app: A012345
    bot_token: $LEO_SLACK_BOT_TOKEN
    app_token: $LEO_SLACK_APP_TOKEN
  github:
    kind: app
    app_id: "123"
    installation_id: "456"
    login: leo-bot
    private_key: $LEO_GH_PRIVATE_KEY
  claude:
    config_dir: /var/aziz/leo/claude-config
  broker:
    kind: composio
    entity: agent:leo
    apps: [gmail, calendar]
mcp:
  filesystem:
    type: stdio
    command: mcp-fs
    args: ["--root", "/workspace"]
    env:
      FS_TOKEN: $LEO_FS_TOKEN
workspace:
  repos: [github.com/org/repo]
  volume: leo-workspace
slack:
  channels: [C0123]
  allow_users: [U0123]
  listen: [mention, dm]
autonomy:
  level: guarded
  ask_only_for: [deploy]
  self_assign: [bugs]
  presence:
    active_hours: "09:00-18:00"
    max_proactive_per_hour: 3
    status_emoji: ":robot_face:"
policy:
  auto: ["Read"]
  ask: ["Bash(rm:*)"]
  deny: ["Bash(rm -rf /:*)"]
  ask_timeout: 30m
capabilities:
  thinking: adaptive
  browser: true
  code_exec: true
  perception: [images, pdf]
  subagents: dynamic
  workflows: dynamic
  skill_acquisition: ask
  account_request: ask
  self_improvement: nightly
memory:
  backend: claude-mem
  scopes: [people, tasks]
  nightly_retro: "0 3 * * *"
playbooks: [incident-response]
rhythm:
  heartbeat: 5m
  schedule:
    - cron: "0 9 * * *"
      do: standup
  watch: [github.com/org/repo]
limits:
  max_concurrent_sessions: 2
  max_turns_per_task: 50
  budget_usd:
    per_task: 1
    per_day: 10
    per_month: 100
`;

/** Minimal valid document relying on defaults for every optional block. */
const MINIMAL_VALID_YAML = `
version: 2
name: mini
role: assistant
tier: fast
identity:
  first_name: Mini
  handle: mini
  display_name: Mini
  title: Assistant
  bio: ""
  email: mini@example.com
  timezone: UTC
  language: en
  git:
    name: Mini Bot
persona: ""
workspace:
  volume: mini-workspace
autonomy:
  level: supervised
  presence:
    active_hours: "00:00-23:59"
    max_proactive_per_hour: 0
    status_emoji: ":zzz:"
policy:
  ask_timeout: 1h
capabilities:
  thinking: off
  browser: false
  code_exec: false
  subagents: off
  workflows: off
  skill_acquisition: off
  account_request: off
  self_improvement: off
memory:
  backend: claude-mem
  nightly_retro: "0 4 * * *"
limits:
  max_concurrent_sessions: 1
  max_turns_per_task: 10
  budget_usd:
    per_task: 0.5
    per_day: 5
    per_month: 50
`;

/** Replace the `version: 2` line, or remove it entirely when `line` is null. */
function withVersion(yaml: string, line: string | null): string {
  return line === null
    ? yaml.replace(/^version: 2\n/m, '')
    : yaml.replace(/^version: 2\n/m, `${line}\n`);
}

describe('parseAgentConfig', () => {
  it('parses a full valid agent.yaml v2 document', () => {
    const config = parseAgentConfig(FULL_VALID_YAML);
    expect(config.version).toBe(2);
    expect(config.name).toBe('leo');
    expect(config.accounts.slack?.bot_token).toBe('$LEO_SLACK_BOT_TOKEN');
    expect(config.mcp.filesystem?.command).toBe('mcp-fs');
  });

  it('applies defaults for optional blocks on a minimal document', () => {
    const config = parseAgentConfig(MINIMAL_VALID_YAML);
    expect(config.packs).toEqual({ method: [], roles: [], quality: [], humanize: [], local: [] });
    expect(config.accounts).toEqual({});
    expect(config.mcp).toEqual({});
    expect(config.slack).toEqual({
      channels: [],
      allow_users: [],
      listen: [],
      peer_agents: [],
      peer_exchange_limit: 6,
    });
    expect(config.playbooks).toEqual([]);
    expect(config.rhythm).toEqual({ heartbeat: '5m', schedule: [], watch: [] });
    expect(config.policy.auto).toEqual([]);
    expect(config.capabilities.perception).toEqual([]);
    expect(config.memory.scopes).toEqual([]);
    expect(config.autonomy.ask_only_for).toEqual([]);
  });

  it('defaults memory.backend to builtin-sqlite when omitted', () => {
    const yaml = MINIMAL_VALID_YAML.replace('  backend: claude-mem\n', '');
    const config = parseAgentConfig(yaml);
    expect(config.memory.backend).toBe('builtin-sqlite');
  });

  it('accepts memory.backend: builtin-sqlite explicitly', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      '  backend: claude-mem\n',
      '  backend: builtin-sqlite\n',
    );
    const config = parseAgentConfig(yaml);
    expect(config.memory.backend).toBe('builtin-sqlite');
  });

  it('rejects an unknown memory.backend value', () => {
    const yaml = MINIMAL_VALID_YAML.replace('  backend: claude-mem\n', '  backend: mem0\n');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects malformed YAML', () => {
    expect(() => parseAgentConfig('version: 2\n  bad indent: [')).toThrow();
  });

  it('rejects a missing version field', () => {
    expect(() => parseAgentConfig(withVersion(MINIMAL_VALID_YAML, null))).toThrow();
  });

  it('rejects version: 1', () => {
    expect(() => parseAgentConfig(withVersion(MINIMAL_VALID_YAML, 'version: 1'))).toThrow();
  });

  const unknownKeyCases: Array<{ name: string; yaml: string }> = [
    {
      name: 'unknown root key',
      yaml: `${MINIMAL_VALID_YAML}\nnotAField: true\n`,
    },
    {
      name: 'unknown identity key',
      yaml: MINIMAL_VALID_YAML.replace('  language: en\n', '  language: en\n  nickname: M\n'),
    },
    {
      name: 'unknown identity.git key',
      yaml: MINIMAL_VALID_YAML.replace(
        '    name: Mini Bot\n',
        '    name: Mini Bot\n    extra: x\n',
      ),
    },
    {
      name: 'unknown accounts.slack key',
      yaml: FULL_VALID_YAML.replace(
        '    app_token: $LEO_SLACK_APP_TOKEN\n',
        '    app_token: $LEO_SLACK_APP_TOKEN\n    extra_field: nope\n',
      ),
    },
    {
      name: 'unknown mcp server key',
      yaml: FULL_VALID_YAML.replace(
        '      FS_TOKEN: $LEO_FS_TOKEN\n',
        '      FS_TOKEN: $LEO_FS_TOKEN\n    timeout: 30\n',
      ),
    },
    {
      name: 'unknown autonomy.presence key',
      yaml: MINIMAL_VALID_YAML.replace(
        '    status_emoji: ":zzz:"\n',
        '    status_emoji: ":zzz:"\n    extra: 1\n',
      ),
    },
    {
      name: 'unknown policy key',
      yaml: MINIMAL_VALID_YAML.replace('  ask_timeout: 1h\n', '  ask_timeout: 1h\n  extra: []\n'),
    },
    {
      name: 'unknown capabilities key',
      yaml: MINIMAL_VALID_YAML.replace(
        '  self_improvement: off\n',
        '  self_improvement: off\n  extra: on\n',
      ),
    },
    {
      name: 'unknown limits.budget_usd key',
      yaml: MINIMAL_VALID_YAML.replace(
        '    per_month: 50\n',
        '    per_month: 50\n    per_year: 500\n',
      ),
    },
  ];

  it.each(unknownKeyCases)('rejects $name (strict fail-closed)', ({ yaml }) => {
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a literal secret in accounts.slack.bot_token', () => {
    const yaml = FULL_VALID_YAML.replace(
      'bot_token: $LEO_SLACK_BOT_TOKEN',
      'bot_token: xoxb-literal-secret',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a literal secret in accounts.github.private_key', () => {
    const yaml = FULL_VALID_YAML.replace(
      'private_key: $LEO_GH_PRIVATE_KEY',
      'private_key: -----BEGIN KEY-----',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a literal secret in an mcp server env value', () => {
    const yaml = FULL_VALID_YAML.replace(
      'FS_TOKEN: $LEO_FS_TOKEN',
      'FS_TOKEN: literal-token-value',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid rhythm.heartbeat duration', () => {
    const yaml = FULL_VALID_YAML.replace('heartbeat: 5m', 'heartbeat: 5 minutes');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid policy.ask_timeout duration', () => {
    const yaml = MINIMAL_VALID_YAML.replace('ask_timeout: 1h', 'ask_timeout: soon');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('defaults policy.ask_timeouts to an empty array when omitted', () => {
    const config = parseAgentConfig(MINIMAL_VALID_YAML);
    expect(config.policy.ask_timeouts).toEqual([]);
  });

  it('parses a well-formed policy.ask_timeouts override', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'ask_timeout: 1h',
      'ask_timeout: 1h\n  ask_timeouts:\n    - match: "Bash(gh pr merge:*)"\n      timeout: 5m',
    );
    const config = parseAgentConfig(yaml);
    expect(config.policy.ask_timeouts).toEqual([{ match: 'Bash(gh pr merge:*)', timeout: '5m' }]);
  });

  it('rejects a policy.ask_timeouts entry with an invalid timeout duration', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'ask_timeout: 1h',
      'ask_timeout: 1h\n  ask_timeouts:\n    - match: "Bash(gh pr merge:*)"\n      timeout: soon',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a policy.ask_timeouts entry missing match', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'ask_timeout: 1h',
      'ask_timeout: 1h\n  ask_timeouts:\n    - timeout: 5m',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a policy.ask_timeouts entry with an unknown key (strict)', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'ask_timeout: 1h',
      'ask_timeout: 1h\n  ask_timeouts:\n    - match: "Bash(gh pr merge:*)"\n      timeout: 5m\n      extra: yes',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid autonomy.presence.active_hours window', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'active_hours: "00:00-23:59"',
      'active_hours: "9am-6pm"',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid tier', () => {
    const yaml = MINIMAL_VALID_YAML.replace('tier: fast', 'tier: ultra');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('defaults profile to conversation when omitted (backward compatible)', () => {
    const config = parseAgentConfig(MINIMAL_VALID_YAML);
    expect(config.profile).toBe('conversation');
  });

  it('accepts an explicit profile: execution', () => {
    const yaml = MINIMAL_VALID_YAML.replace('tier: fast', 'tier: fast\nprofile: execution');
    const config = parseAgentConfig(yaml);
    expect(config.profile).toBe('execution');
  });

  it('rejects an invalid profile', () => {
    const yaml = MINIMAL_VALID_YAML.replace('tier: fast', 'tier: fast\nprofile: manager');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('leaves tier_conversation undefined when omitted (backward compatible)', () => {
    const config = parseAgentConfig(MINIMAL_VALID_YAML);
    expect(config.tier_conversation).toBeUndefined();
  });

  it('accepts an explicit tier_conversation, independent of tier', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'tier: fast',
      'tier: high\ntier_conversation: standard',
    );
    const config = parseAgentConfig(yaml);
    expect(config.tier).toBe('high');
    expect(config.tier_conversation).toBe('standard');
  });

  it('rejects an invalid tier_conversation', () => {
    const yaml = MINIMAL_VALID_YAML.replace('tier: fast', 'tier: fast\ntier_conversation: ultra');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  describe('slack.peer_agents (phase 5, volet CTO §1)', () => {
    const withPeers = (block: string): string =>
      FULL_VALID_YAML.replace('  listen: [mention, dm]', `  listen: [mention, dm]\n${block}`);

    it('parses a declared peer', () => {
      const config = parseAgentConfig(
        withPeers('  peer_agents:\n    - name: abedaziz\n      user_id: U0ABED1'),
      );
      expect(config.slack.peer_agents).toEqual([{ name: 'abedaziz', user_id: 'U0ABED1' }]);
    });

    it('defaults to an empty list, so every existing agent.yaml parses unchanged', () => {
      expect(parseAgentConfig(FULL_VALID_YAML).slack.peer_agents).toEqual([]);
      expect(parseAgentConfig(FULL_VALID_YAML).slack.peer_exchange_limit).toBe(6);
    });

    it('rejects a peer whose name is not a valid agent name', () => {
      expect(() =>
        parseAgentConfig(
          withPeers('  peer_agents:\n    - name: Abed Aziz\n      user_id: U0ABED1'),
        ),
      ).toThrow();
    });

    it('rejects a user_id that is not a Slack user id', () => {
      // A channel id (`C…`) or a bot id (`B…`) in that field would silently
      // never match anyone, which is the worst possible failure for a rule
      // whose whole job is to compare ids.
      expect(() =>
        parseAgentConfig(withPeers('  peer_agents:\n    - name: abedaziz\n      user_id: C0ABED1')),
      ).toThrow();
      expect(() =>
        parseAgentConfig(withPeers('  peer_agents:\n    - name: abedaziz\n      user_id: u0abed1')),
      ).toThrow();
    });

    it('rejects an unknown key inside a peer entry (strict, like every block)', () => {
      expect(() =>
        parseAgentConfig(
          withPeers('  peer_agents:\n    - name: abedaziz\n      user_id: U0ABED1\n      role: pm'),
        ),
      ).toThrow();
    });

    it('accepts an explicit peer_exchange_limit and rejects a non-positive one', () => {
      expect(
        parseAgentConfig(withPeers('  peer_exchange_limit: 3')).slack.peer_exchange_limit,
      ).toBe(3);
      expect(() => parseAgentConfig(withPeers('  peer_exchange_limit: 0'))).toThrow();
      expect(() => parseAgentConfig(withPeers('  peer_exchange_limit: 2.5'))).toThrow();
    });
  });

  it('rejects an invalid identity.email', () => {
    const yaml = MINIMAL_VALID_YAML.replace('email: mini@example.com', 'email: not-an-email');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid autonomy.level', () => {
    const yaml = MINIMAL_VALID_YAML.replace('level: supervised', 'level: godmode');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid capabilities.thinking value', () => {
    const yaml = MINIMAL_VALID_YAML.replace('thinking: off', 'thinking: always');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects an invalid mcp server type', () => {
    const yaml = FULL_VALID_YAML.replace('type: stdio', 'type: http');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a negative autonomy.presence.max_proactive_per_hour', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'max_proactive_per_hour: 0',
      'max_proactive_per_hour: -1',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a non-positive limits.budget_usd.per_task', () => {
    const yaml = MINIMAL_VALID_YAML.replace('per_task: 0.5', 'per_task: 0');
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('rejects a missing required field (workspace.volume)', () => {
    const yaml = MINIMAL_VALID_YAML.replace(
      'workspace:\n  volume: mini-workspace\n',
      'workspace: {}\n',
    );
    expect(() => parseAgentConfig(yaml)).toThrow();
  });

  it('produces an aggregated, readable error message with multiple issues', () => {
    const yaml = withVersion(MINIMAL_VALID_YAML, 'version: 1').replace('tier: fast', 'tier: ultra');
    try {
      parseAgentConfig(yaml);
      expect.unreachable('expected parseAgentConfig to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('Invalid agent.yaml');
      expect(message).toContain('version');
      expect(message).toContain('tier');
    }
  });
});

describe('withClaudeConfigDir', () => {
  it('adds accounts.claude to a document that has no accounts block at all', () => {
    const updated = withClaudeConfigDir(MINIMAL_VALID_YAML, '/agents/mini/claude-config');
    expect(parseAgentConfig(updated).accounts.claude?.config_dir).toBe(
      '/agents/mini/claude-config',
    );
  });

  it('replaces an existing config_dir and leaves the other accounts alone', () => {
    const once = withClaudeConfigDir(FULL_VALID_YAML, '/first');
    const twice = withClaudeConfigDir(once, '/second');
    const config = parseAgentConfig(twice);
    expect(config.accounts.claude?.config_dir).toBe('/second');
    expect(config.accounts.slack?.app).toBe('A012345');
    expect(config.accounts.github?.kind).toBe('app');
  });

  it('preserves the comments of the document it edits', () => {
    const commented = `# garde-moi\n${MINIMAL_VALID_YAML}`;
    expect(withClaudeConfigDir(commented, '/agents/mini/cc')).toContain('# garde-moi');
  });

  it('refuses to produce a document the schema would reject', () => {
    // An empty config_dir violates `z.string().min(1)`, so the result is
    // never handed back to a caller that would write it to disk.
    expect(() => withClaudeConfigDir(MINIMAL_VALID_YAML, '')).toThrow(/Invalid agent.yaml/u);
  });

  it('rejects input that is not YAML at all', () => {
    expect(() => withClaudeConfigDir('a:\n- b\n  c: d\n', '/x')).toThrow(/Failed to parse/u);
  });
});

describe('withGitHubAccount', () => {
  it('adds a GitHub App identity to a document with no accounts block', () => {
    const updated = withGitHubAccount(MINIMAL_VALID_YAML, {
      kind: 'app',
      appId: '1234',
      installationId: '5678',
    });
    const github = parseAgentConfig(updated).accounts.github;
    expect(github?.kind).toBe('app');
    expect(github?.app_id).toBe('1234');
    expect(github?.installation_id).toBe('5678');
  });

  it('never writes a secret: only the public coordinates land in the document', () => {
    const updated = withGitHubAccount(MINIMAL_VALID_YAML, {
      kind: 'app',
      appId: '1234',
      installationId: '5678',
    });
    expect(updated).not.toContain('PRIVATE KEY');
    expect(parseAgentConfig(updated).accounts.github?.private_key).toBeUndefined();
  });

  it('drops stale App coordinates when switching to a PAT', () => {
    const updated = withGitHubAccount(FULL_VALID_YAML, { kind: 'pat' });
    const github = parseAgentConfig(updated).accounts.github;
    expect(github?.kind).toBe('pat');
    expect(github?.app_id).toBeUndefined();
    expect(github?.installation_id).toBeUndefined();
    // The other accounts are untouched.
    expect(parseAgentConfig(updated).accounts.claude?.config_dir).toBe(
      '/var/aziz/leo/claude-config',
    );
  });

  it('preserves the comments of the document it edits', () => {
    const commented = `# garde-moi\n${MINIMAL_VALID_YAML}`;
    expect(withGitHubAccount(commented, { kind: 'pat' })).toContain('# garde-moi');
  });

  it('refuses to produce a document the schema would reject', () => {
    expect(() =>
      withGitHubAccount(MINIMAL_VALID_YAML, { kind: 'app', appId: '', installationId: '5678' }),
    ).toThrow(/Invalid agent.yaml/u);
  });

  it('rejects input that is not YAML at all', () => {
    expect(() => withGitHubAccount('a:\n- b\n  c: d\n', { kind: 'pat' })).toThrow(
      /Failed to parse/u,
    );
  });
});

describe('withPeerAgents', () => {
  it('adds peers to a document with an empty slack.peer_agents list', () => {
    const updated = withPeerAgents(MINIMAL_VALID_YAML, [{ name: 'robin', user_id: 'U0ROBIN123' }]);
    expect(parseAgentConfig(updated).slack.peer_agents).toEqual([
      { name: 'robin', user_id: 'U0ROBIN123' },
    ]);
  });

  it('replaces the whole list rather than merging', () => {
    const once = withPeerAgents(MINIMAL_VALID_YAML, [{ name: 'robin', user_id: 'U0ROBIN123' }]);
    const twice = withPeerAgents(once, [{ name: 'casey', user_id: 'U0CASEY456' }]);
    expect(parseAgentConfig(twice).slack.peer_agents).toEqual([
      { name: 'casey', user_id: 'U0CASEY456' },
    ]);
  });

  it('an empty peer list clears slack.peer_agents', () => {
    const once = withPeerAgents(MINIMAL_VALID_YAML, [{ name: 'robin', user_id: 'U0ROBIN123' }]);
    const cleared = withPeerAgents(once, []);
    expect(parseAgentConfig(cleared).slack.peer_agents).toEqual([]);
  });

  it('preserves the comments of the document it edits', () => {
    const commented = `# garde-moi\n${MINIMAL_VALID_YAML}`;
    expect(withPeerAgents(commented, [{ name: 'robin', user_id: 'U0ROBIN123' }])).toContain(
      '# garde-moi',
    );
  });

  it('refuses to produce a document the schema would reject', () => {
    expect(() =>
      withPeerAgents(MINIMAL_VALID_YAML, [{ name: 'Not A Valid Name', user_id: 'U0ROBIN123' }]),
    ).toThrow(/Invalid agent.yaml/u);
  });

  it('rejects input that is not YAML at all', () => {
    expect(() => withPeerAgents('a:\n- b\n  c: d\n', [])).toThrow(/Failed to parse/u);
  });
});
