/**
 * Minimal, real agent scaffolding for the eval runner's ephemeral mode.
 *
 * This deliberately does NOT import `@aziz/agent-host`'s `test/fixtures.ts`
 * (test scaffolding of another package, and outside its published surface).
 * It recreates only what `runSuite` needs — a real on-disk agent directory,
 * a real age vault, a real hash-chained journal — following the exact same
 * pattern (see that file's `makeAgent`). No mocks anywhere: this builds the
 * same shape of thing `aziz agent create` would, just under a tmpdir.
 */

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { AgentRuntimeOptions } from '@aziz/agent-host';
import { AgeFileVault, FileEventJournal, parseAgentConfig, type InboundMessage } from '@aziz/core';

const require = createRequire(import.meta.url);

/** Root of the installed `@aziz/agent-host` package, resolved via node module resolution. */
function agentHostRoot(): string {
  return dirname(require.resolve('@aziz/agent-host/package.json'));
}

/** The built MCP server the runtime spawns inside every claude session. */
export function mcpServerEntry(): string {
  return join(agentHostRoot(), 'dist', 'mcp', 'server-main.js');
}

/** The built `azizco` MCP server (unused by evals — no `Company` — but the runtime still wants a path). */
export function companyMcpServerEntry(): string {
  return join(agentHostRoot(), 'dist', 'mcp', 'company-server-main.js');
}

/** Throws with a clear message when `@aziz/agent-host` has not been built yet. */
export function assertAgentHostBuilt(): void {
  const entry = mcpServerEntry();
  if (!existsSync(entry)) {
    throw new Error(
      `@aziz/agent-host n'est pas construit (${entry} absent) ; lancez "pnpm --filter @aziz/agent-host build"`,
    );
  }
}

/** A ready-to-run, ephemeral agent: real directory, real vault, real journal, chat mode. */
export async function buildEphemeralAgent(
  agentYaml: string,
  voiceMd = 'Ton direct, phrases courtes, pas de titres Markdown, jamais "En tant qu\'IA".\n',
  workDir?: string,
): Promise<{
  dir: string;
  journal: FileEventJournal;
  options: AgentRuntimeOptions;
}> {
  assertAgentHostBuilt();
  const dir = workDir ?? (await mkdtemp(join(tmpdir(), 'aziz-eval-')));
  const stateDir = join(dir, 'state');
  const workspace = join(dir, 'workspace');
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(workspace, { recursive: true, mode: 0o700 });

  await writeFile(join(dir, 'agent.yaml'), agentYaml, 'utf8');
  await writeFile(join(dir, 'voice.md'), voiceMd, 'utf8');

  const { identity } = await AgeFileVault.generateIdentity();
  const vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
  const journal = FileEventJournal.create({
    filePath: join(stateDir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });

  return {
    dir,
    journal,
    options: {
      config: parseAgentConfig(agentYaml),
      stateDir,
      vault,
      journal,
      channel: null,
      configDir: '',
      workspaceCwd: workspace,
      voicePath: join(dir, 'voice.md'),
      mcpServerEntry: mcpServerEntry(),
      companyMcpServerEntry: companyMcpServerEntry(),
      company: null,
      print: () => undefined,
    },
  };
}

let counter = 0;

/** One inbound DM addressed to the agent in its local (chat-mode) thread. */
export function inboundDm(text: string, threadId: string): InboundMessage {
  counter += 1;
  return {
    channelId: 'local',
    threadId,
    messageId: `eval-${String(counter)}-${randomBytes(4).toString('hex')}`,
    userId: 'local',
    text,
    kind: 'dm',
  };
}
