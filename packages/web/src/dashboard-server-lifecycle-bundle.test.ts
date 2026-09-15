/**
 * DashboardServer: agent lifecycle, the React bundle, per-agent tier.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseAgentConfig } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { agentRoot, webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  azizHome,
  createAgent,
  get,
  getJson,
  pathExistsOnDisk,
  rawRequest,
  sendJson,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: cycle de vie des agents', () => {
  /** Cree une vraie tache inachevee assignee a `agent`, par les vraies routes company. */
  async function createUnfinishedTask(server: DashboardServer, agent: string): Promise<string> {
    const goal = JSON.parse(
      (
        await sendJson(server, 'POST', '/api/admin/company/goal', {
          title: 'Objectif',
          why: 'pourquoi',
        })
      ).body,
    ) as { id: string };
    const project = JSON.parse(
      (
        await sendJson(server, 'POST', '/api/admin/company/project', {
          goalId: goal.id,
          title: 'Projet',
        })
      ).body,
    ) as { id: string };
    const task = JSON.parse(
      (
        await sendJson(server, 'POST', '/api/admin/company/task', {
          projectId: project.id,
          title: 'Tache en cours',
          assignee: agent,
        })
      ).body,
    ) as { id: string };
    return task.id;
  }

  it('refuse une archive dont confirmName ne correspond pas, et le journalise', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47460,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/agents/archive', {
        agent: 'leo',
        confirmName: 'Leo',
      });
      expect(res.status).toBe(400);
      expect(await pathExistsOnDisk(agentRoot(azizHome, 'leo'))).toBe(true);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.agent.archived.refused');
    } finally {
      await server.stop();
    }
  });

  it('404 sur un agent inconnu (archive, identity, avatar)', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 47461,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect(
        (
          await sendJson(server, 'POST', '/api/admin/agents/archive', {
            agent: 'fantome',
            confirmName: 'fantome',
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await sendJson(server, 'POST', '/api/admin/identity', {
            agent: 'fantome',
            patch: { title: 'x' },
          })
        ).status,
      ).toBe(404);
      expect(
        (await sendJson(server, 'POST', '/api/admin/avatar', { agent: 'fantome' })).status,
      ).toBe(404);
    } finally {
      await server.stop();
    }
  });

  it('archive, liste, restaure -- avec la note automatique sur la tache inachevee', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47462,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const taskId = await createUnfinishedTask(server, 'leo');

      const archived = await sendJson(server, 'POST', '/api/admin/agents/archive', {
        agent: 'leo',
        confirmName: 'leo',
        reason: 'fin de mission',
      });
      expect(archived.status).toBe(200);
      const archivedBody = JSON.parse(archived.body) as { ok: boolean; archivedTo?: string };
      expect(archivedBody.ok).toBe(true);
      expect(await pathExistsOnDisk(agentRoot(azizHome, 'leo'))).toBe(false);
      expect(await getJson<unknown[]>(server, '/api/agents')).toEqual([]);

      const marker = JSON.parse(
        await readFile(join(archivedBody.archivedTo!, 'ARCHIVED.json'), 'utf8'),
      ) as { name: string; by: string; reason?: string };
      expect(marker).toMatchObject({ name: 'leo', by: 'admin', reason: 'fin de mission' });

      const detail = await getJson<{ notes: { note: string }[] }>(
        server,
        `/api/admin/company/task?id=${taskId}`,
      );
      expect(detail.notes.map((n) => n.note)).toContain('agent archivé');

      const entries = await getJson<{ name: string; archivedAt: string; path: string }[]>(
        server,
        '/api/admin/agents/archived',
      );
      expect(entries).toHaveLength(1);
      expect(entries[0]?.name).toBe('leo');

      const dir = entries[0]!.path.split('/').pop()!;
      const restored = await sendJson(server, 'POST', '/api/admin/agents/restore', { dir });
      expect(restored.status).toBe(200);
      expect(await pathExistsOnDisk(agentRoot(azizHome, 'leo'))).toBe(true);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.agent.archived');
      expect(auditRaw).toContain('admin.agent.restored');
    } finally {
      await server.stop();
    }
  });

  it('refuse une restauration qui ecraserait un agent vivant', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47463,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const archived = JSON.parse(
        (
          await sendJson(server, 'POST', '/api/admin/agents/archive', {
            agent: 'leo',
            confirmName: 'leo',
          })
        ).body,
      ) as { archivedTo: string };
      if (!(await createAgent('leo'))) return;

      const dir = archived.archivedTo.split('/').pop()!;
      const res = await sendJson(server, 'POST', '/api/admin/agents/restore', { dir });
      expect(res.status).toBe(400);
      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.agent.restored.refused');
    } finally {
      await server.stop();
    }
  });

  it('duplique un agent : cles neuves, agent.yaml valide, aucun jeton Slack', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47464,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/agents/duplicate', {
        source: 'leo',
        name: 'mia',
        firstName: 'Mia',
      });
      expect(res.status).toBe(200);
      const body = JSON.parse(res.body) as { ok: boolean; messages: string[] };
      expect(body.ok, body.messages.join('; ')).toBe(true);

      const sourcePaths = webAgentPaths(azizHome, 'leo');
      const clonePaths = webAgentPaths(azizHome, 'mia');
      const cloneYaml = await readFile(clonePaths.agentYaml, 'utf8');
      const clone = parseAgentConfig(cloneYaml);
      expect(clone.name).toBe('mia');
      expect(clone.identity.email).toBe('mia@example.com');
      expect(cloneYaml).not.toContain('SLACK_BOT_TOKEN');
      expect((await readFile(clonePaths.ageKey, 'utf8')).trim()).not.toBe(
        (await readFile(sourcePaths.ageKey, 'utf8')).trim(),
      );

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.agent.duplicated');
    } finally {
      await server.stop();
    }
  });

  it('met a jour l identite, refuse un email invalide sans ecrire, regenere l avatar', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47465,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const paths = webAgentPaths(azizHome, 'leo');
      const avatarBefore = await readFile(join(agentRoot(azizHome, 'leo'), 'avatar.svg'), 'utf8');

      const ok = await sendJson(server, 'POST', '/api/admin/identity', {
        agent: 'leo',
        patch: { display_name: 'Zoe Martin', title: 'Directrice technique' },
      });
      expect(ok.status).toBe(200);
      const okBody = JSON.parse(ok.body) as { ok: boolean; messages: string[] };
      expect(okBody.messages.join(' ')).toContain('aziz restart leo');
      const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
      expect(config.identity.display_name).toBe('Zoe Martin');
      expect(config.identity.title).toBe('Directrice technique');

      const unchanged = await readFile(paths.agentYaml, 'utf8');
      const bad = await sendJson(server, 'POST', '/api/admin/identity', {
        agent: 'leo',
        patch: { email: 'pas-un-email' },
      });
      expect(bad.status).toBe(400);
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(unchanged);

      const avatar = await sendJson(server, 'POST', '/api/admin/avatar', { agent: 'leo' });
      expect(avatar.status).toBe(200);
      const avatarAfter = await readFile(join(agentRoot(azizHome, 'leo'), 'avatar.svg'), 'utf8');
      expect(avatarAfter).not.toBe(avatarBefore);
      expect(avatarAfter).toContain('>ZM<');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.identity.updated');
      expect(auditRaw).toContain('admin.identity.updated.refused');
      expect(auditRaw).toContain('admin.avatar.regenerated');
    } finally {
      await server.stop();
    }
  });
});

