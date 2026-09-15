/**
 * MCP stdio server ("azizsk") — the agent's request to acquire a capability
 * (phase 4, revision 2 §1/§2).
 *
 * A SEPARATE executable from `server-main.ts` ("aziz") and
 * `company-server-main.ts` ("azizco"), for the reason the split exists at all:
 * a server name is what a permission pattern can address. `mcp__aziz__*` is
 * auto-allowed because it carries the approval bridge; making acquisition part
 * of that namespace would make installing a third-party skill as unremarkable
 * as answering a prompt. `mcp__azizsk__*` is deliberately absent from
 * `claude-settings.ts`'s allowlist, so it falls through to the agent's ordinary
 * policy — which, with no rule matching, defaults to `ask`.
 *
 * Two tools, and both are requests, not actions:
 *
 * - `skill_acquire {need, source?}` — relayed over the host socket. Everything
 *   that matters happens HOST-side (`skills/acquirer.ts`): catalogue
 *   resolution, the pinned clone, the scan, the human approval, the allowlisted
 *   copy into a host-built plugin, the lock file and the journal. This process
 *   validates the frame's shape and nothing else.
 * - `account_request {app}` — the same shape of act, for a third-party
 *   account (phase 4, decision 3). The host journals it, asks a human, and
 *   answers with the human-facing instructions (`aziz connect <app>`) and the
 *   vault's current state. No OAuth, no token, ever, in either direction.
 *
 * The model cannot name a repository of its own: `source` may only *select* an
 * entry of the curated catalogue, and the host refuses anything else.
 *
 * A skill acquired during a turn is on disk but NOT in the running session:
 * the CLI resolves `--plugin-dir` at spawn. The tool's answer says so
 * explicitly, so the model reports the acquisition instead of hallucinating a
 * capability it does not have until the next turn.
 */

import { fileURLToPath } from 'node:url';

import { createOplog } from '@aziz/core';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { HostClient } from './socket-client.js';

function textResult(payload: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`missing required env var ${name}`);
  }
  return value;
}

export function buildSkillsHostClientFromEnv(): HostClient {
  // Acquisition can wait on a human approval, so this client must outlive the
  // host's ask timeout exactly as the `aziz` one does.
  const timeoutRaw = process.env.AZIZ_APPROVE_TIMEOUT_MS;
  const approveTimeoutMs =
    timeoutRaw !== undefined && timeoutRaw.length > 0 ? Number(timeoutRaw) : undefined;
  return new HostClient({
    socketPath: requiredEnv('AZIZ_HOST_SOCKET'),
    token: requiredEnv('AZIZ_HOST_TOKEN'),
    ...(approveTimeoutMs !== undefined ? { approveTimeoutMs } : {}),
  });
}

export function buildSkillsServer(host: HostClient): McpServer {
  const server = new McpServer({ name: 'azizsk', version: '0.0.1' });

  server.registerTool(
    'skill_acquire',
    {
      description:
        'Ask the host to acquire a skill you are missing, described in plain words ' +
        '(e.g. "humanize my writing") or by its exact catalogue name. The host resolves it ' +
        'against a curated, commit-pinned catalogue, scans the source, may ask a human, and ' +
        'installs it as a plugin it builds itself. You cannot name an arbitrary repository: ' +
        '"source" only selects a catalogue entry. An acquired skill becomes usable on your ' +
        'NEXT turn, not the current one.',
      inputSchema: {
        need: z.string(),
        source: z.string().optional(),
      },
    },
    async ({ need, source }) => {
      // A host error (off-catalogue need, refused approval, refused copy) is
      // surfaced to the model as a tool error rather than swallowed: it must
      // see that nothing was installed.
      const result = await host.send({ kind: 'skill_acquire', need, source });
      return textResult(result);
    },
  );

  server.registerTool(
    'account_request',
    {
      description:
        'Ask the host for an account on a third-party app you need (e.g. "linear"). There is ' +
        'no automated OAuth: the host asks a human, and the answer tells you what the human ' +
        'must run (`aziz connect <app>`) plus which accounts are already connected. This tool ' +
        'never returns a token, and calling it does not connect anything by itself.',
      inputSchema: {
        app: z.string(),
      },
    },
    async ({ app }) => {
      // As with `skill_acquire`: a refusal (capability off, invalid name,
      // denied or expired approval) surfaces as a tool error, so the model
      // cannot mistake it for a connected account.
      const result = await host.send({ kind: 'account_request', app });
      return textResult(result);
    },
  );

  return server;
}

async function main(): Promise<void> {
  const host = buildSkillsHostClientFromEnv();
  const server = buildSkillsServer(host);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    createOplog('azizsk-mcp-server').fatal(message);
    process.exit(1);
  });
}
