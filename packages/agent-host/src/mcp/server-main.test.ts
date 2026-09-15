/**
 * Real end-to-end integration test: spawns the actual built MCP server
 * (dist/mcp/server-main.js) as a child process, backed by a real Unix
 * domain socket host stub (net.createServer) -- no mocks anywhere. Talks to
 * the server over real stdio using the MCP SDK's client.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { HostRequest, HostResponse } from '../protocol.js';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const serverEntry = join(packageRoot, 'dist', 'mcp', 'server-main.js');

const TOKEN = 'integration-test-token';

/**
 * The MCP SDK's `callTool()` return type resolves to an under-constrained
 * `{}` for `content` under this repo's TS config, so pull out the one text
 * block we care about through an explicit, narrow local type instead of
 * indexing an effectively-`any` value.
 */
interface TextContentResult {
  content: Array<{ type: string; text: string }>;
}

function firstTextBlockText(result: unknown): string {
  const { content } = result as TextContentResult;
  const first = content[0];
  if (!first || first.type !== 'text') {
    throw new Error('expected a text content block');
  }
  return first.text;
}

beforeAll(() => {
  if (!existsSync(serverEntry)) {
    execFileSync('pnpm', ['--filter', '@aziz/agent-host...', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }
  if (!existsSync(serverEntry)) {
    throw new Error(`expected build output at ${serverEntry}`);
  }
}, 120_000);

/** A real Unix domain socket "host" stub that answers frames deterministically. */
function startHostSocket(
  socketPath: string,
  respond: (frame: HostRequest & { token: string }) => HostResponse,
): Server {
  const server = createServer((socket: Socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim().length > 0) {
          const frame = JSON.parse(line) as HostRequest & { token: string };
          const response = respond(frame);
          socket.write(`${JSON.stringify(response)}\n`);
        }
        idx = buffer.indexOf('\n');
      }
    });
  });
  server.listen(socketPath);
  return server;
}

describe('aziz MCP server (real process, real socket)', () => {
  let dir: string;
  let socketPath: string;
  let server: Server | undefined;
  let client: Client | undefined;
  let transport: StdioClientTransport | undefined;

  beforeEach(() => {
    // Unix domain socket paths are capped at ~104 bytes on macOS: keep the
    // temp dir short (os.tmpdir() alone can already be long).
    dir = mkdtempSync(join('/tmp', 'az-'));
    socketPath = join(dir, 'h.sock');
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    transport = undefined;
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  async function connectClient(env: Record<string, string>): Promise<Client> {
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...getDefaultEnvironment(), ...env },
    });
    const c = new Client({ name: 'aziz-test-client', version: '0.0.1' });
    await c.connect(transport);
    client = c;
    return c;
  }

  it('lists the nine expected tools and relays slack_reply through the real socket', async () => {
    const receivedFrames: Array<HostRequest & { token: string }> = [];
    server = startHostSocket(socketPath, (frame) => {
      receivedFrames.push(frame);
      return { id: frame.id, ok: true, result: { posted: true } };
    });

    const c = await connectClient({
      AZIZ_HOST_SOCKET: socketPath,
      AZIZ_HOST_TOKEN: TOKEN,
    });

    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'approve',
      // Phase 9: the mail channel's outbound act lives in the SAME namespace
      // as `slack_reply` — both are "the agent speaking on a channel it owns",
      // and both are gated host-side, not here.
      'mail_send',
      // Mémoire v2: the memory tools are read/write/delete on the SAME
      // memory, so they share `memory_note`'s namespace and its reasoning.
      'memory_forget',
      'memory_note',
      'memory_recall',
      'slack_react',
      'slack_reply',
      'slack_status',
      // Workflows lot 3: the agent's answer to a workflow question. Same
      // namespace, same reasoning — the agent speaking back on a channel the
      // host owns, with nothing but its own state directory touched.
      'workflow_reply',
    ]);

    const result = await c.callTool({
      name: 'slack_reply',
      arguments: { channelId: 'C123', text: 'hello from the test' },
    });

    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0]?.kind).toBe('slack_reply');
    expect(receivedFrames[0]?.token).toBe(TOKEN);

    expect(JSON.parse(firstTextBlockText(result))).toEqual({ posted: true });
  }, 30_000);

  it('fails closed: with no host socket present, approve returns behavior:deny', async () => {
    // Deliberately do NOT start a host socket server: the client must reject
    // and the tool must translate that into an explicit deny.
    const c = await connectClient({
      AZIZ_HOST_SOCKET: join(dir, 'no-such-host.sock'),
      AZIZ_HOST_TOKEN: TOKEN,
    });

    const result = await c.callTool({
      name: 'approve',
      // The CLI's real argument shape (tool_name/input/tool_use_id).
      arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' }, tool_use_id: 'toolu_1' },
    });

    const payload = JSON.parse(firstTextBlockText(result)) as {
      behavior: string;
      message?: string;
    };
    expect(payload.behavior).toBe('deny');
    expect(typeof payload.message).toBe('string');
  }, 30_000);

  it('approves through the real socket when the host allows', async () => {
    server = startHostSocket(socketPath, (frame) => {
      if (frame.kind === 'approve') {
        return { id: frame.id, ok: true, result: { behavior: 'allow' } };
      }
      return { id: frame.id, ok: false, error: 'unexpected frame' };
    });

    const c = await connectClient({
      AZIZ_HOST_SOCKET: socketPath,
      AZIZ_HOST_TOKEN: TOKEN,
    });

    const result = await c.callTool({
      name: 'approve',
      arguments: { tool_name: 'Bash', input: { command: 'echo hi' }, tool_use_id: 'toolu_2' },
    });

    expect(JSON.parse(firstTextBlockText(result))).toEqual({ behavior: 'allow' });
  }, 30_000);
});