/**
 * `GET /` serves the React bundle built by `@aziz/dashboard-ui` and `GET
 * /assets/*` its hashed output -- there is no other HTML route. These
 * tests use a REAL dist directory on disk (a temp one, pointed at by
 * `AZIZ_DASHBOARD_UI_DIST`) rather than a mocked filesystem: the thing under
 * test is precisely how the server reads real files, resolves real paths, and
 * refuses to walk out of them.
 */
describe('DashboardServer: the React bundle at /', () => {
  let distDir: string;
  const prevDist = process.env['AZIZ_DASHBOARD_UI_DIST'];

  /** A dist that looks exactly like Vite's output, placeholders included. */
  async function writeFixtureDist(): Promise<void> {
    await mkdir(join(distDir, 'assets'), { recursive: true });
    await writeFile(
      join(distDir, 'index.html'),
      [
        '<!doctype html>',
        '<html lang="fr" class="dark"><head>',
        '<meta property="csp-nonce" nonce="__AZIZ_CSP_NONCE__">',
        '<script type="module" crossorigin src="./assets/index-abc123.js" nonce="__AZIZ_CSP_NONCE__"></script>',
        '<link rel="stylesheet" crossorigin href="./assets/index-def456.css" nonce="__AZIZ_CSP_NONCE__">',
        '</head><body><div id="root"></div></body></html>',
      ].join('\n'),
      'utf8',
    );
    await writeFile(join(distDir, 'assets', 'index-abc123.js'), 'export const x = 1;\n', 'utf8');
    await writeFile(join(distDir, 'assets', 'index-def456.css'), '.a{color:red}\n', 'utf8');
  }

  beforeEach(async () => {
    distDir = await mkdtemp(join(tmpdir(), 'aziz-ui-dist-'));
    process.env['AZIZ_DASHBOARD_UI_DIST'] = distDir;
  });

  afterEach(async () => {
    if (prevDist === undefined) delete process.env['AZIZ_DASHBOARD_UI_DIST'];
    else process.env['AZIZ_DASHBOARD_UI_DIST'] = prevDist;
    await rm(distDir, { recursive: true, force: true });
  });

  it('serves index.html with the SAME fresh nonce on every marked tag, and a CSP that matches it', async () => {
    await writeFixtureDist();
    const server = new DashboardServer({ azizHome, port: 47610 });
    await server.start();
    try {
      const { status, body, resHeaders } = await get(server, '/');
      expect(status).toBe(200);
      expect(resHeaders['content-type']).toContain('text/html');

      // The placeholder is fully consumed -- no tag was missed.
      expect(body).not.toContain('__AZIZ_CSP_NONCE__');

      const nonces = [...body.matchAll(/nonce="([^"]+)"/g)].map((m) => m[1]);
      // One per marked tag in the fixture: meta, script, stylesheet.
      expect(nonces).toHaveLength(3);
      expect(new Set(nonces).size).toBe(1);
      const nonce = nonces[0]!;
      expect(nonce.length).toBeGreaterThan(16);

      const csp = String(resHeaders['content-security-policy']);
      expect(csp).toContain(`script-src 'nonce-${nonce}'`);
      expect(csp).toContain(`style-src 'self' 'nonce-${nonce}'`);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      // The strict policy must never re-open inline script.
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("'unsafe-eval'");
    } finally {
      await server.stop();
    }
  });

  it('mints a DIFFERENT nonce on every request', async () => {
    await writeFixtureDist();
    const server = new DashboardServer({ azizHome, port: 47611 });
    await server.start();
    try {
      const first = await get(server, '/');
      const second = await get(server, '/');
      const nonceOf = (b: string): string => /nonce="([^"]+)"/.exec(b)![1]!;
      expect(nonceOf(first.body)).not.toBe(nonceOf(second.body));
    } finally {
      await server.stop();
    }
  });

  it('serves hashed assets with the right content type and an immutable cache', async () => {
    await writeFixtureDist();
    const server = new DashboardServer({ azizHome, port: 47612 });
    await server.start();
    try {
      const js = await get(server, '/assets/index-abc123.js');
      expect(js.status).toBe(200);
      expect(js.body).toBe('export const x = 1;\n');
      expect(js.resHeaders['content-type']).toContain('text/javascript');
      expect(js.resHeaders['cache-control']).toBe('public, max-age=31536000, immutable');

      const css = await get(server, '/assets/index-def456.css');
      expect(css.status).toBe(200);
      expect(css.resHeaders['content-type']).toContain('text/css');
    } finally {
      await server.stop();
    }
  });

  it('404s an unknown asset, a directory, and every traversal attempt -- and never lists a directory', async () => {
    await writeFixtureDist();
    const server = new DashboardServer({ azizHome, port: 47613 });
    await server.start();
    try {
      for (const path of [
        '/assets/nope.js',
        '/assets/',
        '/assets/..%2f..%2fetc%2fpasswd',
        '/assets/../index.html',
        '/assets/%2e%2e/index.html',
        '/assets/sub/../../index.html',
      ]) {
        const res = await get(server, path);
        expect(res.status, `${path} must not be served`).toBe(404);
        expect(res.body).not.toContain('<!doctype html>');
        expect(res.body).not.toContain('index-abc123');
      }
    } finally {
      await server.stop();
    }
  });

  it('answers a readable 503 -- never a crash -- when the bundle has not been built', async () => {
    // distDir exists but is empty: exactly a fresh clone, where dist/ is
    // gitignored build output.
    const server = new DashboardServer({ azizHome, port: 47614 });
    await server.start();
    try {
      const { status, body } = await get(server, '/');
      expect(status).toBe(503);
      expect(body).toContain('pnpm --filter @aziz/dashboard-ui build');

      // The rest of the dashboard is unaffected by a missing front-end build.
      const agents = await get(server, '/api/agents');
      expect(agents.status).toBe(200);
      const health = await get(server, '/healthz');
      expect(health.status).toBeLessThan(600);
    } finally {
      await server.stop();
    }
  });

  it('serves the bundle to anyone on 127.0.0.1, and no DATA to anyone without a token', async () => {
    await writeFixtureDist();
    const server = new DashboardServer({ azizHome, port: 47615 });
    await server.start();
    try {
      // The DOCUMENT is public code with no fleet data in it (lot
      // « Utilisateurs & rôles »): it has to be, or the login screen could
      // not be served to somebody who has no token yet -- and a reload, whose
      // document request carries no credential now that the token lives in
      // `sessionStorage` rather than the address bar, would be a logout.
      const page = await rawRequest(server.port, '/', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(page.status, '/ without a token').toBe(200);
      // A wrong token gets the same page -- and the same login form.
      const wrong = await rawRequest(server.port, `/?token=${'0'.repeat(32)}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(wrong.status, '/ with a wrong token').toBe(200);

      // The hashed bundle assets are public for the same reason: the browser
      // fetches them from the HTML's src/href, which carries no token. (Found
      // live: the first React deploy rendered blank on a 401'd module script.)
      const asset = await rawRequest(server.port, '/assets/index-abc123.js', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(asset.status, 'asset without a token').toBe(200);

      // DATA is another matter entirely: still 401 without a token.
      const data = await rawRequest(server.port, '/api/agents', {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(data.status, '/api/agents without a token').toBe(401);
      const badData = await rawRequest(server.port, `/api/agents?token=${'0'.repeat(32)}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(badData.status, '/api/agents with a wrong token').toBe(401);

      // A foreign Host (DNS rebinding) is refused before routing, for the
      // public routes as much as for the gated ones.
      const assetRebind = await rawRequest(server.port, '/assets/index-abc123.js', {
        host: 'evil.example.com',
      });
      expect(assetRebind.status, 'asset from a foreign Host').toBe(403);
      const rebind = await rawRequest(server.port, `/?token=${server.token}`, {
        host: 'evil.example.com',
      });
      expect(rebind.status).toBe(403);
    } finally {
      await server.stop();
    }
  });
});

