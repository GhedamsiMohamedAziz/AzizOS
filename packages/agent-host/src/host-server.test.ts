import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HostSocketServer, type HostSocketHandlers } from './host-server.js';
import type { HostResponse } from './protocol.js';

const TOKEN = 'session-token-0123456789abcdef';
/** The OTHER half of the socket capability (threat model C2). */
const OPERATOR_TOKEN = 'operator-token-0123456789abcde';

/**
 * The frames a given test does not drive.
 *
 * `HostSocketHandlers` is exhaustive on purpose: a new frame in the protocol
 * must fail to compile in every server that does not answer it. These suites
 * only exercise a subset, so the rest are supplied as REAL handlers that
 * reject loudly -- a frame reaching one of them means the test drove
 * something it did not mean to, and the rejection names it. Spreading this in
 * keeps the exhaustiveness check working (a NEW frame still breaks the build
 * here) without pretending the fixture implements the whole protocol.
 */
function unusedHandlers<K extends keyof HostSocketHandlers>(
  ...kinds: K[]
): Pick<HostSocketHandlers, K> {
  const out = {} as Record<K, () => Promise<never>>;
  for (const kind of kinds) {
    out[kind] = (): Promise<never> =>
      Promise.reject(new Error(`handler ${kind} not exercised by this test`));
  }
  return out;
}

let dir: string;
let stateDir: string;
let socketPath: string;
let server: HostSocketServer;
let calls: Array<{ kind: string; payload: unknown }>;

/** A real client connection over the real Unix socket. */
class Client {
  private constructor(private readonly socket: net.Socket) {}

  private buffer = '';
  private readonly lines: string[] = [];
  private waiters: Array<(line: string) => void> = [];
  closed = false;

  static connect(path: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(path);
      const client = new Client(socket);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => client.onData(chunk));
      socket.on('close', () => {
        client.closed = true;
      });
      socket.once('error', reject);
      socket.once('connect', () => resolve(client));
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      const waiter = this.waiters.shift();
      if (waiter !== undefined) {
        waiter(line);
      } else {
        this.lines.push(line);
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  send(raw: string): void {
    this.socket.write(`${raw}\n`);
  }

  sendFrame(frame: Record<string, unknown>): void {
    this.send(JSON.stringify(frame));
  }

  nextResponse(): Promise<HostResponse> {
    const buffered = this.lines.shift();
    if (buffered !== undefined) {
      return Promise.resolve(JSON.parse(buffered) as HostResponse);
    }
    return new Promise<HostResponse>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for a response')), 2000);
      this.waiters.push((line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line) as HostResponse);
      });
    });
  }

  waitForClose(): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket was not closed')), 2000);
      this.socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  destroy(): void {
    this.socket.destroy();
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-host-'));
  // The socket lives in the agent's private state dir, created by start().
  stateDir = join(dir, 'agents', 'leo', 'run');
  socketPath = join(stateDir, 'host.sock');
  calls = [];

  const record =
    (kind: string, result: unknown) =>
    (payload: unknown): Promise<unknown> => {
      calls.push({ kind, payload });
      return Promise.resolve(result);
    };

  server = new HostSocketServer({
    socketPath,
    modelToken: TOKEN,
    operatorToken: OPERATOR_TOKEN,
    handlers: {
      onSlackReply: record('slack_reply', { messageId: '1700000000.000200' }),
      onSlackReact: record('slack_react', undefined),
      onSlackStatus: record('slack_status', undefined),
      onApprove: (request) => {
        calls.push({ kind: 'approve', payload: request });
        if (request.tool === 'Explode') {
          return Promise.reject(new Error('handler blew up'));
        }
        return Promise.resolve({ status: 'approved' });
      },
      onMemoryNote: record('memory_note', { ok: true }),
      onMemoryRecall: record('memory_recall', { ok: true, count: 0, text: '' }),
      onMemoryForget: record('memory_forget', { ok: true }),
      onSkillAcquire: record('skill_acquire', { ok: true, name: 'zzmagictest' }),
      onAccountRequest: record('account_request', { ok: true, app: 'linear' }),
      onTaskUpdate: record('task_update', { ok: true }),
      onTaskNote: record('task_note', { ok: true }),
      onApprovalsList: record('approvals_list', []),
      onApprovalsResolve: record('approvals_resolve', { ok: true }),
      onAuditNote: record('audit_note', { ok: true }),
      ...unusedHandlers('onMailSend', 'onWorkflowAsk', 'onWorkflowReply', 'onWorkflowApproval'),
    },
  });
  await server.start();
});

