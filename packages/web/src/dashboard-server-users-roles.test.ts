/**
 * DashboardServer: dashboard users and roles.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createDashboardUser, findUserById, readUsersFile } from '@aziz/core';
import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import {
  DashboardServer,
  requiredRole,
  roleAllows,
  type MeApiResponse,
} from './dashboard-server.js';

import {
  setupDashboardHome,
  auditText,
  azizHome,
  createAgent,
  get,
  rawRequestWithBody,
  sendJson,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('utilisateurs & rôles', () => {
  /** Create a user through the real store and hand back its clear token. */
  async function makeUser(
    role: 'viewer' | 'operator' | 'admin',
    // Without the explicit annotation the default value narrows `name` to the
    // three role literals, and every caller passing a real person's name
    // (`makeUser('admin', 'ana')`) stops compiling.
    name: string = role,
  ): Promise<{ id: string; token: string }> {
    const created = await createDashboardUser(azizHome, { name, role, createdBy: 'root' });
    expect(created.ok).toBe(true);
    return { id: created.user!.id, token: created.token! };
  }

  /** One request authenticated by the `x-aziz-token` HEADER, like the real UI. */
  function asUser(
    server: DashboardServer,
    token: string,
    method: string,
    path: string,
    payload?: unknown,
  ): Promise<{ status: number; body: string }> {
    return rawRequestWithBody(
      server.port,
      path,
      method,
      {
        host: `127.0.0.1:${String(server.port)}`,
        'content-type': 'application/json',
        'x-aziz-token': token,
      },
      payload === undefined ? undefined : JSON.stringify(payload),
    );
  }

  it('requiredRole is fail-closed: reads are viewer, writes are operator, the sensitive ones are admin', () => {
    const seg = (path: string): string[] => path.split('/').filter((s) => s.length > 0);
    expect(requiredRole(seg('/api/agents'), 'GET')).toBe('viewer');
    expect(requiredRole(seg('/api/admin/audit'), 'GET')).toBe('viewer');
    expect(requiredRole(seg('/api/admin/deploy'), 'POST')).toBe('operator');
    expect(requiredRole(seg('/api/admin/policy'), 'POST')).toBe('operator');
    // Admin-only, in both directions for `users`.
    expect(requiredRole(seg('/api/admin/users'), 'GET')).toBe('admin');
    expect(requiredRole(seg('/api/admin/users/abcdef0123456789/rotate'), 'POST')).toBe('admin');
    expect(requiredRole(seg('/api/admin/dashboard/rotate-token'), 'POST')).toBe('admin');
    expect(requiredRole(seg('/api/admin/agents/archive'), 'POST')).toBe('admin');
    expect(requiredRole(seg('/api/admin/memory/consolidate'), 'POST')).toBe('admin');
    // An unknown mutating route is never open to a viewer.
    expect(requiredRole(seg('/api/admin/whatever'), 'POST')).toBe('operator');
    expect(roleAllows('viewer', 'operator')).toBe(false);
    expect(roleAllows('operator', 'admin')).toBe(false);
    expect(roleAllows('admin', 'admin')).toBe(true);
  });

  it('root (dashboard.token) stays an admin, and /api/me describes each role', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 49800,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const root = JSON.parse((await get(server, '/api/me')).body) as MeApiResponse;
      expect(root).toMatchObject({ id: 'root', name: 'root', role: 'admin' });
      expect(root.permissions.manageUsers).toBe(true);

      const viewer = await makeUser('viewer');
      const asViewer = JSON.parse(
        (await asUser(server, viewer.token, 'GET', '/api/me')).body,
      ) as MeApiResponse;
      expect(asViewer).toMatchObject({ id: viewer.id, name: 'viewer', role: 'viewer' });
      expect(asViewer.permissions).toEqual({
        mutate: false,
        manageUsers: false,
        rotateRootToken: false,
        archiveAgents: false,
        editDenyRules: false,
        consolidateMemory: false,
        // ADR-0011 : lire la liste des sauvegardes nomme des chemins absolus
        // et dit lesquelles sont en clair -- c'est-a-dire ou dorment les
        // secrets de la flotte. Reserve a `admin`, dans les DEUX sens.
        manageBackups: false,
      });

      const operator = await makeUser('operator');
      const asOperator = JSON.parse(
        (await asUser(server, operator.token, 'GET', '/api/me')).body,
      ) as MeApiResponse;
      expect(asOperator.permissions).toEqual({
        mutate: true,
        manageUsers: false,
        rotateRootToken: false,
        archiveAgents: false,
        editDenyRules: false,
        consolidateMemory: false,
        // ADR-0011 : lire la liste des sauvegardes nomme des chemins absolus
        // et dit lesquelles sont en clair -- c'est-a-dire ou dorment les
        // secrets de la flotte. Reserve a `admin`, dans les DEUX sens.
        manageBackups: false,
      });
    } finally {
      await server.stop();
    }
  });

  it('a viewer reads everything and writes nothing — and the refusal is audited with the actor', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 49801,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const viewer = await makeUser('viewer');

      // Reads: fine.
      expect((await asUser(server, viewer.token, 'GET', '/api/agents')).status).toBe(200);
      expect((await asUser(server, viewer.token, 'GET', '/api/admin/audit')).status).toBe(200);

      // Writes: 403, never 200 and never a silent no-op.
      const deploy = await asUser(server, viewer.token, 'POST', '/api/admin/deploy', {
        agent: 'leo',
      });
      expect(deploy.status).toBe(403);
      expect(JSON.parse(deploy.body)).toEqual({ error: 'droits insuffisants' });

      // Even the user LIST is refused: it names every human with access.
      expect((await asUser(server, viewer.token, 'GET', '/api/admin/users')).status).toBe(403);

      const trail = await auditText();
      expect(trail).toContain('admin.forbidden.refused');
      expect(trail).toContain(`"actor":"${viewer.id}"`);
      // The refusal happened BEFORE dispatch: no agent was deployed.
      expect(trail).not.toContain('"type":"admin.deploy"');
    } finally {
      await server.stop();
    }
  });

  it('an operator deploys but cannot manage users, rotate the root token, archive, consolidate or edit deny', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 49802,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const operator = await makeUser('operator');

      // An ordinary mutation reaches its handler (the host is not running, so
      // the ANSWER is `ok: false` -- what matters is that it was not a 403).
      const deploy = await asUser(server, operator.token, 'POST', '/api/admin/deploy', {
        agent: 'leo',
      });
      expect(deploy.status).not.toBe(403);

      // A non-`deny` policy patch is an operator's to make.
      const askPatch = await asUser(server, operator.token, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { addAsk: ['Bash(git push:*)'] },
      });
      expect(askPatch.status).toBe(200);

      // The five admin-only mutations.
      for (const [method, path, payload] of [
        ['GET', '/api/admin/users', undefined],
        ['POST', '/api/admin/users', { name: 'x', role: 'viewer' }],
        ['POST', '/api/admin/dashboard/rotate-token', {}],
        ['POST', '/api/admin/agents/archive', { agent: 'leo', confirmName: 'leo' }],
        ['POST', '/api/admin/memory/consolidate', { agent: 'leo' }],
      ] as const) {
        const res = await asUser(server, operator.token, method, path, payload);
        expect(`${method} ${path} -> ${String(res.status)}`).toBe(`${method} ${path} -> 403`);
      }

      // `deny` is body-shaped, so it is refused inside the handler -- with the
      // same 403 and the same audited refusal.
      const denyPatch = await asUser(server, operator.token, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { addDeny: ['Bash(rm -rf:*)'] },
      });
      expect(denyPatch.status).toBe(403);
      expect(await auditText()).toContain('regles deny reservees aux administrateurs');

      // The root token still works and is still an admin.
      const rootPatch = await sendJson(server, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { addDeny: ['Bash(rm -rf:*)'] },
      });
      expect(rootPatch.status).toBe(200);
    } finally {
      await server.stop();
    }
  });

  it('an admin user manages users end to end, and every line names the actor', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 49803,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const admin = await makeUser('admin', 'ana');

      // Create.
      const created = await asUser(server, admin.token, 'POST', '/api/admin/users', {
        name: 'bob',
        email: 'bob@example.com',
        role: 'operator',
      });
      expect(created.status).toBe(200);
      const createdBody = JSON.parse(created.body) as {
        ok: boolean;
        user: { id: string; createdBy: string };
        token: string;
      };
      expect(createdBody.ok).toBe(true);
      expect(createdBody.user.createdBy).toBe(admin.id);
      expect(createdBody.token).toMatch(/^[0-9a-f]{32}$/);

      // The clear token is in the RESPONSE and nowhere else.
      expect(await auditText()).not.toContain(createdBody.token);
      expect(await readFile(join(azizHome, 'users.json'), 'utf8')).not.toContain(createdBody.token);

      // Bob's token works, and is an operator.
      const bobMe = JSON.parse(
        (await asUser(server, createdBody.token, 'GET', '/api/me')).body,
      ) as MeApiResponse;
      expect(bobMe.role).toBe('operator');

      // List never carries a hash.
      const list = await asUser(server, admin.token, 'GET', '/api/admin/users');
      expect(list.status).toBe(200);
      expect(list.body).not.toContain('tokenHash');

      // Role change.
      expect(
        (
          await asUser(
            server,
            admin.token,
            'POST',
            `/api/admin/users/${createdBody.user.id}/role`,
            {
              role: 'viewer',
            },
          )
        ).status,
      ).toBe(200);

      // Disable -> the token stops working on the very next request.
      expect(
        (
          await asUser(
            server,
            admin.token,
            'POST',
            `/api/admin/users/${createdBody.user.id}/disable`,
            {},
          )
        ).status,
      ).toBe(200);
      expect((await asUser(server, createdBody.token, 'GET', '/api/me')).status).toBe(401);

      // Enable -> it works again.
      expect(
        (
          await asUser(
            server,
            admin.token,
            'POST',
            `/api/admin/users/${createdBody.user.id}/enable`,
            {},
          )
        ).status,
      ).toBe(200);
      expect((await asUser(server, createdBody.token, 'GET', '/api/me')).status).toBe(200);

      // Rotation invalidates the previous token.
      const rotated = await asUser(
        server,
        admin.token,
        'POST',
        `/api/admin/users/${createdBody.user.id}/rotate`,
        {},
      );
      expect(rotated.status).toBe(200);
      const rotatedToken = (JSON.parse(rotated.body) as { token: string }).token;
      expect((await asUser(server, createdBody.token, 'GET', '/api/me')).status).toBe(401);
      expect((await asUser(server, rotatedToken, 'GET', '/api/me')).status).toBe(200);

      // `DELETE` is a SOFT delete: the row survives for the audit trail.
      expect(
        (await asUser(server, admin.token, 'DELETE', `/api/admin/users/${createdBody.user.id}`))
          .status,
      ).toBe(200);
      const after = await readUsersFile(azizHome);
      expect(findUserById(after, createdBody.user.id)?.disabledAt).toMatch(/^\d{4}-/);

      // The last active admin cannot be demoted.
      const refusal = await asUser(
        server,
        admin.token,
        'POST',
        `/api/admin/users/${admin.id}/role`,
        {
          role: 'viewer',
        },
      );
      expect(refusal.status).toBe(400);
      expect((JSON.parse(refusal.body) as { error: string }).error).toContain(
        'dernier administrateur actif',
      );

      const trail = await auditText();
      for (const type of [
        'admin.users.created',
        'admin.users.role',
        'admin.users.disabled',
        'admin.users.enabled',
        'admin.users.rotated',
      ]) {
        expect(trail).toContain(type);
      }
      expect(trail).toContain(`"actor":"${admin.id}"`);
    } finally {
      await server.stop();
    }
  });

  it('rejects a wrong token, an unknown id and an unknown action without leaking which is which', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 49804,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const admin = await makeUser('admin', 'ana');
      // A token of the right SHAPE that belongs to nobody.
      expect((await asUser(server, 'f'.repeat(32), 'GET', '/api/me')).status).toBe(401);
      // A `?token=` that is present but wrong never falls back to the header.
      const mixed = await rawRequestWithBody(
        server.port,
        `/api/me?token=${'0'.repeat(32)}`,
        'GET',
        { host: `127.0.0.1:${String(server.port)}`, 'x-aziz-token': admin.token },
        undefined,
      );
      expect(mixed.status).toBe(401);
      // An id that is not shaped like one is a 404, not a 500.
      expect(
        (await asUser(server, admin.token, 'POST', '/api/admin/users/../../etc/rotate', {})).status,
      ).toBe(404);
      expect(
        (await asUser(server, admin.token, 'POST', `/api/admin/users/${admin.id}/nope`, {})).status,
      ).toBe(404);
      // Wrong method on a real path.
      expect((await asUser(server, admin.token, 'PUT', '/api/admin/users', {})).status).toBe(405);
    } finally {
      await server.stop();
    }
  });

  it('stamps lastSeenAt for a real user and leaves root alone', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 49805,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const viewer = await makeUser('viewer');
      expect((await asUser(server, viewer.token, 'GET', '/api/me')).status).toBe(200);
      // The stamp is fire-and-forget; `stop()` waits for it below, so read
      // after the server has settled.
      await server.stop();
      const file = await readUsersFile(azizHome);
      expect(findUserById(file, viewer.id)?.lastSeenAt).toMatch(/^\d{4}-/);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Workflows (lot 2). Routes only -- the full dashboard page is lot 4.
// ---------------------------------------------------------------------------

/** A minimal, VALID definition installed straight into `$AZIZ_HOME/workflows/`. */
