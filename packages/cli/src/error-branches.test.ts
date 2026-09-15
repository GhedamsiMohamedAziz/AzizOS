/**
 * Error-branch coverage for the CLI, against real sockets and a real
 * filesystem — no mocks. Each block targets branches the happy-path suites
 * never reach: transport failures, malformed hosts, corrupted key files,
 * missing binaries.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerApprovalsCommand, defaultSendHostFrame } from './commands/approvals.js';
import { registerReviseCommands } from './commands/revise.js';
import { ensureCompanyHmacKey } from './company-store.js';
import { generateGitEd25519Key, SshKeygenNotFoundError } from './identity.js';
import { agentPaths, listAgentNames, readGlobalConfig } from './home.js';
import { Command } from 'commander';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-errbr-'));
  process.env['AZIZ_HOME'] = home;
});

afterEach(async () => {
  delete process.env['AZIZ_HOME'];
  await rm(home, { recursive: true, force: true });
});

function capture(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  return {
    lines,
    restore: () => {
      spy.mockRestore();
    },
  };
}

// ---------------------------------------------------------------------------
// defaultSendHostFrame against real unix-socket servers
// ---------------------------------------------------------------------------

describe('defaultSendHostFrame (real unix sockets)', () => {
  let server: Server | null = null;
  let socketPath: string;

  afterEach(async () => {
    if (server !== null) {
      await new Promise((resolve) => server?.close(resolve));
      server = null;
    }
  });

  function serve(handler: (line: string, write: (s: string) => void, end: () => void) => void) {
    socketPath = join(home, 'host.sock');
    server = createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        const idx = buffer.indexOf('\n');
        if (idx === -1) return;
        handler(
          buffer.slice(0, idx),
          (s) => socket.write(s),
          () => socket.end(),
        );
      });
    });
    return new Promise<void>((resolve) => server?.listen(socketPath, resolve));
  }

  it('resolves the result of an ok response', async () => {
    await serve((line, write) => {
      const frame = JSON.parse(line) as { id: string };
      write(`${JSON.stringify({ id: frame.id, ok: true, result: [1, 2] })}\n`);
    });
    await expect(defaultSendHostFrame(socketPath, { kind: 'approvals_list' })).resolves.toEqual([
      1, 2,
    ]);
  });

  it('rejects with the host error on ok:false', async () => {
    await serve((line, write) => {
      const frame = JSON.parse(line) as { id: string };
      write(`${JSON.stringify({ id: frame.id, ok: false, error: 'invalid frame' })}\n`);
    });
    await expect(defaultSendHostFrame(socketPath, { kind: 'nope' })).rejects.toThrow(
      'invalid frame',
    );
  });

  it('rejects on an unreadable response line', async () => {
    await serve((_line, write) => {
      write('this is not json\n');
    });
    await expect(defaultSendHostFrame(socketPath, { kind: 'approvals_list' })).rejects.toThrow(
      'reponse illisible',
    );
  });

  it('rejects on timeout when the host never answers', async () => {
    await serve(() => {
      /* stay silent */
    });
    await expect(defaultSendHostFrame(socketPath, { kind: 'approvals_list' }, 200)).rejects.toThrow(
      'delai depasse',
    );
  });

  it('rejects on a connection error (no listener)', async () => {
    await expect(
      defaultSendHostFrame(join(home, 'missing.sock'), { kind: 'approvals_list' }),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// aziz approvals — degraded paths and full command flows
// ---------------------------------------------------------------------------

describe('aziz approvals (command flows)', () => {
  function program(sendFrame?: Parameters<typeof registerApprovalsCommand>[1]) {
    const cmd = new Command();
    cmd.exitOverride();
    registerApprovalsCommand(cmd, sendFrame ?? {});
    return cmd;
  }

  async function withAgentSocket(agent: string): Promise<void> {
    const paths = agentPaths(home, agent);
    await mkdir(join(paths.root, 'state'), { recursive: true });
    await writeFile(paths.socket, '');
    await writeFile(paths.operatorToken, 'tok-123\n', { mode: 0o600 });
  }

  it('explains when the host socket is absent', async () => {
    const out = capture();
    try {
      await program().parseAsync(['node', 'aziz', 'approvals', 'list', 'ghost']);
    } finally {
      out.restore();
    }
    expect(out.lines.join('\n')).toContain('Hote non demarre');
  });

  it('lists pending approvals as JSON, reading the token file', async () => {
    await withAgentSocket('leo');
    const seen: Record<string, unknown>[] = [];
    const out = capture();
    try {
      await program({
        sendFrame: (_path, frame) => {
          seen.push(frame);
          return Promise.resolve([{ id: 'a1', tool: 'Bash' }]);
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'list', 'leo', '--json']);
    } finally {
      out.restore();
    }
    expect(seen[0]?.['token']).toBe('tok-123');
    expect(out.lines.join('\n')).toContain('"a1"');
  });

  it('lists pending approvals as a numbered, human-readable list by default', async () => {
    await withAgentSocket('leo');
    const out = capture();
    const now = Date.now();
    try {
      await program({
        sendFrame: () =>
          Promise.resolve([
            {
              id: 'a1',
              tool: 'Bash',
              input: { command: 'gh pr merge 42' },
              reason: 'matched ask rule',
              requestedAt: new Date(now).toISOString(),
              timeoutMs: 60_000,
            },
          ]),
      }).parseAsync(['node', 'aziz', 'approvals', 'list', 'leo']);
    } finally {
      out.restore();
    }
    const text = out.lines.join('\n');
    expect(text).toContain('1) a1');
    expect(text).toContain('matched ask rule');
    expect(text).toContain('gh pr merge 42');
  });

  it('prints the empty message when nothing is pending', async () => {
    await withAgentSocket('leo');
    const out = capture();
    try {
      await program({ sendFrame: () => Promise.resolve([]) }).parseAsync([
        'node',
        'aziz',
        'approvals',
        'list',
        'leo',
      ]);
    } finally {
      out.restore();
    }
    expect(out.lines.join('\n')).toContain('Aucune approbation en attente');
  });

  it('approve and deny print their outcome and the local note', async () => {
    await withAgentSocket('leo');
    const out = capture();
    try {
      const p = program({ sendFrame: () => Promise.resolve({}) });
      await p.parseAsync(['node', 'aziz', 'approvals', 'approve', 'leo', 'id-1', '--note', 'ok']);
      await p.parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', 'id-2']);
    } finally {
      out.restore();
    }
    const text = out.lines.join('\n');
    expect(text).toContain('id-1 approuvee');
    expect(text).toContain('note : ok');
    expect(text).toContain('id-2 refusee');
  });

  it('maps "invalid frame" to the too-old-host message, other errors verbatim', async () => {
    await withAgentSocket('leo');
    const out = capture();
    try {
      const old = program({ sendFrame: () => Promise.reject(new Error('invalid frame')) });
      await old.parseAsync(['node', 'aziz', 'approvals', 'list', 'leo']);
      const broken = program({ sendFrame: () => Promise.reject(new Error('boom transport')) });
      await broken.parseAsync(['node', 'aziz', 'approvals', 'approve', 'leo', 'x']);
    } finally {
      out.restore();
    }
    const text = out.lines.join('\n');
    expect(text).toContain('Hote trop ancien');
    expect(text).toContain('boom transport');
  });

  it('resolves a 1-based index against the live pending list, echoing the resolved id with --yes', async () => {
    await withAgentSocket('leo');
    const resolved: Record<string, unknown>[] = [];
    const out = capture();
    try {
      await program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') {
            return Promise.resolve([
              { id: 'a1', tool: 'Read', reason: 'r1' },
              { id: 'a2', tool: 'Bash', reason: 'r2' },
              { id: 'a3', tool: 'Write', reason: 'r3' },
            ]);
          }
          resolved.push(frame);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'approve', 'leo', '2', '--yes']);
    } finally {
      out.restore();
    }
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.['approvalId']).toBe('a2');
    const text = out.lines.join('\n');
    // M4: the resolved item (id, tool, reason/input summary) is echoed BEFORE
    // the decision is sent, and the id passed on the wire is the resolved
    // one, never the raw index.
    expect(text).toContain('index 2 -> a2');
    expect(text).toContain('[Bash]');
    expect(text).toContain('a2 approuvee');
  });

  it('index resolution without --yes prompts for confirmation and resolves nothing on "n"', async () => {
    await withAgentSocket('leo');
    const resolved: Record<string, unknown>[] = [];
    const out = capture();
    const stdin = new PassThrough();
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    try {
      const run = program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') {
            return Promise.resolve([{ id: 'a1', tool: 'Bash', reason: 'r1' }]);
          }
          resolved.push(frame);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', '1']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stdin.write('n\n');
      await run;
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
      out.restore();
    }
    expect(resolved).toEqual([]);
    const text = out.lines.join('\n');
    expect(text).toContain('index 1 -> a1');
    expect(text).toContain('confirmation refusee');
  });

  it('index resolution without --yes resolves once confirmed with "o"', async () => {
    await withAgentSocket('leo');
    const resolved: Record<string, unknown>[] = [];
    const out = capture();
    const stdin = new PassThrough();
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    try {
      const run = program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') {
            return Promise.resolve([{ id: 'a1', tool: 'Bash', reason: 'r1' }]);
          }
          resolved.push(frame);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', '1']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stdin.write('o\n');
      await run;
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
      out.restore();
    }
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.['approvalId']).toBe('a1');
  });

  it('a direct id resolution needs no confirmation (only index resolution does)', async () => {
    await withAgentSocket('leo');
    const resolved: Record<string, unknown>[] = [];
    const out = capture();
    try {
      await program({
        sendFrame: (_path, frame) => {
          resolved.push(frame);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'approve', 'leo', 'direct-id']);
    } finally {
      out.restore();
    }
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.['approvalId']).toBe('direct-id');
  });

  it('reports an out-of-bounds index without calling resolve', async () => {
    await withAgentSocket('leo');
    let resolveCalled = false;
    const out = capture();
    try {
      await program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') return Promise.resolve([{ id: 'a1' }]);
          resolveCalled = true;
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', '9']);
    } finally {
      out.restore();
    }
    expect(resolveCalled).toBe(false);
    expect(out.lines.join('\n')).toContain('hors limites');
  });

  it('--all resolves every pending approval once --yes skips confirmation', async () => {
    await withAgentSocket('leo');
    const resolvedIds: unknown[] = [];
    const out = capture();
    try {
      await program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') {
            return Promise.resolve([{ id: 'a1' }, { id: 'a2' }]);
          }
          resolvedIds.push(frame['approvalId']);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'approve', 'leo', '--all', '--yes']);
    } finally {
      out.restore();
    }
    expect(resolvedIds).toEqual(['a1', 'a2']);
    expect(out.lines.join('\n')).toContain('2/2 approbation(s) approuvee(s)');
  });

  it('--all without --yes aborts when the retyped agent name does not match', async () => {
    await withAgentSocket('leo');
    const resolvedIds: unknown[] = [];
    const out = capture();
    const stdin = new PassThrough();
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    try {
      const run = program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') return Promise.resolve([{ id: 'a1' }]);
          resolvedIds.push(frame['approvalId']);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', '--all']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stdin.write('not-leo\n');
      await run;
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
      out.restore();
    }
    expect(resolvedIds).toEqual([]);
    expect(out.lines.join('\n')).toContain('confirmation refusee');
  });

  it('--all with a correctly retyped agent name resolves every pending approval', async () => {
    await withAgentSocket('leo');
    const resolvedIds: unknown[] = [];
    const out = capture();
    const stdin = new PassThrough();
    const originalStdin = process.stdin;
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    try {
      const run = program({
        sendFrame: (_path, frame) => {
          if (frame['kind'] === 'approvals_list') {
            return Promise.resolve([{ id: 'a1' }, { id: 'a2' }]);
          }
          resolvedIds.push(frame['approvalId']);
          return Promise.resolve({});
        },
      }).parseAsync(['node', 'aziz', 'approvals', 'deny', 'leo', '--all']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stdin.write('leo\n');
      await run;
    } finally {
      Object.defineProperty(process, 'stdin', { value: originalStdin, configurable: true });
      out.restore();
    }
    expect(resolvedIds).toEqual(['a1', 'a2']);
  });
});

