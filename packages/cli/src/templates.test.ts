import { REQUIRED_BIO_DISCLOSURE } from '@aziz/agent-host';
import { parseAgentConfig } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import {
  ROLE_TEMPLATE_IDS,
  renderAgentYaml,
  renderRoleTemplate,
  renderSlackManifest,
  renderVoiceMd,
} from './templates.js';

describe('renderAgentYaml', () => {
  const params = {
    name: 'leo',
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: 'leo',
    title: 'Senior Engineer',
    email: 'leo@example.com',
    timezone: 'Europe/Paris',
    gitName: 'Leo (AZIZ)',
  };

  it('produces a document that parseAgentConfig accepts (the real schema, not a copy)', () => {
    const yamlText = renderAgentYaml(params);
    const config = parseAgentConfig(yamlText);

    expect(config.version).toBe(2);
    expect(config.name).toBe('leo');
    expect(config.role).toBe('senior-engineer');
    expect(config.identity.first_name).toBe('Leo');
    expect(config.identity.email).toBe('leo@example.com');
    expect(config.identity.bio).toContain('Agent IA');
    expect(config.identity.bio).toContain('powered by Claude');
    expect(config.workspace.volume).toBe('leo-workspace');
  });

  it('auto-allows Task for an engineer (phase-3 decision 9)', () => {
    const config = parseAgentConfig(renderAgentYaml(params));
    // A subagent inherits this very policy, so delegating cannot widen
    // anything; asking on every exploration is pure approval fatigue.
    expect(config.policy.auto).toContain('Task');
    // ...and it did not quietly widen anything else.
    expect(config.policy.ask).toContain('Bash(*)');
    expect(config.policy.auto).not.toContain('Bash(*)');
    expect(config.policy.auto).not.toContain('Write');
    expect(config.policy.auto).not.toContain('Edit');
  });

  it('declares only self_assign sources the autonomy loop understands', () => {
    const config = parseAgentConfig(renderAgentYaml(params));
    for (const token of config.autonomy.self_assign) {
      expect([
        'company:tasks:assigned',
        'github:issues:assigned',
        'github:check_run.failed:own_prs',
      ]).toContain(token);
    }
  });

  it('defaults memory.backend to builtin-sqlite (zero dependency)', () => {
    const config = parseAgentConfig(renderAgentYaml(params));
    expect(config.memory.backend).toBe('builtin-sqlite');
  });

  it('omits accounts.claude by default, and says in the YAML that this means "inherited login"', () => {
    const yamlText = renderAgentYaml(params);
    const config = parseAgentConfig(yamlText);

    // No config_dir at all: the host resolves this to '' and leaves
    // CLAUDE_CONFIG_DIR unset, i.e. the user's own subscription login. A
    // template pointing at a never-authenticated directory would make every
    // brand-new agent answer "Not logged in".
    expect(config.accounts.claude).toBeUndefined();
    expect(yamlText).toContain('accounts.claude est volontairement absent');
    expect(yamlText).toContain('aziz connect claude');
  });

  it('emits accounts.claude when an explicit config dir is requested', () => {
    const configDir = '/home/x/.aziz/agents/leo/claude-config';
    const config = parseAgentConfig(renderAgentYaml({ ...params, configDir }));
    expect(config.accounts.claude?.config_dir).toBe(configDir);
  });

  it('escapes values that contain special YAML characters', () => {
    const yamlText = renderAgentYaml({
      ...params,
      displayName: 'Le "Bot": Leo, v2',
      title: 'Eng: Backend & Infra',
    });
    const config = parseAgentConfig(yamlText);
    expect(config.identity.display_name).toBe('Le "Bot": Leo, v2');
    expect(config.identity.title).toBe('Eng: Backend & Infra');
  });

  it('defaults language to fr when not provided', () => {
    const config = parseAgentConfig(renderAgentYaml(params));
    expect(config.identity.language).toBe('fr');
  });

  it('honors an explicit language override', () => {
    const config = parseAgentConfig(renderAgentYaml({ ...params, language: 'en' }));
    expect(config.identity.language).toBe('en');
  });
});

