/**
 * Where `process.env` may be read (`ARCHITECTURE.md` [R-19]).
 *
 * Configuration enters at the composition roots -- the `main.ts` of a
 * process, the home resolver, the MCP servers reading the variables the host
 * injected for them -- and travels as parameters from there. A module deeper
 * down that reaches for the environment is untestable without mutating the
 * test process and, worse, inherits whatever a `.zshrc` or a systemd unit
 * left behind (threat model H7 was exactly that, for `AZIZ_HOME`).
 *
 * The list is an allowlist of FILES, checked in both directions: an unlisted
 * file that mentions `process.env` fails, and a listed file that no longer
 * does fails too, so the list cannot rot.
 */

import { describe, expect, it } from 'vitest';

import { codeLines, listSourceFiles } from './helpers.js';

const ENV_READERS: readonly string[] = [
  // Process shells and their config readers.
  'packages/agent-host/src/main.ts',
  'packages/agent-host/src/host-config.ts',
  'packages/azizd/src/main.ts',
  'packages/fleet/src/home.ts',
  // The MCP servers are spawned by the `claude` CLI with the variables the
  // host built for them (`mcpServerEnv`): the environment IS their argv.
  'packages/agent-host/src/mcp/company-server-main.ts',
  'packages/agent-host/src/mcp/server-main.ts',
  'packages/agent-host/src/mcp/skills-server-main.ts',
  // Spawners: they pass a filtered environment to a child, they do not
  // configure themselves from it.
  'packages/agent-host/src/claude-cli-backend.ts',
  'packages/agent-host/src/claude-settings.ts',
  'packages/agent-host/src/github-identity.ts',
  'packages/agent-host/src/token-broker.ts',
  'packages/azizd/src/backend.ts',
  'packages/azizd/src/container-backend.ts',
  'packages/azizd/src/docker-client.ts',
  'packages/cli/src/commands/chat.ts',
  'packages/cli/src/commands/deploy.ts',
  'packages/cli/src/commands/watch-control.ts',
  'packages/cli/src/workflows/ports.ts',
  // `$USER` as the CLI principal's label -- the operator's OS account.
  'packages/cli/src/commands/approvals.ts',
  'packages/fleet/src/company-store.ts',
  // Where the built React bundle lives (`AZIZ_DASHBOARD_UI_DIST`).
  'packages/web/src/dashboard-bundle.ts',
];

const ENV_REF = /\bprocess\.env\b/;

describe('process.env readers [R-19]', () => {
  it('matches the allowlist exactly', async () => {
    const allowed = new Set(ENV_READERS);
    const seen = new Set<string>();
    const unexpected: string[] = [];
    for (const file of await listSourceFiles()) {
      if (file.isTest) continue;
      if (!codeLines(file.text).some((line) => ENV_REF.test(line))) continue;
      seen.add(file.relPath);
      if (!allowed.has(file.relPath)) {
        unexpected.push(
          `${file.relPath}: reads process.env outside a composition root; take the value as a parameter`,
        );
      }
    }
    expect(unexpected).toEqual([]);
    expect(
      [...allowed].filter((path) => !seen.has(path)),
      'stale allowlist entries',
    ).toEqual([]);
  });
});