// ---------------------------------------------------------------------------
// company-store: HMAC key file corruption and reuse
// ---------------------------------------------------------------------------

describe('ensureCompanyHmacKey', () => {
  it('reuses a valid existing key and regenerates a corrupted one', async () => {
    const first = await ensureCompanyHmacKey(home);
    const second = await ensureCompanyHmacKey(home);
    expect(second.equals(first)).toBe(true);

    await writeFile(join(home, 'company-hmac.key'), 'too-short\n');
    const third = await ensureCompanyHmacKey(home);
    expect(third).toHaveLength(32);
    expect(third.equals(first)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// revise / rollback error branches
// ---------------------------------------------------------------------------

describe('aziz revisions/rollback error branches', () => {
  it('prints the no-revision message for an agent with no history', async () => {
    const cmd = new Command();
    cmd.exitOverride();
    registerReviseCommands(cmd);

    const out = capture();
    try {
      await cmd.parseAsync(['node', 'aziz', 'revisions', 'nobody']);
    } finally {
      out.restore();
    }
    expect(out.lines.join('\n')).toContain('Aucune revision');
  });
});

// ---------------------------------------------------------------------------
// identity: ssh-keygen missing from PATH
// ---------------------------------------------------------------------------

describe('generateGitEd25519Key without ssh-keygen', () => {
  it('throws the typed error when the binary cannot be found', async () => {
    const emptyBin = join(home, 'emptybin');
    await mkdir(emptyBin);
    const oldPath = process.env['PATH'];
    process.env['PATH'] = emptyBin;
    try {
      await expect(generateGitEd25519Key(join(home, 'id_ed25519'), 'x')).rejects.toThrow(
        SshKeygenNotFoundError,
      );
    } finally {
      process.env['PATH'] = oldPath;
    }
  });
});

// ---------------------------------------------------------------------------
// home helpers on empty ground
// ---------------------------------------------------------------------------

describe('home helpers ENOENT branches', () => {
  it('returns null config and empty agent list when nothing exists yet', async () => {
    const ghost = join(home, 'not-created');
    expect(await readGlobalConfig(ghost)).toBeNull();
    expect(await listAgentNames(ghost)).toEqual([]);
  });
});
