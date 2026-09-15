/**
 * DashboardServer: persona, skills, capabilities, integrations, restart.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildAgentSystemPrompt } from '@aziz/agent-host';
import { parseAgentConfig } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { agentRoot, webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  networkReachable,
  azizHome,
  claudeAvailable,
  createAgent,
  get,
  getJson,
  pathExistsOnDisk,
  processAlive,
  sendJson,
  waitFor,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: GET/PUT /api/admin/persona', () => {
  it('roundtrips persona and voiceMd: re-reads both files, .bak present for voice.md', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    await writeFile(paths.voiceMd, 'ancienne voix', 'utf8');

    const server = new DashboardServer({
      azizHome,
      port: 43400,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const before = await getJson<{ persona: string; voiceMd: string }>(
        server,
        '/api/admin/persona?agent=leo',
      );
      expect(before.voiceMd).toBe('ancienne voix');
      expect(before.persona.length).toBeGreaterThan(0);

      const put = await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'Nouvelle persona, testee de bout en bout.',
        voiceMd: 'Nouvelle voix, testee de bout en bout.',
      });
      expect(put.status).toBe(200);
      expect(JSON.parse(put.body)).toEqual({ ok: true });

      const after = await getJson<{ persona: string; voiceMd: string }>(
        server,
        '/api/admin/persona?agent=leo',
      );
      expect(after.persona.trim()).toBe('Nouvelle persona, testee de bout en bout.');
      expect(after.voiceMd).toBe('Nouvelle voix, testee de bout en bout.');

      const agentDir = agentRoot(azizHome, 'leo');
      const files = await readdir(agentDir);
      expect(files.some((f) => f.startsWith('voice.md.') && f.endsWith('.bak'))).toBe(true);
      expect(files.some((f) => f.startsWith('agent.yaml.') && f.endsWith('.bak'))).toBe(true);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.persona.updated');
      // Content itself is never journaled, only which fields changed.
      expect(auditRaw).not.toContain('Nouvelle persona, testee de bout en bout.');
      expect(auditRaw).not.toContain('Nouvelle voix, testee de bout en bout.');
      const auditLine = auditRaw.split('\n').find((line) => line.includes('admin.persona.updated'));
      expect(auditLine).toBeDefined();
      const parsedAudit = JSON.parse(auditLine!) as { data: { fields: string[] } };
      expect(parsedAudit.data.fields.sort()).toEqual(['persona', 'voiceMd']);
    } finally {
      await server.stop();
    }
  });

  it('refuses a persona edit when agent.yaml is already malformed, without writing anything, and journals the refusal', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const corrupted = 'not: [valid\n  - broken';
    await writeFile(paths.agentYaml, corrupted, 'utf8');

    const server = new DashboardServer({
      azizHome,
      port: 43402,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'Peu importe.',
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error?: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBeDefined();

      const stillCorrupted = await readFile(paths.agentYaml, 'utf8');
      expect(stillCorrupted).toBe(corrupted);

      // Nothing was WRITTEN, but the refusal itself IS journaled (M3), never
      // the malformed YAML content -- only the agent name and the reason.
      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.persona.updated.refused');
      expect(auditRaw).not.toContain('admin.persona.updated"');
    } finally {
      await server.stop();
    }
  });

  it('404s an unknown agent on GET, 400 on a missing agent/body', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43404,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await get(server, '/api/admin/persona?agent=ghost')).status).toBe(404);
      expect((await get(server, '/api/admin/persona')).status).toBe(400);
      expect((await sendJson(server, 'PUT', '/api/admin/persona', { agent: 'leo' })).status).toBe(
        400,
      );
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/persona/preview', () => {
  it('equals buildAgentSystemPrompt called directly on the same agent.yaml/voice.md, and carries the persona plus runtime-injected markers', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    await writeFile(paths.voiceMd, 'Reste concis.', 'utf8');

    const server = new DashboardServer({
      azizHome,
      port: 43406,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await getJson<{ prompt: string }>(server, '/api/admin/persona/preview?agent=leo');

      const yamlText = await readFile(paths.agentYaml, 'utf8');
      const config = parseAgentConfig(yamlText);
      const expected = buildAgentSystemPrompt(
        config,
        'Reste concis.',
        '[injecté par tour]',
        '[injecté par tour]',
      );

      expect(res.prompt).toBe(expected);
      expect(res.prompt).toContain('Reste concis.');
      expect(res.prompt).toContain('[injecté par tour]');
    } finally {
      await server.stop();
    }
  });

  it('404s an unknown agent, 400 with no agent', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43408,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await get(server, '/api/admin/persona/preview')).status).toBe(400);
      const unknownAgent = await get(server, '/api/admin/persona/preview?agent=ghost');
      expect(unknownAgent.status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/skills', () => {
  it('returns an empty installed list for an agent with no skills', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43430,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const result = await getJson<{
        installed: unknown[];
        lockPath: string;
      }>(server, '/api/admin/skills?agent=leo');
      expect(result.installed).toEqual([]);
      expect(result.lockPath).toContain('skills.lock.json');
    } finally {
      await server.stop();
    }
  });

  it('400s without an agent', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43432,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await get(server, '/api/admin/skills')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/skills/catalog', () => {
  it('serves the catalogue named by $AZIZ_SKILLS_CATALOG', async () => {
    // The shipped catalogue no longer carries the `zzmagictest` fixture (an
    // operator must not be offered a test skill), so this test injects the
    // catalogue it asserts on, through the override the resolver honours.
    const previous = process.env['AZIZ_SKILLS_CATALOG'];
    process.env['AZIZ_SKILLS_CATALOG'] = fileURLToPath(
      new URL('../../agent-host/test/skills-catalog.test.json', import.meta.url),
    );
    const server = new DashboardServer({
      azizHome,
      port: 43434,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const result = await getJson<{ entries: Array<{ name: string; repo: string }> }>(
        server,
        '/api/admin/skills/catalog',
      );
      expect(Array.isArray(result.entries)).toBe(true);
      expect(result.entries.some((entry) => entry.name === 'zzmagictest')).toBe(true);
    } finally {
      await server.stop();
      if (previous === undefined) delete process.env['AZIZ_SKILLS_CATALOG'];
      else process.env['AZIZ_SKILLS_CATALOG'] = previous;
    }
  });
});

describe('DashboardServer: POST /api/admin/skills/acquire and /remove', () => {
  it('refuses an off-catalogue name (400, refusal journaled, nothing installed)', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43436,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/skills/acquire', {
        agent: 'leo',
        name: 'not-in-the-catalogue-at-all',
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain('catalogue');

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.skills.acquired.refused');
    } finally {
      await server.stop();
    }
  });

  it('400s missing agent/name on both routes', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43438,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/skills/acquire', {})).status).toBe(400);
      expect((await sendJson(server, 'POST', '/api/admin/skills/remove', {})).status).toBe(400);
      const removeUnknown = await sendJson(server, 'POST', '/api/admin/skills/remove', {
        agent: 'leo',
        name: 'never-installed',
      });
      expect(removeUnknown.status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/capabilities', () => {
  it('roundtrip: patches capabilities, journals the changed fields, and the write is readable back', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const server = new DashboardServer({
      azizHome,
      port: 43440,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/capabilities', {
        agent: 'leo',
        patch: { code_exec: true, subagents: 'static' },
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean };
      expect(parsed.ok).toBe(true);

      const after = await readFile(paths.agentYaml, 'utf8');
      const config = parseAgentConfig(after);
      expect(config.capabilities.code_exec).toBe(true);
      expect(config.capabilities.subagents).toBe('static');

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.capabilities.updated');
    } finally {
      await server.stop();
    }
  });

  it('refuses an invalid value without writing anything', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');
    const server = new DashboardServer({
      azizHome,
      port: 43442,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/capabilities', {
        agent: 'leo',
        patch: { subagents: 'not-a-real-value' },
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.capabilities.updated.refused');
    } finally {
      await server.stop();
    }
  });

  it('400s without an agent', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43444,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect(
        (await sendJson(server, 'POST', '/api/admin/capabilities', { patch: {} })).status,
      ).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/integrations', () => {
  it('reports everything disconnected for a fresh agent', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43445,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const result = await getJson<{
        github: { connected: boolean; mode: string | null };
        slack: { connected: boolean };
        claude: { configDir: string | null };
      }>(server, '/api/admin/integrations?agent=leo');
      expect(result.github).toEqual({ connected: false, mode: null });
      expect(result.slack).toEqual({ connected: false });
      expect(result.claude).toEqual({ configDir: null });
    } finally {
      await server.stop();
    }
  });

  it('400s without an agent', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43446,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await get(server, '/api/admin/integrations')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/integrations/github and /disconnect', () => {
  it('connects a fake but well-formed PAT, journals the outcome WITHOUT the secret, then disconnects', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43447,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const fakePat = 'ghp_0000000000000000000000000000000000';
      const res = await sendJson(server, 'POST', '/api/admin/integrations/github', {
        agent: 'leo',
        pat: fakePat,
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean };
      expect(parsed.ok).toBe(true);

      const afterConnect = await getJson<{ github: { connected: boolean; mode: string | null } }>(
        server,
        '/api/admin/integrations?agent=leo',
      );
      expect(afterConnect.github.connected).toBe(true);
      expect(afterConnect.github.mode).toBe('pat');

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.integration.connected');
      expect(audit).not.toContain(fakePat);

      const disconnectRes = await sendJson(server, 'POST', '/api/admin/integrations/disconnect', {
        agent: 'leo',
        kind: 'github',
      });
      expect(disconnectRes.status).toBe(200);

      const afterDisconnect = await getJson<{ github: { connected: boolean } }>(
        server,
        '/api/admin/integrations?agent=leo',
      );
      expect(afterDisconnect.github.connected).toBe(false);

      const auditAfter = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditAfter).toContain('admin.integration.disconnected');
      expect(auditAfter).not.toContain(fakePat);
    } finally {
      await server.stop();
    }
  });

  it('400s missing agent/pat, without touching the vault', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43448,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/integrations/github', {})).status).toBe(
        400,
      );
      expect(
        (await sendJson(server, 'POST', '/api/admin/integrations/disconnect', { agent: 'leo' }))
          .status,
      ).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/integrations/mail', () => {
  it('connects a mailbox, journals it WITHOUT the password, then disconnects', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43452,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      // Never a real credential in a test, and never one that could be
      // mistaken for one: what matters is that it does not come back out.
      const appPassword = 'abcd efgh ijkl mnop';
      const res = await sendJson(server, 'POST', '/api/admin/integrations/mail', {
        agent: 'leo',
        provider: 'gmail',
        address: 'leo@gmail.com',
        appPassword,
        allowSenders: ['patron@example.com'],
      });
      expect(res.status).toBe(200);
      expect(res.body).not.toContain(appPassword);

      const listed = await getJson<{
        mail: { connected: boolean; address?: string; provider?: string; allowedSenders?: number };
      }>(server, '/api/admin/integrations?agent=leo');
      expect(listed.mail.connected).toBe(true);
      expect(listed.mail.address).toBe('leo@gmail.com');
      expect(listed.mail.provider).toBe('gmail');
      expect(listed.mail.allowedSenders).toBe(1);

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.integration.connected');
      expect(audit).not.toContain(appPassword);

      const disconnected = await sendJson(server, 'POST', '/api/admin/integrations/disconnect', {
        agent: 'leo',
        kind: 'mail',
      });
      expect(disconnected.status).toBe(200);
      const after = await getJson<{ mail: { connected: boolean; address?: string } }>(
        server,
        '/api/admin/integrations?agent=leo',
      );
      expect(after.mail.connected).toBe(false);
      // The `mail:` section goes with the credentials: a configuration with
      // no password is a host that fails to log in every poll interval.
      expect(after.mail.address).toBeUndefined();
    } finally {
      await server.stop();
    }
  });

  it('400s a missing field or an unknown provider, without touching the vault', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 43453,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/integrations/mail', {})).status).toBe(400);
      expect(
        (
          await sendJson(server, 'POST', '/api/admin/integrations/mail', {
            agent: 'leo',
            provider: 'protonmail',
            address: 'leo@proton.me',
            appPassword: 'x',
          })
        ).status,
      ).toBe(400);
      const listed = await getJson<{ mail: { connected: boolean } }>(
        server,
        '/api/admin/integrations?agent=leo',
      );
      expect(listed.mail.connected).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/integrations/check (real network, GATED)', () => {
  it('pings the real GitHub API with a fake PAT and reports 401, journaled as ok:false', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await networkReachable())) {
      console.warn(
        'SKIP (loud): no network reachability to github.com, so the real ' +
          '/api/admin/integrations/check end-to-end test cannot run.',
      );
      return;
    }
    const server = new DashboardServer({
      azizHome,
      port: 43449,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/integrations/github', {
        agent: 'leo',
        pat: 'ghp_0000000000000000000000000000000000',
      });

      const res = await sendJson(server, 'POST', '/api/admin/integrations/check', {
        agent: 'leo',
        kind: 'github',
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean; detail: string; at: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.detail).toContain('401');

      const audit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(audit).toContain('admin.integration.checked');
    } finally {
      await server.stop();
    }
  }, 20_000);

  it('400s missing agent/kind', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43451,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/integrations/check', {})).status).toBe(
        400,
      );
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/restart (real host lifecycle)', () => {
  let restartedPids: number[] = [];

  afterEach(async () => {
    for (const pid of restartedPids) {
      if (await processAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    restartedPids = [];
  });

  it.skipIf(!claudeAvailable())(
    'restarts a real agent-host: the old pid dies, a different new pid comes up, journaled',
    async () => {
      if (!(await createAgent('leo'))) return;
      const server = new DashboardServer({
        azizHome,
        port: 43410,
        admin: buildAdminActions(azizHome),
      });
      await server.start();
      try {
        const deployRes = await sendJson(server, 'POST', '/api/admin/deploy', { agent: 'leo' });
        expect(deployRes.status).toBe(200);
        const { pid: oldPid } = JSON.parse(deployRes.body) as { ok: boolean; pid?: number };
        expect(oldPid).toBeDefined();
        restartedPids.push(oldPid!);

        const paths = webAgentPaths(azizHome, 'leo');
        const booted = await waitFor(() => pathExistsOnDisk(paths.journal), 30_000);
        expect(booted).toBe(true);

        const restartRes = await sendJson(server, 'POST', '/api/admin/restart', { agent: 'leo' });
        expect(restartRes.status).toBe(200);
        const { ok, pid: newPid } = JSON.parse(restartRes.body) as { ok: boolean; pid?: number };
        expect(ok).toBe(true);
        expect(newPid).toBeDefined();
        expect(newPid).not.toBe(oldPid);
        restartedPids.push(newPid!);

        const oldDied = await waitFor(async () => !(await processAlive(oldPid!)), 30_000);
        expect(oldDied).toBe(true);
        expect(await processAlive(newPid!)).toBe(true);

        const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
        expect(auditRaw).toContain('admin.restart');
      } finally {
        await server.stop();
      }
    },
    90_000,
  );

  it('400s restarting an agent with no live host and no agent.yaml issue (old host absent, dies-check trivially satisfied)', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43412,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/restart', { agent: 'ghost' });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { error?: string };
      expect(parsed.error).toBeDefined();
    } finally {
      await server.stop();
    }
  });

  it('400 with a missing agent', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 43414,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'POST', '/api/admin/restart', {})).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Admin lot G: Company OS mutations behind the "Travail" page, injected via
// `@aziz/cli`'s `buildAdminActions`. Real `Company`, real `company.sqlite`,
// a real agent created by the real CLI for the assignment test. No mocks.
// ---------------------------------------------------------------------------

/** Open the real `Company` for `azizHome`, humans-only actor, caller closes it. */
