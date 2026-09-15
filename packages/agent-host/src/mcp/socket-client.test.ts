import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { HostRequest, HostResponse } from '../protocol.js';
import { HostClient } from './socket-client.js';

const TOKEN = 'test-token-123';

/** A real Unix domain socket server standing in for the host, per-frame. */
function startHostSocket(
  socketPath: string,
  onFrame: (frame: HostRequest & { token: string }, socket: Socket) => void,
): Server {
  const server = createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line.trim().length > 0) {
          onFrame(JSON.parse(line) as HostRequest & { token: string }, socket);
        }
        idx = buffer.indexOf('\n');
      }
    });
  });
  server.listen(socketPath);
  return server;
}

function writeResponse(socket: Socket, response: HostResponse): void {
  socket.write(`${JSON.stringify(response)}\n`);
}

describe('HostClient', () => {
  let dir: string;
  let socketPath: string;
  let server: Server | undefined;

  beforeEach(() => {
    // Unix domain socket paths are capped at ~104 bytes on macOS: keep the
    // temp dir and file name short (os.tmpdir() alone can already be long).
    dir = mkdtempSync(join('/tmp', 'az-'));
    socketPath = join(dir, `${randomBytes(4).toString('hex')}.sock`);
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      server = undefined;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('sends a request frame carrying the token and resolves with the host result', async () => {
    const seen: Array<HostRequest & { token: string }> = [];
    server = startHostSocket(socketPath, (frame, socket) => {
      seen.push(frame);
      writeResponse(socket, { id: frame.id, ok: true, result: { posted: true } });
    });

    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 2000 });
    const result = await client.send({
      kind: 'slack_reply',
      channelId: 'C1',
      threadId: undefined,
      text: 'hello',
    });

    expect(result).toEqual({ posted: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.token).toBe(TOKEN);
    expect(seen[0]?.kind).toBe('slack_reply');
    client.close();
  });

  it('rejects when the host responds with ok:false', async () => {
    server = startHostSocket(socketPath, (frame, socket) => {
      writeResponse(socket, { id: frame.id, ok: false, error: 'channel not allowed' });
    });

    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 2000 });
    await expect(
      client.send({ kind: 'slack_status', text: 'busy', emoji: undefined }),
    ).rejects.toThrow('channel not allowed');
    client.close();
  });

  it('correlates concurrent requests by id', async () => {
    server = startHostSocket(socketPath, (frame, socket) => {
      // Reply out of order to prove correlation isn't positional.
      setTimeout(
        () => writeResponse(socket, { id: frame.id, ok: true, result: frame.kind }),
        frame.kind === 'slack_status' ? 20 : 0,
      );
    });

    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 2000 });
    const [a, b] = await Promise.all([
      client.send({ kind: 'slack_status', text: 'a', emoji: undefined }),
      client.send({ kind: 'slack_react', channelId: 'C1', messageId: 'M1', emoji: ':+1:' }),
    ]);
    expect(a).toBe('slack_status');
    expect(b).toBe('slack_react');
    client.close();
  });

  it('rejects on connection failure to a socket that does not exist', async () => {
    const client = new HostClient({
      socketPath: join(dir, 'no-such.sock'),
      token: TOKEN,
      defaultTimeoutMs: 2000,
    });
    await expect(
      client.send({ kind: 'slack_status', text: 'x', emoji: undefined }),
    ).rejects.toThrow();
  });

  it('rejects with a timeout when the host never responds', async () => {
    server = startHostSocket(socketPath, () => {
      // never respond
    });

    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 50 });
    await expect(
      client.send({ kind: 'slack_status', text: 'x', emoji: undefined }),
    ).rejects.toThrow(/timed out/);
    client.close();
  });

  it('uses the long approve timeout by default, distinct from the default timeout', async () => {
    server = startHostSocket(socketPath, () => {
      // never respond; we only assert the client waits past the short default timeout
    });

    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 30 });
    const start = Date.now();
    const approvePromise = client.send({
      kind: 'approve',
      tool: 'Bash',
      input: {},
      reason: 'because',
    });
    const racer = Promise.race([
      approvePromise.catch(() => 'approve-rejected'),
      new Promise((resolve) => setTimeout(() => resolve('still-pending'), 150)),
    ]);
    const outcome = await racer;
    expect(outcome).toBe('still-pending');
    // What matters is that the request outlived the 30 ms default. Node timers
    // may fire up to a millisecond before `Date.now()` catches up, so asserting
    // the racer's own 150 ms against the wall clock was a flake on CI.
    expect(Date.now() - start).toBeGreaterThan(30);
    client.close();
    // Prevent an unhandled rejection once the approve request is torn down by close().
    await approvePromise.catch(() => undefined);
  });

  it('gives slack_reply its own long timeout, unlike the other relayed kinds', async () => {
    server = startHostSocket(socketPath, () => {
      // never respond
    });

    // The host may spend up to two `fast`-tier voice-lint rewrites (real
    // claude sessions) before it answers a slack_reply, so the 15 s default
    // used by slack_react/slack_status would time out on a legitimate reply
    // and make the model post twice.
    const client = new HostClient({ socketPath, token: TOKEN, defaultTimeoutMs: 30 });
    const reply = client.send({ kind: 'slack_reply', channelId: 'C1', text: 'hello' });
    const react = client.send({
      kind: 'slack_react',
      channelId: 'C1',
      messageId: 'M1',
      emoji: 'eyes',
    });

    await expect(react).rejects.toThrow(/timed out after 30ms/u);
    await expect(
      Promise.race([
        reply.catch(() => 'reply-rejected'),
        new Promise((resolve) => setTimeout(() => resolve('still-pending'), 150)),
      ]),
    ).resolves.toBe('still-pending');

    client.close();
    await reply.catch(() => undefined);
  });

  it('honours an explicit slackReplyTimeoutMs', async () => {
    server = startHostSocket(socketPath, () => {
      // never respond
    });

    const client = new HostClient({ socketPath, token: TOKEN, slackReplyTimeoutMs: 40 });
    await expect(
      client.send({ kind: 'slack_reply', channelId: 'C1', text: 'hello' }),
    ).rejects.toThrow(/timed out after 40ms/u);
    client.close();
  });

  it('fails closed: an unreachable host causes an approve-shaped request to reject', async () => {
    const client = new HostClient({
      socketPath: join(dir, 'absent.sock'),
      token: TOKEN,
      defaultTimeoutMs: 2000,
    });
    await expect(
      client.send({ kind: 'approve', tool: 'Bash', input: { command: 'rm -rf /' }, reason: 'r' }),
    ).rejects.toThrow();
  });
});