/**
 * The per-agent MODEL choice: `POST /api/admin/tier` writes `agent.yaml`'s
 * `tier` / `tier_conversation`, which `@aziz/agent-host` resolves to a real
 * Claude model (`MODEL_BY_TIER`) at spawn. Real agent, real CLI-built
 * `agent.yaml`, real admin actions, real file on disk -- no mocks.
 */
describe('DashboardServer: POST /api/admin/tier (per-agent model)', () => {
  it('changes the tier, refuses an invalid one, and journals both', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 47620,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const paths = webAgentPaths(azizHome, 'leo');

      // The tier the CLI wrote is what the summary reports.
      const before = await getJson<{ available: boolean; tier?: string }>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(before.available).toBe(true);
      expect(before.tier).toBeDefined();

      // Change the default tier.
      const ok = await sendJson(server, 'POST', '/api/admin/tier', {
        agent: 'leo',
        patch: { tier: 'fast' },
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ ok: true });

      // It really landed in agent.yaml, and it really parses.
      const yamlAfter = await readFile(paths.agentYaml, 'utf8');
      expect(yamlAfter).toMatch(/^tier:\s*fast$/m);
      expect(() => parseAgentConfig(yamlAfter)).not.toThrow();

      // And the API reads it back.
      const after = await getJson<{ tier?: string; tierConversation?: string }>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(after.tier).toBe('fast');

      // The conversation tier is a SEPARATE key: setting it must not touch `tier`.
      const conv = await sendJson(server, 'POST', '/api/admin/tier', {
        agent: 'leo',
        patch: { tier_conversation: 'high' },
      });
      expect(conv.status).toBe(200);
      const both = await getJson<{ tier?: string; tierConversation?: string }>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(both.tier).toBe('fast');
      expect(both.tierConversation).toBe('high');

      // An invalid tier is refused, and nothing is written.
      const unchanged = await readFile(paths.agentYaml, 'utf8');
      const bad = await sendJson(server, 'POST', '/api/admin/tier', {
        agent: 'leo',
        patch: { tier: 'ultra' },
      });
      expect(bad.status).toBe(400);
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(unchanged);

      // A missing agent is refused too.
      const missing = await sendJson(server, 'POST', '/api/admin/tier', {
        agent: 'nobody',
        patch: { tier: 'fast' },
      });
      expect(missing.status).toBe(400);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.tier.updated');
      expect(auditRaw).toContain('admin.tier.updated.refused');
    } finally {
      await server.stop();
    }
  });

  it('is 404 (not 405) when the dashboard was launched without admin actions', async () => {
    const server = new DashboardServer({ azizHome, port: 47621 });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/tier', {
        agent: 'leo',
        patch: { tier: 'fast' },
      });
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: 'route inconnue' });
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Audit fixes: the ten defects found on the live dashboard. Every test below
// drives the REAL server against real journals / a real company database.
// ---------------------------------------------------------------------------
