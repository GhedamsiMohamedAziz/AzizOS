/**
 * DashboardServer: evals, admin guards, config, agent creation, Slack, deploy/stop.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AgeFileVault } from '@aziz/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  azizHome,
  claudeAvailable,
  createAgent,
  get,
  getJson,
  pathExistsOnDisk,
  processAlive,
  rawRequestWithBody,
  sendJson,
  sshKeygenAvailable,
  waitFor,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: /api/evals', () => {
  it('lists real report files, newest first, skipping a malformed one', async () => {
    const dir = join(azizHome, 'evals');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'leo-smoke-a.json'),
      JSON.stringify({
        suite: 'smoke',
        agent: 'leo',
        date: '2026-01-01T00:00:00.000Z',
        results: [],
        score: 3,
        total: 3,
        costUsd: 0.01,
      }),
    );
    await writeFile(
      join(dir, 'leo-smoke-b.json'),
      JSON.stringify({
        suite: 'smoke',
        agent: 'leo',
        date: '2026-02-01T00:00:00.000Z',
        results: [],
        score: 2,
        total: 3,
        costUsd: 0.02,
      }),
    );
    await writeFile(join(dir, 'broken.json'), '{not json');

    const server = new DashboardServer({ azizHome, port: 40140 });
    await server.start();
    try {
      const reports = await getJson<Array<{ date: string; agent: string }>>(server, '/api/evals');
      expect(reports).toHaveLength(2);
      expect(reports[0]!.date).toBe('2026-02-01T00:00:00.000Z');
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Admin lot A: real create/connect/config/deploy/stop/memory, injected via
// `@aziz/cli`'s `buildAdminActions` -- the exact object `aziz dashboard`
// wires up. No mocks: real agents, real vaults, real hosts, real journals.
// ---------------------------------------------------------------------------

const ADMIN_ROUTES: Array<[string, string]> = [
  ['POST', '/api/admin/agents'],
  ['POST', '/api/admin/slack'],
  ['GET', '/api/admin/config?agent=leo'],
  ['PUT', '/api/admin/config'],
  ['POST', '/api/admin/deploy'],
  ['POST', '/api/admin/stop'],
  ['POST', '/api/admin/approvals'],
  ['POST', '/api/admin/policy'],
  ['GET', '/api/admin/policy/test?agent=leo&tool=Read'],
  ['GET', '/api/admin/persona?agent=leo'],
  ['PUT', '/api/admin/persona'],
  ['GET', '/api/admin/persona/preview?agent=leo'],
  ['POST', '/api/admin/restart'],
  ['GET', '/api/admin/skills?agent=leo'],
  ['GET', '/api/admin/skills/catalog'],
  ['POST', '/api/admin/skills/acquire'],
  ['POST', '/api/admin/skills/remove'],
  ['POST', '/api/admin/capabilities'],
  ['GET', '/api/admin/integrations?agent=leo'],
  ['POST', '/api/admin/integrations/github'],
  ['POST', '/api/admin/integrations/mail'],
  ['POST', '/api/admin/integrations/disconnect'],
  ['POST', '/api/admin/integrations/check'],
  ['POST', '/api/admin/workflows/run'],
  ['POST', '/api/admin/workflows/cancel'],
  ['POST', '/api/admin/workflows/retry'],
  ['POST', '/api/admin/workflows/enable'],
  ['POST', '/api/admin/workflows/disable'],
  ['POST', '/api/admin/company/goal'],
  ['POST', '/api/admin/company/project'],
  ['GET', '/api/admin/company/task?id=task_x'],
  ['POST', '/api/admin/company/task'],
  ['POST', '/api/admin/company/task-status'],
  ['POST', '/api/admin/company/task-assign'],
  ['POST', '/api/admin/company/task-priority'],
  ['POST', '/api/admin/company/task-note'],
  ['GET', '/api/memory?agent=leo'],
  ['POST', '/api/admin/memory/forget'],
  ['POST', '/api/admin/memory/pin'],
  ['POST', '/api/admin/memory/unpin'],
  ['POST', '/api/admin/memory/consolidate'],
  ['POST', '/api/admin/agents/archive'],
  ['GET', '/api/admin/agents/archived'],
  ['POST', '/api/admin/agents/restore'],
  ['POST', '/api/admin/agents/duplicate'],
  ['POST', '/api/admin/identity'],
  ['POST', '/api/admin/avatar'],
  // Lot « P1 produit ».
  ['GET', '/api/admin/audit'],
  ['POST', '/api/admin/dashboard/rotate-token'],
  ['POST', '/api/admin/alerts/ack'],
  ['POST', '/api/admin/budget'],
  ['POST', '/api/admin/budget/sync'],
  ['POST', '/api/admin/budget/unset'],
  ['POST', '/api/admin/memory/note'],
  ['GET', '/api/admin/persona/history?agent=leo'],
  ['GET', '/api/admin/persona/history/detail?agent=leo&id=x'],
  ['GET', '/api/admin/persona/history/diff?agent=leo&id=x'],
  ['POST', '/api/admin/persona/restore'],
  // Lot « P2/P3 ».
  ['POST', '/api/admin/watch/start'],
  ['POST', '/api/admin/watch/stop'],
  ['POST', '/api/admin/watch/restart'],
  ['POST', '/api/admin/watch/interval'],
  ['POST', '/api/admin/mail/settings'],
  ['POST', '/api/admin/peers'],
];

describe('DashboardServer: admin routes are 404 without an injected admin', () => {
  it('answers 404 on every /api/admin/* and /api/memory route, same as an unknown route', async () => {
    const server = new DashboardServer({ azizHome, port: 40220 });
    await server.start();
    try {
      for (const [method, path] of ADMIN_ROUTES) {
        const { status } = await sendJson(server, method, path, {});
        expect(status, `${method} ${path}`).toBe(404);
      }
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: admin auth and method guards', () => {
  it('401s every admin route without a valid token, even with an admin injected', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 40222,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      for (const [method, path] of ADMIN_ROUTES) {
        const { status } = await rawRequestWithBody(
          server.port,
          path,
          method,
          { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
          '{}',
        );
        expect(status, `${method} ${path}`).toBe(401);
      }
    } finally {
      await server.stop();
    }
  });

  it('405s a known admin path hit with the wrong method', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 40224,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await sendJson(server, 'GET', '/api/admin/agents', {})).status).toBe(405);
      expect((await sendJson(server, 'DELETE', '/api/admin/config', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/deploy', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/approvals', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/policy', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/policy/test', {})).status).toBe(405);
      expect((await sendJson(server, 'DELETE', '/api/admin/persona', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/persona/preview', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/restart', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/skills', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/skills/catalog', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/skills/acquire', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/skills/remove', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/capabilities', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/integrations', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/integrations/github', {})).status).toBe(
        405,
      );
      expect((await sendJson(server, 'GET', '/api/admin/integrations/disconnect', {})).status).toBe(
        405,
      );
      expect((await sendJson(server, 'GET', '/api/admin/integrations/check', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/company/goal', {})).status).toBe(405);
      expect((await sendJson(server, 'DELETE', '/api/admin/company/task', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/company/task-status', {})).status).toBe(
        405,
      );
      expect((await sendJson(server, 'PUT', '/api/memory', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/agents/archive', {})).status).toBe(405);
      expect((await sendJson(server, 'POST', '/api/admin/agents/archived', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/agents/restore', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/agents/duplicate', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/identity', {})).status).toBe(405);
      expect((await sendJson(server, 'GET', '/api/admin/avatar', {})).status).toBe(405);
    } finally {
      await server.stop();
    }
  });

  it('accepts the token via the x-aziz-token header, not just ?token=', async () => {
    const server = new DashboardServer({ azizHome, port: 40226 });
    await server.start();
    try {
      const res = await rawRequestWithBody(server.port, '/api/agents', 'GET', {
        host: `127.0.0.1:${String(server.port)}`,
        'x-aziz-token': server.token,
      });
      expect(res.status).toBe(200);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/config for an unknown agent', () => {
  it('answers a clean JSON 404, never a 500 or an HTML body', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 40229,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await get(server, '/api/admin/config?agent=does-not-exist');
      expect(res.status).toBe(404);
      const parsed = JSON.parse(res.body) as { error: string };
      expect(typeof parsed.error).toBe('string');
      expect(parsed.error.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/agents (real agent creation)', () => {
  it('creates a real agent on disk and journals the mutation, without an admin body echo of secrets', async () => {
    if (!sshKeygenAvailable) return;
    const server = new DashboardServer({
      azizHome,
      port: 40230,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/agents', {
        name: 'nadia',
        template: 'engineer',
        firstName: 'Nadia',
        email: 'nadia@example.com',
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean; messages: string[] };
      expect(parsed.ok).toBe(true);

      const paths = webAgentPaths(azizHome, 'nadia');
      expect(await pathExistsOnDisk(paths.agentYaml)).toBe(true);
      expect(await pathExistsOnDisk(paths.ageKey)).toBe(true);
      const config = await readFile(paths.agentYaml, 'utf8');
      expect(config).toContain('nadia');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.agent.created');
      expect(auditRaw).toContain('"agent":"nadia"');
    } finally {
      await server.stop();
    }
  });

  it('returns ok:false with messages instead of throwing on invalid input', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 40232,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/agents', { name: 'nobody' });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean; messages: string[] };
      expect(parsed.ok).toBe(false);
      expect(parsed.messages.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET/PUT /api/admin/config', () => {
  it('gets the real agent.yaml, refuses invalid YAML, and writes valid YAML atomically with a backup', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 40240,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const paths = webAgentPaths(azizHome, 'leo');
      const original = await readFile(paths.agentYaml, 'utf8');

      const got = await getJson<{ yaml: string }>(server, '/api/admin/config?agent=leo');
      expect(got.yaml).toBe(original);

      const invalid = await sendJson(server, 'PUT', '/api/admin/config', {
        agent: 'leo',
        yaml: 'not_a_valid_agent_config: true',
      });
      const invalidParsed = JSON.parse(invalid.body) as { ok: boolean; error?: string };
      expect(invalidParsed.ok).toBe(false);
      expect(invalidParsed.error).toBeDefined();
      // Refused: the file on disk is untouched, but the refusal itself IS
      // journaled (M3: every refused admin mutation is audited).
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(original);
      const refusedAudit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(refusedAudit).toContain('admin.config.updated.refused');
      expect(refusedAudit).not.toContain('admin.config.updated"');

      const updatedYaml = `# updated by the dashboard\n${original}`;
      const valid = await sendJson(server, 'PUT', '/api/admin/config', {
        agent: 'leo',
        yaml: updatedYaml,
      });
      expect(valid.status).toBe(200);
      const validParsed = JSON.parse(valid.body) as { ok: boolean };
      expect(validParsed.ok).toBe(true);
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(updatedYaml);

      const rootEntries = await readdir(paths.root);
      const backups = rootEntries.filter((f) => f.startsWith('agent.yaml.') && f.endsWith('.bak'));
      expect(backups).toHaveLength(1);
      expect(await readFile(join(paths.root, backups[0]!), 'utf8')).toBe(original);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.config.updated');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/slack', () => {
  it('refuses a malformed bot token without writing the vault', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 40250,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/slack', {
        agent: 'leo',
        botToken: 'not-a-bot-token',
        appToken: 'xapp-000',
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { error: string };
      // The error names the expected prefix, never echoes the rejected value.
      expect(parsed.error).not.toContain('not-a-bot-token');

      const paths = webAgentPaths(azizHome, 'leo');
      expect(await pathExistsOnDisk(paths.secretsAge)).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('writes obviously-fake tokens to the real vault, never logging or journaling them', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 40252,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The dashboard's own diagnostics go to stderr through the oplog (plan M8);
    // the guard must watch that stream too, or it watches nothing.
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const res = await sendJson(server, 'POST', '/api/admin/slack', {
        agent: 'leo',
        botToken: 'xoxb-000',
        appToken: 'xapp-000',
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean };
      expect(parsed.ok).toBe(true);

      const paths = webAgentPaths(azizHome, 'leo');
      const identity = (await readFile(paths.ageKey, 'utf8')).trim();
      const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
      expect(await vault.get('SLACK_BOT_TOKEN')).toBe('xoxb-000');
      expect(await vault.get('SLACK_APP_TOKEN')).toBe('xapp-000');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.slack.connected');
      expect(auditRaw).not.toContain('xoxb-000');
      expect(auditRaw).not.toContain('xapp-000');

      const allLogged = [...logSpy.mock.calls, ...errorSpy.mock.calls, ...stderrSpy.mock.calls]
        .flat()
        .map((v) => String(v));
      for (const line of allLogged) {
        expect(line).not.toContain('xoxb-000');
        expect(line).not.toContain('xapp-000');
      }
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      stderrSpy.mockRestore();
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/deploy and /api/admin/stop (real host lifecycle)', () => {
  let deployedPid: number | undefined;

  afterEach(async () => {
    if (deployedPid !== undefined && (await processAlive(deployedPid))) {
      try {
        process.kill(deployedPid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    deployedPid = undefined;
  });

  it.skipIf(!claudeAvailable())(
    'deploys a real agent-host and stops it with a real SIGTERM, both journaled',
    async () => {
      if (!(await createAgent('leo'))) return;
      const server = new DashboardServer({
        azizHome,
        port: 40260,
        admin: buildAdminActions(azizHome),
      });
      await server.start();
      try {
        const deployRes = await sendJson(server, 'POST', '/api/admin/deploy', { agent: 'leo' });
        expect(deployRes.status).toBe(200);
        const deployParsed = JSON.parse(deployRes.body) as { ok: boolean; pid?: number };
        expect(deployParsed.ok).toBe(true);
        expect(deployParsed.pid).toBeDefined();
        deployedPid = deployParsed.pid;

        const paths = webAgentPaths(azizHome, 'leo');
        const booted = await waitFor(() => pathExistsOnDisk(paths.journal), 30_000);
        expect(booted).toBe(true);

        const stopRes = await sendJson(server, 'POST', '/api/admin/stop', { agent: 'leo' });
        expect(stopRes.status).toBe(200);
        const stopParsed = JSON.parse(stopRes.body) as { ok: boolean };
        expect(stopParsed.ok).toBe(true);

        const exited = await waitFor(async () => !(await processAlive(deployParsed.pid!)), 30_000);
        expect(exited).toBe(true);

        const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
        expect(auditRaw).toContain('admin.deploy');
        expect(auditRaw).toContain('admin.stop');
      } finally {
        await server.stop();
      }
    },
    90_000,
  );
});
