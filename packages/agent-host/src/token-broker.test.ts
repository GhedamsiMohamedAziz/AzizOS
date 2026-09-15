/**
 * The token descriptor, proven against real processes.
 *
 * Nothing here is mocked and nothing is simulated. The "claude" the backend
 * spawns in the second half is a REAL executable — a small shell script that
 * reads its own file descriptor 3 and dumps its own environment — because the
 * two properties under test are properties of a spawn, and only a spawn can
 * exhibit them:
 *
 * 1. the token really arrives on fd 3 (the child can read it);
 * 2. the token really is NOT in the child's environment block (the child
 *    dumping its own `env` cannot find it), while the descriptor NUMBER is.
 *
 * That pair is the whole of lot A. A test double would have proved that the
 * code we wrote is the code we wrote.
 */

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ExecutionEvent, ExecutionTask } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { ClaudeCliBackend } from './claude-cli-backend.js';
import { buildClaudeSettings } from './claude-settings.js';
import {
  CLAUDE_TOKEN_FD,
  CLAUDE_TOKEN_FD_ENV,
  CLAUDE_TOKEN_STDIO,
  ClaudeTokenServeError,
  claudeTokenFdEnv,
  pipedChild,
  serveClaudeToken,
} from './token-broker.js';

/** A token shaped like a real one, so a substring search for `sk-ant-` is meaningful. */
const TOKEN = 'sk-ant-oat01-descriptor-test-value';

let dir: string | undefined;

afterEach(async () => {
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

/**
 * A real executable standing in for `claude`: it reads its own file descriptor
 * 3 and dumps its own environment, writing both to files the test then reads,
 * before emitting one well-formed stream-json `result` line.
 *
 * The two observations are written to FILES rather than interpolated into the
 * JSON on purpose: an environment block contains quotes and backslashes, and a
 * test that had to escape them would be testing its own escaping.
 *
 * `env` inside the script is the child observing ITSELF — the exact vantage
 * point the model's `Bash` tool has. That is what makes the negative assertion
 * meaningful rather than a restatement of `buildChildEnv`.
 */
async function writeFakeClaude(into: string): Promise<string> {
  const path = join(into, 'claude-stub.sh');
  await writeFile(
    path,
    [
      '#!/bin/sh',
      `cat <&${String(CLAUDE_TOKEN_FD)} > "${into}/fd3.txt" 2>/dev/null || true`,
      `env > "${into}/env.txt"`,
      'cat >/dev/null', // drain the prompt on stdin
      'printf \'{"type":"result","subtype":"success","is_error":false,\'',
      'printf \'"session_id":"11111111-1111-1111-1111-111111111111",\'',
      'printf \'"total_cost_usd":0,"num_turns":1,"result":"ok"}\\n\'',
      '',
    ].join('\n'),
    'utf8',
  );
  await chmod(path, 0o700);
  return path;
}

const TASK: ExecutionTask = { prompt: 'ping', cwd: '', tier: 'standard' };

describe('claudeTokenFdEnv', () => {
  it('publishes the descriptor NUMBER and nothing else', () => {
    expect(claudeTokenFdEnv()).toEqual({ [CLAUDE_TOKEN_FD_ENV]: '3' });
    expect(CLAUDE_TOKEN_FD).toBe(3);
  });

  it('describes four PIPES — never a regular file', () => {
    // Constraint 3 of the plan (§2.4): handed the descriptor of a regular
    // file, the CLI takes its /dev/fd branch — a non-destructive read that
    // does NOT delete the variable, leaving the secret readable all session.
    expect(CLAUDE_TOKEN_STDIO).toEqual(['pipe', 'pipe', 'pipe', 'pipe']);
  });
});

describe('serveClaudeToken', () => {
  it('delivers the token, newline-terminated, to a real child reading fd 3', async () => {
    const child = pipedChild(spawn('/bin/sh', ['-c', 'cat <&3'], { stdio: CLAUDE_TOKEN_STDIO }));
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });

    await serveClaudeToken(child, TOKEN);
    await new Promise<void>((resolve) => child.on('close', () => resolve()));

    // The trailing newline is load-bearing: the CLI reads "until newline or
    // end-of-stream", and a token without one only terminates by the close.
    expect(out).toBe(`${TOKEN}\n`);
  });

  it('fails closed when the child exposes no such descriptor', async () => {
    const child = pipedChild(spawn('/bin/sh', ['-c', 'true'], { stdio: ['pipe', 'pipe', 'pipe'] }));
    await expect(serveClaudeToken(child, TOKEN)).rejects.toThrow(ClaudeTokenServeError);
    child.kill('SIGKILL');
  });
});

describe('ClaudeCliBackend with a token delivery, against a real child process', () => {
  it('hands the token on fd 3 and leaves the environment free of it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-tokenfd-'));
    const binary = await writeFakeClaude(dir);

    const served: { ok: boolean }[] = [];
    const backend = new ClaudeCliBackend({
      claudeBinary: binary,
      configDir: '',
      cwd: dir,
      settings: buildClaudeSettings({ auto: [], ask: [], deny: [] }),
    });

    const events: ExecutionEvent[] = [];
    await backend.run(
      { ...TASK, cwd: dir },
      (event) => events.push(event),
      {},
      {
        token: TOKEN,
        onServed: (result) => {
          served.push({ ok: result.ok });
        },
      },
    );

    expect(served).toEqual([{ ok: true }]);
    expect(events.filter((event) => event.kind === 'error')).toEqual([]);
    expect(events.find((event) => event.kind === 'done')).toBeDefined();

    // 1. The child really received the token, on fd 3, newline-terminated.
    expect(await readFile(join(dir, 'fd3.txt'), 'utf8')).toBe(`${TOKEN}\n`);

    // 2. And its own environment carries the descriptor NUMBER — and no
    //    secret. This is the closure: `env`, `printenv`, `/proc/self/environ`,
    //    `ps -E` and `docker inspect` all read this same block.
    const envDump = await readFile(join(dir, 'env.txt'), 'utf8');
    expect(envDump).toContain(`${CLAUDE_TOKEN_FD_ENV}=3`);
    expect(envDump).not.toContain(TOKEN);
    expect(envDump).not.toContain('sk-ant-');
    expect(envDump).not.toMatch(/^CLAUDE_CODE_OAUTH_TOKEN=/mu);
  });

  it('fails the session, without any fallback, when the token cannot be delivered', async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-tokenfd-'));
    // A binary that exits immediately: the pipe is closed under our feet, so
    // the write either fails or lands nowhere. Either way the session must NOT
    // continue unauthenticated, and must NOT fall back on the environment.
    const binary = join(dir, 'dead.sh');
    await writeFile(binary, '#!/bin/sh\nexit 7\n', 'utf8');
    await chmod(binary, 0o700);

    const backend = new ClaudeCliBackend({
      claudeBinary: binary,
      configDir: '',
      cwd: dir,
      settings: buildClaudeSettings({ auto: [], ask: [], deny: [] }),
    });

    const events: ExecutionEvent[] = [];
    await backend.run({ ...TASK, cwd: dir }, (event) => events.push(event), {}, { token: TOKEN });

    // No `done`: the run produced no result, which is what a caller reads as
    // "this turn failed".
    expect(events.some((event) => event.kind === 'done')).toBe(false);
    expect(events.some((event) => event.kind === 'error')).toBe(true);
  });
});
