/**
 * MCP stdio server ("azizco") — the agent's write access to the company OS
 * (phase 3, lot D; revision 2 §1).
 *
 * A SEPARATE executable from `server-main.ts` ("aziz"), and separate on
 * purpose. The `aziz` namespace is auto-allowed by the generated CLI settings
 * because it carries the approval bridge itself (`mcp__aziz__approve`): making
 * it subject to approval would deadlock every run. The tools here mutate the
 * company — a task's status is a governance fact — so they must NOT inherit
 * that exemption. `mcp__azizco__*` is deliberately absent from
 * `claude-settings.ts`'s allowlist and follows the agent's ordinary policy
 * (template: `mcp__azizco__task_update` in `auto`, everything else in `ask`).
 *
 * Two tools, both plain relays over the host socket (see protocol.ts — the
 * `task_update` / `task_note` frame kinds are a documented extension of the
 * phase-1 contract):
 *
 * - `task_update` — move one of the agent's own tasks through its lifecycle.
 * - `task_note`   — append a note to one of the agent's own tasks.
 *
 * This server performs NO authorization of its own. The host relays both to
 * `Company` with an `{ kind: 'agent' }` actor, and `Company`'s access control
 * is what decides: an agent may only touch tasks assigned to it, and every
 * refusal is journaled as `company.access.denied` (revision 2 §2). Config
 * revision and rollback are deliberately not exposed here at all — an agent
 * never revises its own configuration.
 */

import { fileURLToPath } from 'node:url';

import { createOplog } from '@aziz/core';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { HostClient } from './socket-client.js';

/** Task lifecycle states, mirroring `TaskStatus` in @aziz/company. */
const TASK_STATUS = ['backlog', 'ready', 'in_progress', 'review', 'done', 'blocked'] as const;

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

export function buildCompanyHostClientFromEnv(): HostClient {
  return new HostClient({
    socketPath: requiredEnv('AZIZ_HOST_SOCKET'),
    token: requiredEnv('AZIZ_HOST_TOKEN'),
  });
}

export function buildCompanyServer(host: HostClient): McpServer {
  const server = new McpServer({ name: 'azizco', version: '0.0.1' });

  server.registerTool(
    'task_update',
    {
      description:
        'Update the status of a company task assigned to you (backlog|ready|in_progress|review|done|blocked), optionally with a note. You may only update your own tasks.',
      inputSchema: {
        taskId: z.string(),
        status: z.enum(TASK_STATUS),
        note: z.string().optional(),
      },
    },
    async ({ taskId, status, note }) => {
      // An error from the host (unknown task, forbidden transition, task
      // assigned to someone else) is surfaced to the model as a tool error
      // rather than swallowed: it must see that the mutation did not happen.
      const result = await host.send({ kind: 'task_update', taskId, status, note });
      return textResult(result);
    },
  );

  server.registerTool(
    'task_note',
    {
      description:
        'Append a note to a company task assigned to you. You may only annotate your own tasks.',
      inputSchema: {
        taskId: z.string(),
        note: z.string(),
      },
    },
    async ({ taskId, note }) => {
      const result = await host.send({ kind: 'task_note', taskId, note });
      return textResult(result);
    },
  );

  return server;
}

async function main(): Promise<void> {
  const host = buildCompanyHostClientFromEnv();
  const server = buildCompanyServer(host);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    createOplog('azizco-mcp-server').fatal(message);
    process.exit(1);
  });
}
