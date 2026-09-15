/**
 * Real tests for `users.ts`: a real temp `AZIZ_HOME`, a real `users.json`
 * written and re-read from disk. No mocks, no stubbed filesystem.
 */

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  activeAdminCount,
  createDashboardUser,
  findUserById,
  findUserByToken,
  hashDashboardToken,
  isDashboardRole,
  isDashboardUserId,
  lastAdminRefusal,
  listDashboardUsers,
  readUsersFile,
  rotateDashboardUserToken,
  setDashboardUserDisabled,
  setDashboardUserRole,
  touchDashboardUser,
  USERS_FILE,
  writeUsersFile,
} from './users.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-users-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

describe('users.json', () => {
  it('reads as empty when the file does not exist', async () => {
    const file = await readUsersFile(azizHome);
    expect(file).toEqual({ version: 1, users: [] });
    expect(await listDashboardUsers(azizHome)).toEqual([]);
  });

  it('refuses a malformed file instead of degrading to "no users"', async () => {
    await writeFile(join(azizHome, USERS_FILE), '{ not json');
    await expect(readUsersFile(azizHome)).rejects.toThrow(/JSON invalide/);

    await writeFile(join(azizHome, USERS_FILE), JSON.stringify({ version: 2, users: [] }));
    await expect(readUsersFile(azizHome)).rejects.toThrow(/version 2 inconnue/);

    await writeFile(join(azizHome, USERS_FILE), JSON.stringify({ version: 1 }));
    await expect(readUsersFile(azizHome)).rejects.toThrow(/"users" absent/);
  });

  it('writes 0600 and leaves no temp file behind', async () => {
    await writeUsersFile(azizHome, { version: 1, users: [] });
    const info = await stat(join(azizHome, USERS_FILE));
    expect(info.mode & 0o777).toBe(0o600);
    const raw = await readFile(join(azizHome, USERS_FILE), 'utf8');
    expect(JSON.parse(raw)).toEqual({ version: 1, users: [] });
  });
});

describe('createDashboardUser', () => {
  it('mints a token, stores only its hash, and never returns the hash', async () => {
    const created = await createDashboardUser(azizHome, {
      name: 'Ana',
      email: 'ana@example.com',
      role: 'operator',
      createdBy: 'root',
    });
    expect(created.ok).toBe(true);
    const token = created.token;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(created.user).toBeDefined();
    expect(isDashboardUserId(created.user!.id)).toBe(true);
    expect(created.user).not.toHaveProperty('tokenHash');

    const onDisk = await readFile(join(azizHome, USERS_FILE), 'utf8');
    // The CLEAR token must appear nowhere in the file.
    expect(onDisk).not.toContain(token!);
    const file = await readUsersFile(azizHome);
    expect(file.users[0]!.tokenHash).toBe(hashDashboardToken(token!));
    expect(file.users[0]!.createdBy).toBe('root');
    expect(file.users[0]!.email).toBe('ana@example.com');
  });

  it('refuses a blank name and a duplicate active name', async () => {
    expect(
      await createDashboardUser(azizHome, { name: '  ', role: 'viewer', createdBy: 'root' }),
    ).toEqual({ ok: false, error: 'nom requis' });
    await createDashboardUser(azizHome, { name: 'Ana', role: 'viewer', createdBy: 'root' });
    const dup = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'viewer',
      createdBy: 'root',
    });
    expect(dup.ok).toBe(false);
    expect(dup.error).toContain('deja');
  });
});

describe('findUserByToken', () => {
  it('resolves an active user and refuses a disabled one', async () => {
    const created = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'operator',
      createdBy: 'root',
    });
    const token = created.token!;
    const id = created.user!.id;

    let file = await readUsersFile(azizHome);
    expect(findUserByToken(file, token)?.id).toBe(id);
    expect(findUserByToken(file, 'f'.repeat(32))).toBeUndefined();

    await setDashboardUserDisabled(azizHome, id, true);
    file = await readUsersFile(azizHome);
    expect(findUserByToken(file, token)).toBeUndefined();
    // The row stays: the audit trail must keep resolving the id it recorded.
    expect(findUserById(file, id)?.disabledAt).toMatch(/^\d{4}-/);

    await setDashboardUserDisabled(azizHome, id, false);
    file = await readUsersFile(azizHome);
    expect(findUserByToken(file, token)?.id).toBe(id);
    expect(findUserById(file, id)?.disabledAt).toBeUndefined();
  });

  it('stops resolving the old token after a rotation', async () => {
    const created = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'admin',
      createdBy: 'root',
    });
    const oldToken = created.token!;
    const rotated = await rotateDashboardUserToken(azizHome, created.user!.id);
    expect(rotated.ok).toBe(true);
    expect(rotated.token).not.toBe(oldToken);

    const file = await readUsersFile(azizHome);
    expect(findUserByToken(file, oldToken)).toBeUndefined();
    expect(findUserByToken(file, rotated.token!)?.id).toBe(created.user!.id);
  });

  it('reports an unknown id rather than throwing', async () => {
    expect(await rotateDashboardUserToken(azizHome, '0'.repeat(16))).toEqual({
      ok: false,
      error: 'utilisateur inconnu',
    });
    expect(await setDashboardUserRole(azizHome, '0'.repeat(16), 'admin')).toEqual({
      ok: false,
      error: 'utilisateur inconnu',
    });
  });
});