describe('renderVoiceMd', () => {
  it('includes the voice rules required by the phase 1 spec', () => {
    const doc = renderVoiceMd({ firstName: 'Leo', displayName: 'Leo', role: 'senior-engineer' });

    expect(doc).toContain('Leo');
    expect(doc).not.toMatch(/^#+\s/m);
    expect(doc.toLowerCase()).toContain("en tant qu'ia");
    expect(doc).toContain('Agent IA · powered by Claude');
  });
});

describe('renderSlackManifest', () => {
  it('renders the real manifest from buildSlackManifest (canonical scopes, not a hand copy)', () => {
    const manifest = renderSlackManifest({
      displayName: 'Leo',
      handle: 'leo',
      bio: `Agent AZIZ -- senior-engineer. ${REQUIRED_BIO_DISCLOSURE}`,
    });

    expect(manifest).toContain('socket_mode_enabled: true');
    expect(manifest).toContain('display_information:');
    expect(manifest).toContain('bot_user:');
    expect(manifest).toContain('chat:write');
    // The bug this replaces: these three scopes were missing from the
    // hand-copied list.
    expect(manifest).toContain('reactions:read');
    expect(manifest).toContain('im:read');
    expect(manifest).toContain('users.profile:write');
    expect(manifest).toContain('_metadata:');
  });

  it('refuses a bio that does not disclose the agent is AI (same guarantee as the host)', () => {
    expect(() =>
      renderSlackManifest({ displayName: 'Leo', handle: 'leo', bio: 'Just a helpful colleague.' }),
    ).toThrow(/must disclose/);
  });
});

describe('renderRoleTemplate', () => {
  const values = {
    name: 'jamie',
    role: 'Ingenieur logiciel',
    firstName: 'Jamie',
    displayName: 'Jamie',
    handle: 'jamie',
    title: 'Ingenieur logiciel',
    email: 'jamie@example.com',
    timezone: 'Europe/Paris',
    gitName: 'Jamie (AZIZ)',
    language: 'fr',
    volume: 'jamie-workspace',
    bio: 'Agent IA · powered by Claude',
  };

  for (const id of ROLE_TEMPLATE_IDS) {
    it(`renders a valid agent.yaml for template "${id}"`, async () => {
      const { agentYaml, voiceMd } = await renderRoleTemplate(id, values);
      const config = parseAgentConfig(agentYaml);
      expect(config.name).toBe('jamie');
      expect(config.identity.email).toBe('jamie@example.com');
      expect(voiceMd).toContain('Jamie');
      expect(voiceMd).not.toMatch(/^#+\s/m);
    });
  }

  it('marks engineer and problem-solver as execution profile', async () => {
    for (const id of ['engineer', 'problem-solver'] as const) {
      const { agentYaml } = await renderRoleTemplate(id, values);
      const config = parseAgentConfig(agentYaml);
      expect(config.profile).toBe('execution');
      expect(config.limits.max_turns_per_task).toBe(80);
      expect(config.limits.budget_usd.per_task).toBe(4);
      expect(config.limits.budget_usd.per_day).toBe(15);
      expect(config.policy.auto).toContain('Skill');
      expect(config.policy.deny).toContain('Bash(git push origin main*)');
      expect(config.policy.deny).toContain('Bash(gh pr merge*)');
    }
  });

  it('marks pm and support as conversation profile', async () => {
    for (const id of ['pm', 'support'] as const) {
      const { agentYaml } = await renderRoleTemplate(id, values);
      const config = parseAgentConfig(agentYaml);
      expect(config.profile).toBe('conversation');
      expect(config.limits.max_turns_per_task).toBe(30);
      expect(config.limits.budget_usd.per_task).toBe(1);
      expect(config.policy.auto).not.toContain('Bash(*)');
      expect(config.policy.ask).toContain('Bash(*)');
      expect(config.policy.ask).toContain('Write');
    }
  });

  it('bakes the real Abedaziz persona into problem-solver (first principles, research-level AI/math)', async () => {
    const { agentYaml } = await renderRoleTemplate('problem-solver', values);
    const config = parseAgentConfig(agentYaml);
    expect(config.persona).toContain('premiers principes');
    expect(config.persona).toContain('niveau recherche');
    expect(config.persona).toContain('fondateur');
  });
});
