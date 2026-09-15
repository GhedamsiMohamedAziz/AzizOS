/**
 * Real Unix sockets, no fakes: a tiny `net.Server` plays the host and
 * answers (or does not) one line per frame.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HostStoppedError, sendHostFrame } from './host-socket.js';

let dir: string;
let socketPath: string;
let server: Server | null = null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-fleet-socket-'));
  socketPath = join(dir, 'host.sock');
});

afterEach(async () => {
  if (server !== null) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
  await rm(dir, { recursive: true, force: true });
});

function serve(onLine: (line: string, write: (text: string) => void) => void): Promise<void> {
  return new Promise((resolve) => {
    server = createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const idx = buffer.indexOf('\n');
        if (idx === -1) return;
        onLine(buffer.slice(0, idx), (text) => socket.write(text));
      });
    });
    server.listen(socketPath, () => resolve());
  });
}

describe('sendHostFrame', () => {
  it('mints an id, sends the frame and resolves the result', async () => {
    let received: Record<string, unknown> | null = null;
    await serve((line, write) => {
      received = JSON.parse(line) as Record<string, unknown>;
      write(`${JSON.stringify({ id: received['id'], ok: true, result: { pending: [] } })}\n`);
    });
    const value = await sendHostFrame(socketPath, { kind: 'approvals_list', token: 't' });
    expect(value).toEqual({ pending: [] });
    expect(typeof received!['id']).toBe('string');
    expect(received!['kind']).toBe('approvals_list');
  });

  it("rejects with the host's own error text on ok:false", async () => {
    await serve((line, write) => {
      const { id } = JSON.parse(line) as { id: string };
      write(`${JSON.stringify({ id, ok: false, error: 'invalid frame' })}\n`);
    });
    await expect(sendHostFrame(socketPath, { kind: 'nope' })).rejects.toThrow('invalid frame');
  });

  it('rejects on an unreadable response line, naming the agent when given', async () => {
    await serve((_line, write) => write('this is not json\n'));
    await expect(sendHostFrame(socketPath, { kind: 'x' }, { agent: 'leo' })).rejects.toThrow(
      'reponse illisible de l\'hote de "leo"',
    );
  });

  it('rejects on timeout when the host never answers', async () => {
    await serve(() => {
      /* stay silent */
    });
    await expect(sendHostFrame(socketPath, { kind: 'x' }, { timeoutMs: 200 })).rejects.toThrow(
      'delai depasse (200 ms)',
    );
  });

  it('reports a missing socket as HostStoppedError carrying the ENOENT code', async () => {
    const error = await sendHostFrame(
      join(dir, 'absent.sock'),
      { kind: 'x' },
      { agent: 'leo' },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostStoppedError);
    expect((error as HostStoppedError).code).toBe('ENOENT');
    expect((error as Error).message).toBe(
      `hôte arrêté pour "leo" (ENOENT : ${join(dir, 'absent.sock')})`,
    );
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it('reports a socket nobody listens on as HostStoppedError (ECONNREFUSED), without an agent name', async () => {
    await serve(() => undefined);
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    // `close()` unlinks the path on Linux but not always elsewhere; either
    // way the result is a stopped host, which is the contract.
    const error = await sendHostFrame(socketPath, { kind: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostStoppedError);
    expect(['ENOENT', 'ECONNREFUSED']).toContain((error as HostStoppedError).code);
    expect((error as Error).message).toMatch(/^hôte arrêté \((ENOENT|ECONNREFUSED) : /);
  });
});