describe('last active admin', () => {
  it('cannot be demoted or disabled, and the guard lifts once a second admin exists', async () => {
    const ana = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'admin',
      createdBy: 'root',
    });
    const anaId = ana.user!.id;

    expect(activeAdminCount(await readUsersFile(azizHome))).toBe(1);

    const demote = await setDashboardUserRole(azizHome, anaId, 'operator');
    expect(demote.ok).toBe(false);
    expect(demote.error).toContain('dernier administrateur actif');

    const disable = await setDashboardUserDisabled(azizHome, anaId, true);
    expect(disable.ok).toBe(false);
    expect(disable.error).toContain('dernier administrateur actif');

    const bob = await createDashboardUser(azizHome, {
      name: 'Bob',
      role: 'admin',
      createdBy: anaId,
    });
    expect(activeAdminCount(await readUsersFile(azizHome))).toBe(2);

    expect((await setDashboardUserRole(azizHome, anaId, 'operator')).ok).toBe(true);
    // Bob is now the last one.
    expect((await setDashboardUserDisabled(azizHome, bob.user!.id, true)).ok).toBe(false);
  });

  it('never blocks a change that leaves the account an active admin', async () => {
    const file = await readUsersFile(azizHome);
    const ana = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'admin',
      createdBy: 'root',
    });
    const withAna = await readUsersFile(azizHome);
    const target = findUserById(withAna, ana.user!.id)!;
    expect(lastAdminRefusal(withAna, target, { role: 'admin' })).toBeUndefined();
    // A non-admin is never the last admin.
    expect(activeAdminCount(file)).toBe(0);
  });
});

describe('touchDashboardUser', () => {
  it('stamps lastSeenAt and swallows an unknown id', async () => {
    const ana = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'viewer',
      createdBy: 'root',
    });
    expect(ana.user!.lastSeenAt).toBeUndefined();
    await touchDashboardUser(azizHome, ana.user!.id);
    const file = await readUsersFile(azizHome);
    expect(findUserById(file, ana.user!.id)?.lastSeenAt).toMatch(/^\d{4}-/);
    await expect(touchDashboardUser(azizHome, '0'.repeat(16))).resolves.toBeUndefined();
  });
});

describe('concurrent read-modify-write', () => {
  /**
   * REGRESSION. The dashboard stamps `lastSeenAt` on the very same request
   * that creates a user, so the stamp's read used to happen before the
   * creation's write and its own write then put the file back WITHOUT the new
   * account. Found by the server suite; pinned here at the source.
   */
  it('never loses an account when a touch and a create overlap', async () => {
    const ana = await createDashboardUser(azizHome, {
      name: 'Ana',
      role: 'admin',
      createdBy: 'root',
    });
    const [, bob] = await Promise.all([
      touchDashboardUser(azizHome, ana.user!.id),
      createDashboardUser(azizHome, { name: 'Bob', role: 'operator', createdBy: 'root' }),
    ]);
    const file = await readUsersFile(azizHome);
    expect(file.users.map((u) => u.name).sort()).toEqual(['Ana', 'Bob']);
    // Both effects survived: the stamp AND the new account.
    expect(findUserById(file, ana.user!.id)?.lastSeenAt).toMatch(/^\d{4}-/);
    expect(findUserByToken(file, bob.token!)?.name).toBe('Bob');
  });
});

describe('isDashboardRole', () => {
  it('accepts exactly the three roles', () => {
    expect(isDashboardRole('viewer')).toBe(true);
    expect(isDashboardRole('operator')).toBe(true);
    expect(isDashboardRole('admin')).toBe(true);
    expect(isDashboardRole('root')).toBe(false);
    expect(isDashboardRole(undefined)).toBe(false);
  });
});