afterEach(async () => {
  await server.stop();
  await rm(dir, { recursive: true, force: true });
});

describe('HostSocketServer (real Unix socket)', () => {
  it('creates the parent directory 0700 and the socket 0600', async () => {
    const dirStat = await stat(stateDir);
    const sockStat = await stat(socketPath);
    expect(dirStat.mode & 0o777).toBe(0o700);
    expect(sockStat.mode & 0o777).toBe(0o600);
  });

  it('dispatches every authenticated frame kind and correlates responses by id', async () => {
    const client = await Client.connect(socketPath);

    client.sendFrame({
      id: 'r1',
      token: TOKEN,
      kind: 'slack_reply',
      channelId: 'C1',
      threadId: '1700000000.000100',
      text: 'on it',
    });
    expect(await client.nextResponse()).toEqual({
      id: 'r1',
      ok: true,
      result: { messageId: '1700000000.000200' },
    });

    client.sendFrame({
      id: 'r2',
      token: TOKEN,
      kind: 'slack_react',
      channelId: 'C1',
      messageId: 'M1',
      emoji: 'eyes',
    });
    expect(await client.nextResponse()).toEqual({ id: 'r2', ok: true });

    client.sendFrame({ id: 'r3', token: TOKEN, kind: 'slack_status', text: 'working' });
    expect(await client.nextResponse()).toEqual({ id: 'r3', ok: true });

    client.sendFrame({
      id: 'r4',
      token: TOKEN,
      kind: 'approve',
      tool: 'Bash',
      input: { command: 'ls' },
      reason: 'ask rule',
    });
    expect(await client.nextResponse()).toEqual({
      id: 'r4',
      ok: true,
      result: { status: 'approved' },
    });

    client.sendFrame({
      id: 'r5',
      token: TOKEN,
      kind: 'skill_acquire',
      need: 'zzmagictest',
    });
    expect(await client.nextResponse()).toEqual({
      id: 'r5',
      ok: true,
      result: { ok: true, name: 'zzmagictest' },
    });

    // `source` is optional, and a non-string one is a malformed frame: an
    // agent must not be able to smuggle a repository through it.
    client.sendFrame({ id: 'r6', token: TOKEN, kind: 'skill_acquire', need: 'x', source: 42 });
    expect(await client.nextResponse()).toEqual({ id: 'r6', ok: false, error: 'invalid frame' });

    expect(calls.map((call) => call.kind)).toEqual([
      'slack_reply',
      'slack_react',
      'slack_status',
      'approve',
      'skill_acquire',
    ]);
    // The token is stripped from what handlers observe by shape validation.
    expect(calls[0]?.payload).toEqual({
      id: 'r1',
      kind: 'slack_reply',
      channelId: 'C1',
      threadId: '1700000000.000100',
      text: 'on it',
    });
    client.destroy();
  });

  it('handles several NDJSON frames arriving in one chunk', async () => {
    const client = await Client.connect(socketPath);
    const a = JSON.stringify({ id: 'a', token: TOKEN, kind: 'slack_status', text: 'one' });
    const b = JSON.stringify({ id: 'b', token: TOKEN, kind: 'slack_status', text: 'two' });
    client.send(`${a}\n${b}`);

    const responses = [await client.nextResponse(), await client.nextResponse()];
    expect(responses.map((response) => response.id).sort()).toEqual(['a', 'b']);
    client.destroy();
  });

  it('rejects a frame with the wrong token and closes the connection', async () => {
    const client = await Client.connect(socketPath);
    client.sendFrame({ id: 'bad', token: 'wrong-token', kind: 'slack_status', text: 'hi' });

    expect(await client.nextResponse()).toEqual({ id: 'bad', ok: false, error: 'unauthorized' });
    await client.waitForClose();
    expect(calls).toEqual([]);
  });

  it('rejects a token of the same length but different bytes', async () => {
    const sameLength = `${'x'.repeat(TOKEN.length - 1)}y`;
    expect(sameLength).toHaveLength(TOKEN.length);
    const client = await Client.connect(socketPath);
    client.sendFrame({ id: 'bad2', token: sameLength, kind: 'slack_status', text: 'hi' });

    expect(await client.nextResponse()).toMatchObject({ ok: false, error: 'unauthorized' });
    await client.waitForClose();
  });

  it('rejects a frame with no token at all', async () => {
    const client = await Client.connect(socketPath);
    client.sendFrame({ id: 'bad3', kind: 'slack_status', text: 'hi' });

    expect(await client.nextResponse()).toMatchObject({ ok: false, error: 'unauthorized' });
    await client.waitForClose();
    expect(calls).toEqual([]);
  });

  it('rejects broken JSON and closes the connection', async () => {
    const client = await Client.connect(socketPath);
    client.send('{not json at all');

    expect(await client.nextResponse()).toEqual({ id: '', ok: false, error: 'invalid json' });
    await client.waitForClose();
  });

  it('rejects an authenticated frame with an unknown kind or a missing field', async () => {
    const unknownKind = await Client.connect(socketPath);
    unknownKind.sendFrame({ id: 'u1', token: TOKEN, kind: 'rm_rf' });
    expect(await unknownKind.nextResponse()).toEqual({
      id: 'u1',
      ok: false,
      error: 'invalid frame',
    });
    await unknownKind.waitForClose();

    const malformed = await Client.connect(socketPath);
    // slack_reply without `text`.
    malformed.sendFrame({ id: 'u2', token: TOKEN, kind: 'slack_reply', channelId: 'C1' });
    expect(await malformed.nextResponse()).toEqual({ id: 'u2', ok: false, error: 'invalid frame' });
    await malformed.waitForClose();

    expect(calls).toEqual([]);
  });

  it('reports a handler failure without closing the connection', async () => {
    const client = await Client.connect(socketPath);
    client.sendFrame({
      id: 'boom',
      token: TOKEN,
      kind: 'approve',
      tool: 'Explode',
      input: {},
      reason: 'ask',
    });
    expect(await client.nextResponse()).toEqual({
      id: 'boom',
      ok: false,
      error: 'handler blew up',
    });

    // Still usable afterwards.
    client.sendFrame({ id: 'after', token: TOKEN, kind: 'slack_status', text: 'ok' });
    expect(await client.nextResponse()).toEqual({ id: 'after', ok: true });
    client.destroy();
  });

  it('rejects an oversized frame instead of buffering it', async () => {
    const client = await Client.connect(socketPath);
    client.send(
      JSON.stringify({
        id: 'big',
        token: TOKEN,
        kind: 'slack_status',
        text: 'x'.repeat(2 * 1024 * 1024),
      }),
    );

    expect(await client.nextResponse()).toMatchObject({ ok: false, error: 'frame too large' });
    await client.waitForClose();
  });

  it('stop() removes the socket file and refuses new connections', async () => {
    await server.stop();
    await expect(stat(socketPath)).rejects.toThrow();
    await expect(Client.connect(socketPath)).rejects.toThrow();
    // afterEach calls stop() again; it must stay idempotent.
  });

  it('start() replaces a stale socket file left by a crashed run', async () => {
    await server.stop();
    // A crashed run leaves the path occupied; listen() would fail with EADDRINUSE.
    await writeFile(socketPath, '');
    const restarted = new HostSocketServer({
      socketPath,
      modelToken: TOKEN,
      operatorToken: OPERATOR_TOKEN,
      handlers: {
        onSlackReply: () => Promise.resolve(undefined),
        onSlackReact: () => Promise.resolve(undefined),
        onSlackStatus: () => Promise.resolve('restarted'),
        onApprove: () => Promise.resolve(undefined),
        onMemoryNote: () => Promise.resolve(undefined),
        onSkillAcquire: () => Promise.resolve(undefined),
        onAccountRequest: () => Promise.resolve(undefined),
        onTaskUpdate: () => Promise.resolve(undefined),
        onTaskNote: () => Promise.resolve(undefined),
        onApprovalsList: () => Promise.resolve([]),
        onApprovalsResolve: () => Promise.resolve(undefined),
        onAuditNote: () => Promise.resolve(undefined),
        ...unusedHandlers(
          'onMailSend',
          'onMemoryRecall',
          'onMemoryForget',
          'onWorkflowAsk',
          'onWorkflowReply',
          'onWorkflowApproval',
        ),
      },
    });
    await restarted.start();
    try {
      const client = await Client.connect(socketPath);
      client.sendFrame({ id: 'again', token: TOKEN, kind: 'slack_status', text: 'hi' });
      expect(await client.nextResponse()).toEqual({ id: 'again', ok: true, result: 'restarted' });
      client.destroy();
    } finally {
      await restarted.stop();
    }
  });
});
