/**
 * DashboardServer: memory, config summary, policy, admin approvals against a real host.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { HostApprovalGate, HostSocketServer } from '@aziz/agent-host';
import { AgeFileVault } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';
import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { webAgentPaths } from './agents.js';
import { DashboardServer } from './dashboard-server.js';

import {
  setupDashboardHome,
  azizHome,
  createAgent,
  get,
  getJson,
  openAgentJournal,
  rawRequestWithBody,
  sendJson,
  unusedHostHandlers,
} from '../test/dashboard-harness.js';

setupDashboardHome();

describe('DashboardServer: GET /api/memory', () => {
  it('reads real memory.sqlite entries written by @aziz/memory', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const backend = new SqliteMemoryBackend(paths.memory);
    await backend.note('lessons', 'l1', 'Toujours verifier le token avant de deployer.');
    await backend.note('people', 'p1', 'Nadia prefere les revues en fin de journee.');
    backend.close();

    const server = new DashboardServer({
      azizHome,
      port: 42270,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await getJson<{
        entries: Array<{ scope: string; key: string; content: string }>;
      }>(server, '/api/memory?agent=leo&limit=10');
      expect(res.entries).toHaveLength(2);
      expect(res.entries.map((e) => e.key).sort()).toEqual(['l1', 'p1']);

      const filtered = await getJson<{ entries: Array<{ key: string }> }>(
        server,
        '/api/memory?agent=leo&q=Nadia',
      );
      expect(filtered.entries.some((e) => e.key === 'p1')).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('returns an empty list when the agent has no memory.sqlite yet', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 42272,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await getJson<{ entries: unknown[] }>(server, '/api/memory?agent=leo');
      expect(res.entries).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  // Mémoire v2 §8 -- additifs : `scope`, `sort`, `stats` et les colonnes
  // d'usage. La route repond exactement comme avant quand rien n'est passe.
  it('filters by scope and reports per-scope stats', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const backend = new SqliteMemoryBackend(paths.memory);
    await backend.note('lessons', 'l1', 'Toujours verifier le token avant de deployer.');
    await backend.note('people', 'p1', 'Nadia prefere les revues en fin de journee.');
    await backend.setPinned('people', 'p1', true);
    backend.close();

    const server = new DashboardServer({
      azizHome,
      port: 42274,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await getJson<{
        entries: Array<{ key: string; pinned?: boolean; recallCount?: number }>;
        stats?: Array<{ scope: string; count: number; pinned: number }>;
      }>(server, '/api/memory?agent=leo&scope=people');
      expect(res.entries.map((e) => e.key)).toEqual(['p1']);
      expect(res.entries[0]?.pinned).toBe(true);
      expect(res.entries[0]?.recallCount).toBe(0);
      expect(res.stats?.find((row) => row.scope === 'lessons')?.count).toBe(1);
      expect(res.stats?.find((row) => row.scope === 'people')?.pinned).toBe(1);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/memory/*', () => {
  it('pins, refuses to forget a pinned note, then forgets it once unpinned -- all audited', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const backend = new SqliteMemoryBackend(paths.memory);
    await backend.note('lessons', 'l1', 'Toujours verifier le token avant de deployer.');
    backend.close();

    const server = new DashboardServer({
      azizHome,
      port: 42276,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const pinned = await sendJson(server, 'POST', '/api/admin/memory/pin', {
        agent: 'leo',
        scope: 'lessons',
        key: 'l1',
      });
      expect(pinned.status).toBe(200);

      // A pinned note is the human's "this one stays": forgetting it is a
      // business refusal (400), never a 500.
      const refused = await sendJson(server, 'POST', '/api/admin/memory/forget', {
        agent: 'leo',
        scope: 'lessons',
        key: 'l1',
      });
      expect(refused.status).toBe(400);
      expect(refused.body).toContain('epinglee');

      await sendJson(server, 'POST', '/api/admin/memory/unpin', {
        agent: 'leo',
        scope: 'lessons',
        key: 'l1',
      });
      const forgotten = await sendJson(server, 'POST', '/api/admin/memory/forget', {
        agent: 'leo',
        scope: 'lessons',
        key: 'l1',
      });
      expect(forgotten.status).toBe(200);

      const after = await getJson<{ entries: unknown[] }>(server, '/api/memory?agent=leo');
      expect(after.entries).toEqual([]);

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.memory.pin');
      expect(auditRaw).toContain('admin.memory.unpin');
      expect(auditRaw).toContain('admin.memory.forget');
      expect(auditRaw).toContain('admin.memory.forget.refused');
      // The KEY is governance; the CONTENT has no business in an audit trail.
      expect(auditRaw).not.toContain('verifier le token');
    } finally {
      await server.stop();
    }
  });

  it('consolidates duplicates through the route', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const backend = new SqliteMemoryBackend(paths.memory);
    await backend.note('lessons', 'a', 'Toujours relire les tests avant de pousser.');
    await backend.note('lessons', 'b', 'toujours  relire LES tests, avant de pousser !!');
    backend.close();

    const server = new DashboardServer({
      azizHome,
      port: 42278,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/memory/consolidate', {
        agent: 'leo',
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({
        ok: true,
        reports: [{ scope: 'lessons', duplicatesRemoved: 1, remaining: 1 }],
      });
      expect(
        (await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8')).includes(
          'admin.memory.consolidated',
        ),
      ).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('refuses an unknown scope and an unknown action', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 42280,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const badScope = await sendJson(server, 'POST', '/api/admin/memory/forget', {
        agent: 'leo',
        scope: 'secrets',
        key: 'l1',
      });
      expect(badScope.status).toBe(400);
      expect(
        (await sendJson(server, 'POST', '/api/admin/memory/wipe', { agent: 'leo' })).status,
      ).toBe(404);
      expect((await sendJson(server, 'GET', '/api/admin/memory/pin', {})).status).toBe(405);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/config-summary', () => {
  it("resume l'agent.yaml reel produit par le CLI, sans jamais lire les jetons", async () => {
    if (!(await createAgent('leo'))) return;
    // Vrai coffre, vraies cles : le resume ne doit rapporter QUE leur presence.
    const paths = webAgentPaths(azizHome, 'leo');
    const identity = (await readFile(paths.ageKey, 'utf8')).trim();
    const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
    await vault.set('SLACK_BOT_TOKEN', 'xoxb-000');
    await vault.set('SLACK_APP_TOKEN', 'xapp-000');

    const server = new DashboardServer({ azizHome, port: 42300 });
    await server.start();
    try {
      const { status, body } = await get(server, '/api/config-summary?agent=leo');
      expect(status).toBe(200);
      const summary = JSON.parse(body) as {
        available: boolean;
        role: string;
        tier: string;
        profile: string;
        identity: { firstName: string; email: string; language: string };
        slack: { connected: boolean; channels: string[]; listen: string[] };
        autonomy: { level: string; askOnlyFor: string[] };
        policy: {
          autoCount: number;
          askCount: number;
          denyCount: number;
          deny: string[];
          autoAll: string[];
          ask: string[];
          askTimeout: string;
          askTimeouts: Array<{ match: string; timeout: string }>;
          protectedDeny: string[];
        };
        capabilities: { skillAcquisition: string; selfImprovement: string; codeExec: boolean };
        memory: { scopes: string[]; nightlyRetro: string };
        limits: { maxTurnsPerTask: number; budgets: Record<string, number> };
        peers?: unknown;
      };

      expect(summary.available).toBe(true);
      expect(summary.role).toBe('senior-engineer');
      expect(summary.tier).toBe('standard');
      expect(summary.identity.firstName).toBe('Leo');
      expect(summary.identity.email).toBe('leo@example.com');
      expect(summary.identity.language).toBe('fr');
      expect(summary.slack.connected).toBe(true);
      expect(summary.slack.listen).toEqual(['mention', 'dm', 'thread_reply']);
      expect(summary.autonomy.level).toBe('guarded');
      // Valeurs REELLES du gabarit inline (packages/cli/src/templates.ts).
      expect(summary.policy.deny).toEqual(['Bash(rm -rf /*)', 'Bash(rm -rf /)']);
      expect(summary.policy.denyCount).toBe(2);
      expect(summary.policy.autoCount).toBe(5);
      expect(summary.policy.askCount).toBe(3);
      expect(summary.policy.autoAll.length).toBe(5);
      expect(summary.policy.ask).toEqual(['Bash(*)', 'Write', 'Edit']);
      expect(summary.policy.askTimeout).toBe('30m');
      expect(summary.policy.askTimeouts).toEqual([]);
      // Non-negotiable deny rules the host injects at spawn time -- never
      // part of agent.yaml, always present in the editor's locked chip list.
      expect(summary.policy.protectedDeny.length).toBeGreaterThan(0);
      expect(summary.policy.protectedDeny.some((r) => r.includes('aziz task'))).toBe(true);
      expect(summary.capabilities.skillAcquisition).toBe('ask');
      expect(summary.capabilities.selfImprovement).toBe('off');
      expect(summary.capabilities.codeExec).toBe(true);
      expect(summary.memory.scopes).toEqual(['people', 'tasks']);
      expect(summary.memory.nightlyRetro).toBe('0 3 * * *');
      expect(summary.limits.maxTurnsPerTask).toBe(30);
      expect(summary.limits.budgets).toEqual({ perTask: 1, perDay: 10, perMonth: 100 });
      // Aucun pair declare : la cle est absente, pas vide.
      expect('peers' in summary).toBe(false);
      // Presence seulement : aucune valeur de jeton ne traverse la reponse.
      expect(body).not.toContain('xoxb-000');
      expect(body).not.toContain('xapp-000');
    } finally {
      await server.stop();
    }
  });

  it("rapporte connected:false quand le coffre n'a pas les deux jetons Slack", async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 42302 });
    await server.start();
    try {
      const summary = await getJson<{ slack: { connected: boolean } }>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(summary.slack.connected).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it('400 sans parametre agent, 404 pour un agent inexistant', async () => {
    const server = new DashboardServer({ azizHome, port: 42304 });
    await server.start();
    try {
      expect((await get(server, '/api/config-summary')).status).toBe(400);
      expect((await get(server, '/api/config-summary?agent=')).status).toBe(400);
      const missing = await get(server, '/api/config-summary?agent=fantome');
      expect(missing.status).toBe(404);
      expect((JSON.parse(missing.body) as { error: string }).error).toContain('introuvable');
    } finally {
      await server.stop();
    }
  });

  it('rend available:false + detail pour un agent.yaml reellement corrompu', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    // Vrai fichier, vraiment invalide au regard du schema v2.
    await writeFile(paths.agentYaml, 'version: 3\nname: leo\nrole: [\n', { mode: 0o600 });

    const server = new DashboardServer({ azizHome, port: 42306 });
    await server.start();
    try {
      const { status, body } = await get(server, '/api/config-summary?agent=leo');
      expect(status).toBe(200);
      const summary = JSON.parse(body) as {
        available: boolean;
        error: string;
        detail: string;
        role?: string;
      };
      expect(summary.available).toBe(false);
      expect(summary.error).toBe('invalide');
      expect(summary.detail.length).toBeGreaterThan(0);
      expect(summary.role).toBeUndefined();
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/policy', () => {
  it('add/remove roundtrip: writes agent.yaml, journals added/removed, and the read-back config reflects it', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const server = new DashboardServer({
      azizHome,
      port: 42320,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { addAuto: ['Bash(npm test:*)'], removeAsk: ['Write'] },
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.body) as { ok: boolean; added: string[]; removed: string[] };
      expect(parsed.ok).toBe(true);
      expect(parsed.added).toContain('auto:Bash(npm test:*)');
      expect(parsed.removed).toContain('ask:Write');

      const after = await readFile(paths.agentYaml, 'utf8');
      expect(after).not.toBe(before);
      const summary = await getJson<{ policy: { autoAll: string[]; ask: string[] } }>(
        server,
        '/api/config-summary?agent=leo',
      );
      expect(summary.policy.autoAll).toContain('Bash(npm test:*)');
      expect(summary.policy.ask).not.toContain('Write');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.policy.updated');
      expect(auditRaw).toContain('Bash(npm test:*)');
    } finally {
      await server.stop();
    }
  });

  it('refuses a malformed added rule (400, exact PolicyRuleError message, file unchanged, refusal journaled)', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = webAgentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const server = new DashboardServer({
      azizHome,
      port: 42322,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { addAuto: ['Bash(rm -rf /'] },
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toContain('malformed policy rule');
      expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);
      // Refused (M3): the mutation itself never happened, but the refusal is journaled.
      const refusedAudit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(refusedAudit).toContain('admin.policy.updated.refused');
      expect(refusedAudit).toContain('malformed policy rule');
    } finally {
      await server.stop();
    }
  });

  it('refuses to remove a non-negotiable (host-injected) deny rule', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 42324,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/policy', {
        agent: 'leo',
        patch: { removeDeny: ['Bash(*aziz task*)'] },
      });
      expect(res.status).toBe(400);
      const parsed = JSON.parse(res.body) as { ok: boolean; error: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.error).toBe('règle protégée');
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: GET /api/admin/policy/test', () => {
  it('returns auto/ask/deny decisions from the real engine', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 42326,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const auto = await getJson<{ ok: boolean; decision: string }>(
        server,
        '/api/admin/policy/test?agent=leo&tool=Read&input=some%2Ffile.ts',
      );
      expect(auto).toMatchObject({ ok: true, decision: 'auto' });

      const ask = await getJson<{ ok: boolean; decision: string }>(
        server,
        '/api/admin/policy/test?agent=leo&tool=Write&input=foo.txt',
      );
      expect(ask).toMatchObject({ ok: true, decision: 'ask' });

      const deny = await getJson<{ ok: boolean; decision: string; rule: string }>(
        server,
        '/api/admin/policy/test?agent=leo&tool=Bash&input=' + encodeURIComponent('rm -rf /'),
      );
      expect(deny.ok).toBe(true);
      expect(deny.decision).toBe('deny');
      expect(deny.rule).toBe('Bash(rm -rf /*)');
    } finally {
      await server.stop();
    }
  });

  it('400s when agent or tool is missing', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 42328,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      expect((await get(server, '/api/admin/policy/test?tool=Read')).status).toBe(400);
      expect((await get(server, '/api/admin/policy/test?agent=leo')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('DashboardServer: POST /api/admin/approvals (vrai hote, vraie porte)', () => {
  /**
   * Meme montage que `/api/approvals`, mais `onApprovalsResolve` est branche
   * sur la vraie `HostApprovalGate` exactement comme `AgentRuntime` le fait
   * (`packages/agent-host/src/runtime.ts`) : une id inconnue ou deja resolue
   * est une ERREUR, jamais un succes silencieux.
   */
  async function startRealApprovalHost(
    name: string,
  ): Promise<{ gate: HostApprovalGate; server: HostSocketServer }> {
    const paths = webAgentPaths(azizHome, name);
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    // Two tokens since threat model C2: the dashboard reads the OPERATOR one.
    const token = randomUUID();
    await writeFile(paths.hostToken, `${randomUUID()}\n`, { mode: 0o600 });
    await writeFile(paths.operatorToken, `${token}\n`, { mode: 0o600 });

    const journal = await openAgentJournal(name);
    const gate = new HostApprovalGate({
      journal,
      agent: name,
      notify: () => Promise.resolve(),
      defaultTimeoutMs: 60_000,
    });
    const socketServer = new HostSocketServer({
      socketPath: paths.socket,
      modelToken: `model-${token}`,
      operatorToken: token,
      handlers: {
        onSlackReply: () => Promise.resolve(undefined),
        onSlackReact: () => Promise.resolve(undefined),
        onSlackStatus: () => Promise.resolve(undefined),
        onApprove: () => Promise.resolve(undefined),
        onMemoryNote: () => Promise.resolve(undefined),
        onTaskUpdate: () => Promise.resolve(undefined),
        onTaskNote: () => Promise.resolve(undefined),
        onSkillAcquire: () => Promise.resolve(undefined),
        onAccountRequest: () => Promise.resolve(undefined),
        onApprovalsList: () => gate.pending(),
        onAuditNote: () => Promise.resolve({ ok: true }),
        onApprovalsResolve: async (request) => {
          const resolved = await gate.resolve(
            request.approvalId,
            request.approved,
            request.by,
            true,
          );
          if (!resolved) throw new Error(`approbation ${request.approvalId} inconnue`);
          return { ok: true, resolved };
        },
        ...unusedHostHandlers(),
      },
    });
    await socketServer.start();
    return { gate, server: socketServer };
  }

  /** Attend qu'une approbation soit effectivement enregistree par la porte. */
  async function firstPendingId(gate: HostApprovalGate): Promise<string> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const pending = await gate.pending();
      if (pending.length > 0) return pending[0]!.id;
      if (Date.now() >= deadline) throw new Error('aucune approbation en attente');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("resout 'allow' de bout en bout et journalise l'audit sans l'input de l'outil", async () => {
    if (!(await createAgent('leo'))) return;
    const { gate, server: hostServer } = await startRealApprovalHost('leo');
    const server = new DashboardServer({
      azizHome,
      port: 42310,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const outcome = gate.request({
        agent: 'leo',
        tool: 'Bash',
        input: { cmd: 'rm -rf /tmp/secret-payload-xyz' },
        reason: 'test',
        timeoutMs: 60_000,
      });
      const id = await firstPendingId(gate);

      const res = await sendJson(server, 'POST', '/api/admin/approvals', {
        agent: 'leo',
        id,
        decision: 'allow',
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });

      const settled = await outcome;
      // `ApprovalOutcome` is a union and only its `approved`/`denied` arms
      // carry `by` -- an `expired` outcome has no author. Narrowing on the
      // status is what makes reading `by` legitimate here, and it asserts the
      // arm at the same time.
      if (settled.status !== 'approved') {
        throw new Error(`attendu une approbation, obtenu ${settled.status}`);
      }
      // Le decideur est l'utilisateur DASHBOARD authentifie, nomme par son
      // canal (modele de menaces C2) — plus le compte systeme du serveur.
      expect(settled.by).toBe('dashboard:root');

      const auditRaw = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(auditRaw).toContain('admin.approval.resolved');
      expect(auditRaw).toContain(id);
      expect(auditRaw).toContain('"decision":"allow"');
      // L'audit ne porte JAMAIS le contenu de l'input approuve.
      expect(auditRaw).not.toContain('secret-payload-xyz');
      expect(auditRaw).not.toContain('rm -rf');
    } finally {
      await server.stop();
      gate.dispose();
      await hostServer.stop();
    }
  });

  it("resout 'deny' de bout en bout", async () => {
    if (!(await createAgent('leo'))) return;
    const { gate, server: hostServer } = await startRealApprovalHost('leo');
    const server = new DashboardServer({
      azizHome,
      port: 42312,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const outcome = gate.request({
        agent: 'leo',
        tool: 'Bash',
        input: { cmd: 'ls' },
        reason: 'test',
        timeoutMs: 60_000,
      });
      const id = await firstPendingId(gate);

      const res = await sendJson(server, 'POST', '/api/admin/approvals', {
        agent: 'leo',
        id,
        decision: 'deny',
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: true });

      const settled = await outcome;
      expect(settled.status).toBe('denied');
    } finally {
      await server.stop();
      gate.dispose();
      await hostServer.stop();
    }
  });

  it("repond ok:false 'hote arrete' quand aucun hote ne tourne", async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 42314,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const res = await sendJson(server, 'POST', '/api/admin/approvals', {
        agent: 'leo',
        id: randomUUID(),
        decision: 'allow',
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok: false, error: 'hote arrete' });
      // Le refus lui-meme EST journalise (M3) : "hote arrete" est exactement
      // le cas "hote arrete" que M3 demande d'auditer.
      const refusedAudit = await readFile(join(azizHome, 'admin-audit.ndjson'), 'utf8');
      expect(refusedAudit).toContain('admin.approval.resolved.refused');
      expect(refusedAudit).toContain('hote arrete');
    } finally {
      await server.stop();
    }
  });

  it('400 sur une decision inconnue ou un corps incomplet', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 42316,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const bad = await sendJson(server, 'POST', '/api/admin/approvals', {
        agent: 'leo',
        id: 'x',
        decision: 'maybe',
      });
      expect(bad.status).toBe(400);
      expect(
        (await sendJson(server, 'POST', '/api/admin/approvals', { agent: 'leo' })).status,
      ).toBe(400);
    } finally {
      await server.stop();
    }
  });

  it('401 sans jeton valide, 405 sur une methode incorrecte', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 42318,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const unauthorized = await rawRequestWithBody(
        server.port,
        '/api/admin/approvals',
        'POST',
        { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
        '{}',
      );
      expect(unauthorized.status).toBe(401);
      const wrongToken = await rawRequestWithBody(
        server.port,
        '/api/admin/approvals?token=deadbeef',
        'POST',
        { host: `127.0.0.1:${String(server.port)}`, 'content-type': 'application/json' },
        '{}',
      );
      expect(wrongToken.status).toBe(401);
      expect((await sendJson(server, 'GET', '/api/admin/approvals', {})).status).toBe(405);
    } finally {
      await server.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Feature blitz, iteration 5: GET/PUT /api/admin/persona, GET
// /api/admin/persona/preview, POST /api/admin/restart. Real agents, real
// agent.yaml/voice.md files, real @aziz/agent-host `buildAgentSystemPrompt`,
// no mocks.
// ---------------------------------------------------------------------------
