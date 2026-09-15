/**
 * Real tests for `aziz users …`: the real commander program, a real temp
 * `$AZIZ_HOME`, a real `users.json` on disk. No mocks — what the command
 * prints is captured from the real `console.log`, and what it wrote is read
 * back through the real store.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashDashboardToken, readUsersFile, USERS_FILE } from '@aziz/core';

import { buildProgram } from '../main.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-cli-users-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Run one `aziz …` invocation against the temp home and return everything it printed. */
async function runCli(args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map((part) => String(part)).join(' '));
  });
  const prevHome = process.env.AZIZ_HOME;
  process.env.AZIZ_HOME = azizHome;
  try {
    await buildProgram().parseAsync(args, { from: 'user' });
  } finally {
    if (prevHome === undefined) delete process.env.AZIZ_HOME;
    else process.env.AZIZ_HOME = prevHome;
    spy.mockRestore();
  }
  return lines.join('\n');
}

/** The 32-hex token the command printed exactly once. */
function extractToken(output: string): string {
  const match = /\b([0-9a-f]{32})\b/.exec(output);
  expect(match, `no token in CLI output:\n${output}`).not.toBeNull();
  return match![1]!;
}

describe('aziz users', () => {
  it('add prints the token once, stores only its hash, and list never shows it', async () => {
    const added = await runCli([
      'users',
      'add',
      'Ana',
      '--role',
      'operator',
      '--email',
      'ana@x.io',
    ]);
    expect(added).toContain('Utilisateur "Ana" cree (operator)');
    const token = extractToken(added);

    const file = await readUsersFile(azizHome);
    expect(file.users).toHaveLength(1);
    const user = file.users[0]!;
    expect(user.name).toBe('Ana');
    expect(user.role).toBe('operator');
    expect(user.email).toBe('ana@x.io');
    expect(user.createdBy).toBe('root');
    expect(user.tokenHash).toBe(hashDashboardToken(token));

    // The clear token is nowhere on disk.
    expect(await readFile(join(azizHome, USERS_FILE), 'utf8')).not.toContain(token);

    const listed = await runCli(['users', 'list']);
    expect(listed).toContain('Ana');
    expect(listed).toContain('operator');
    expect(listed).toContain(user.id);
    expect(listed).not.toContain(token);
    expect(listed).not.toContain(user.tokenHash);
  });

  it('defaults to viewer, and refuses an unknown role without writing anything', async () => {
    await runCli(['users', 'add', 'Bob']);
    expect((await readUsersFile(azizHome)).users[0]!.role).toBe('viewer');

    await expect(runCli(['users', 'add', 'Cid', '--role', 'superuser'])).rejects.toThrow(
      /role invalide : superuser/,
    );
    expect((await readUsersFile(azizHome)).users).toHaveLength(1);
  });

  it('says so plainly when there is no user at all', async () => {
    expect(await runCli(['users', 'list'])).toContain('dashboard.token');
  });

  it('rotate mints a different token and invalidates the previous one', async () => {
    const added = await runCli(['users', 'add', 'Ana', '--role', 'admin']);
    const first = extractToken(added);
    const id = (await readUsersFile(azizHome)).users[0]!.id;

    const rotated = await runCli(['users', 'rotate', id]);
    const second = extractToken(rotated);
    expect(second).not.toBe(first);

    const after = await readUsersFile(azizHome);
    expect(after.users[0]!.tokenHash).toBe(hashDashboardToken(second));
    expect(after.users[0]!.tokenHash).not.toBe(hashDashboardToken(first));
  });

  it('disable is a soft delete, enable undoes it, and set-role changes the role', async () => {
    await runCli(['users', 'add', 'Ana', '--role', 'admin']);
    await runCli(['users', 'add', 'Bob', '--role', 'viewer']);
    const bobId = (await readUsersFile(azizHome)).users[1]!.id;

    await runCli(['users', 'disable', bobId]);
    let file = await readUsersFile(azizHome);
    // The row survives — the audit trail must keep resolving the id.
    expect(file.users).toHaveLength(2);
    expect(file.users[1]!.disabledAt).toMatch(/^\d{4}-/);

    await runCli(['users', 'enable', bobId]);
    file = await readUsersFile(azizHome);
    expect(file.users[1]!.disabledAt).toBeUndefined();

    await runCli(['users', 'set-role', bobId, 'operator']);
    expect((await readUsersFile(azizHome)).users[1]!.role).toBe('operator');
  });

  it('refuses to demote or disable the last active admin', async () => {
    await runCli(['users', 'add', 'Ana', '--role', 'admin']);
    const anaId = (await readUsersFile(azizHome)).users[0]!.id;

    await expect(runCli(['users', 'set-role', anaId, 'viewer'])).rejects.toThrow(
      /dernier administrateur actif/,
    );
    await expect(runCli(['users', 'disable', anaId])).rejects.toThrow(
      /dernier administrateur actif/,
    );
    expect((await readUsersFile(azizHome)).users[0]!.role).toBe('admin');
  });

  it('reports an unknown id instead of throwing a stack trace', async () => {
    await expect(runCli(['users', 'rotate', '0'.repeat(16)])).rejects.toThrow(
      /utilisateur inconnu/,
    );
  });
});
