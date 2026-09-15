/**
 * DashboardServer: lot P1 produit, §1 to §7.
 *
 * One slice of the former `dashboard-server.test.ts` (ADR-0019, plan M4);
 * every test body is verbatim, the harness is `test/dashboard-harness.ts`.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { emitAlert } from '@aziz/agent-host';
import { Company } from '@aziz/company';
import { FileEventJournal } from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';
import { describe, expect, it } from 'vitest';

import { buildAdminActions } from '@aziz/cli';

import { DashboardServer, type HealthzResponse } from './dashboard-server.js';

import {
  setupDashboardHome,
  auditText,
  azizHome,
  createAgent,
  get,
  getJson,
  openAgentJournal,
  pathExistsOnDisk,
  rawRequest,
  sendJson,
} from '../test/dashboard-harness.js';

setupDashboardHome();

function openP1Company(): Company {
  return new Company({
    dbPath: join(azizHome, 'company.sqlite'),
    journal: FileEventJournal.create({
      filePath: join(azizHome, 'company-audit.ndjson'),
      hmacKey: randomBytes(32),
    }),
  });
}

describe('P1 §1 — budgets éditables depuis le dashboard', () => {
  it('POST /api/admin/budget writes the ENFORCED row, and /api/budgets reads it back', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48700,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { status, body } = await sendJson(server, 'POST', '/api/admin/budget', {
        agent: 'leo',
        perTaskUsd: 1,
        perDayUsd: 4,
        perMonthUsd: 40,
      });
      expect(status).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ ok: true, perDayUsd: 4, perMonthUsd: 40 });

      // The row is real: read it back through the SAME table `Company.remaining`
      // reads, not through the route that just wrote it.
      const company = openP1Company();
      try {
        expect(company.getBudget('leo')).toMatchObject({ per_day_usd: 4, per_month_usd: 40 });
      } finally {
        company.close();
      }

      const budgets = await getJson<{
        agents: Array<{ agent: string; enforced: { hasRow: boolean; dayCapUsd: number | null } }>;
      }>(server, '/api/budgets');
      const leo = budgets.agents.find((entry) => entry.agent === 'leo');
      expect(leo?.enforced).toMatchObject({ hasRow: true, dayCapUsd: 4 });

      expect(await auditText()).toContain('admin.budget.set');
    } finally {
      await server.stop();
    }
  });

  it('refuses caps that are not three positive numbers, and audits the refusal', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48701,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const missing = await sendJson(server, 'POST', '/api/admin/budget', { agent: 'leo' });
      expect(missing.status).toBe(400);

      const zero = await sendJson(server, 'POST', '/api/admin/budget', {
        agent: 'leo',
        perTaskUsd: 1,
        perDayUsd: 0,
        perMonthUsd: 10,
      });
      // A zero cap is not "no limit", it is "no turn can ever start".
      expect(zero.status).toBe(400);
      expect(JSON.parse(zero.body)).toMatchObject({ ok: false });

      const company = openP1Company();
      try {
        expect(company.getBudget('leo')).toBeNull();
      } finally {
        company.close();
      }
      expect(await auditText()).toContain('admin.budget.set.refused');
    } finally {
      await server.stop();
    }
  });

  it('sync copies agent.yaml’s declared caps into the enforced table', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48702,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const before = await getJson<{
        agents: Array<{
          agent: string;
          dayCapUsd: number | null;
          monthCapUsd: number | null;
          enforced: { hasRow: boolean };
        }>;
      }>(server, '/api/budgets');
      const declared = before.agents.find((entry) => entry.agent === 'leo');
      expect(declared?.enforced.hasRow).toBe(false);

      const { status } = await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'leo' });
      expect(status).toBe(200);

      const after = await getJson<{
        agents: Array<{
          agent: string;
          dayCapUsd: number | null;
          monthCapUsd: number | null;
          enforced: { hasRow: boolean; dayCapUsd: number | null; monthCapUsd: number | null };
        }>;
      }>(server, '/api/budgets');
      const leo = after.agents.find((entry) => entry.agent === 'leo');
      // Declared and enforced now agree — which is exactly what makes the
      // « Appliquer » button disappear from the card.
      expect(leo?.enforced.dayCapUsd).toBe(leo?.dayCapUsd);
      expect(leo?.enforced.monthCapUsd).toBe(leo?.monthCapUsd);
    } finally {
      await server.stop();
    }
  });

  it('unset removes the row, leaving the agent unconstrained', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48703,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/budget', {
        agent: 'leo',
        perTaskUsd: 1,
        perDayUsd: 4,
        perMonthUsd: 40,
      });
      const { status } = await sendJson(server, 'POST', '/api/admin/budget/unset', {
        agent: 'leo',
      });
      expect(status).toBe(200);

      const company = openP1Company();
      try {
        expect(company.getBudget('leo')).toBeNull();
        // `remaining() === null` is precisely what makes the host stop refusing.
        expect(company.remaining('leo')).toBeNull();
      } finally {
        company.close();
      }
      expect(await auditText()).toContain('admin.budget.unset');
    } finally {
      await server.stop();
    }
  });

  it('exposes the per-task cap on both sides so the editor can be seeded', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48704,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/budget', {
        agent: 'leo',
        perTaskUsd: 2.5,
        perDayUsd: 4,
        perMonthUsd: 40,
      });
      const budgets = await getJson<{
        agents: Array<{
          agent: string;
          taskCapUsd: number | null;
          enforced: { taskCapUsd: number | null };
        }>;
      }>(server, '/api/budgets');
      const leo = budgets.agents.find((entry) => entry.agent === 'leo');
      expect(leo?.enforced.taskCapUsd).toBe(2.5);
      expect(typeof leo?.taskCapUsd).toBe('number');
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §2 — journal d’audit consultable', () => {
  it('lists the real admin actions, newest first, with the chain verified', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48710,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      // Three REAL mutations: two that succeed, one that is refused.
      await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'leo' });
      await sendJson(server, 'POST', '/api/admin/budget/unset', { agent: 'leo' });
      await sendJson(server, 'POST', '/api/admin/budget', { agent: 'leo', perDayUsd: 1 });

      const audit = await getJson<{
        entries: Array<{ action: string; agent: string; refused: boolean; reason?: string }>;
        total: number;
        chainOk: boolean;
        truncated: boolean;
      }>(server, '/api/admin/audit');

      expect(audit.chainOk).toBe(true);
      expect(audit.truncated).toBe(false);
      expect(audit.total).toBeGreaterThanOrEqual(3);
      // Newest first.
      expect(audit.entries[0]).toMatchObject({ action: 'budget.set', refused: true });
      expect(audit.entries.map((entry) => entry.action)).toContain('budget.sync');
      expect(audit.entries.every((entry) => entry.agent === 'leo')).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('filters by action and agent, and pages with limit/offset', async () => {
    if (!(await createAgent('leo'))) return;
    if (!(await createAgent('mia'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48711,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'leo' });
      await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'mia' });
      await sendJson(server, 'POST', '/api/admin/budget/unset', { agent: 'leo' });

      const forLeo = await getJson<{ entries: Array<{ agent: string }>; total: number }>(
        server,
        '/api/admin/audit?agent=leo',
      );
      expect(forLeo.total).toBe(2);
      expect(forLeo.entries.every((entry) => entry.agent === 'leo')).toBe(true);

      const syncs = await getJson<{ entries: Array<{ action: string }>; total: number }>(
        server,
        '/api/admin/audit?action=budget.sync',
      );
      expect(syncs.total).toBe(2);

      const page = await getJson<{ entries: unknown[]; limit: number; offset: number }>(
        server,
        '/api/admin/audit?limit=1&offset=1',
      );
      expect(page.entries).toHaveLength(1);
      expect(page).toMatchObject({ limit: 1, offset: 1 });
    } finally {
      await server.stop();
    }
  });

  it('journals a REFUSAL with its reason, and never the request payload', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48712,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'PUT', '/api/admin/persona', { agent: 'leo' });
      const audit = await getJson<{
        entries: Array<{ action: string; refused: boolean; reason?: string; excerpt: string }>;
      }>(server, '/api/admin/audit?action=persona.updated');
      expect(audit.entries[0]).toMatchObject({
        refused: true,
        reason: 'persona ou voiceMd requis',
      });
    } finally {
      await server.stop();
    }
  });

  it('exports the FILTERED set as NDJSON, as a download, not the current page', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48713,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      for (let i = 0; i < 5; i += 1) {
        await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'leo' });
      }
      // `limit=1` would page the JSON view down to one row; the export
      // deliberately ignores it and ships everything that matched.
      const { status, body, resHeaders } = await get(
        server,
        '/api/admin/audit?format=ndjson&limit=1&action=budget.sync',
      );
      expect(status).toBe(200);
      expect(String(resHeaders['content-type'])).toContain('application/x-ndjson');
      expect(String(resHeaders['content-disposition'])).toContain('admin-audit.ndjson');
      const rows = body.split('\n').filter((line) => line.length > 0);
      expect(rows).toHaveLength(5);
      expect((JSON.parse(rows[0]!) as { action: string }).action).toBe('budget.sync');
    } finally {
      await server.stop();
    }
  });

  it('reports chainOk: false when a row was edited on disk, and still returns the rows', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48714,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/budget/sync', { agent: 'leo' });
      await sendJson(server, 'POST', '/api/admin/budget/unset', { agent: 'leo' });

      // A genuine tamper on the real file: change what an action targeted,
      // leaving hash and HMAC untouched.
      const path = join(azizHome, 'admin-audit.ndjson');
      const rows = (await readFile(path, 'utf8')).split('\n').filter((line) => line.length > 0);
      const first = JSON.parse(rows[0]!) as { data: Record<string, unknown> };
      first.data['agent'] = 'quelquun-dautre';
      rows[0] = JSON.stringify(first);
      await writeFile(path, `${rows.join('\n')}\n`);

      const audit = await getJson<{
        chainOk: boolean;
        chainBrokenAtSeq?: number;
        entries: unknown[];
      }>(server, '/api/admin/audit');
      expect(audit.chainOk).toBe(false);
      expect(audit.chainBrokenAtSeq).toBe(1);
      // Hiding the rows would hide the incident.
      expect(audit.entries.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });

  it('answers an empty, verified trail on a home where nothing was ever mutated', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 48715,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const audit = await getJson<{ entries: unknown[]; total: number; chainOk: boolean }>(
        server,
        '/api/admin/audit',
      );
      expect(audit).toMatchObject({ total: 0, chainOk: true });
      expect(audit.entries).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §3 — versionnement du prompt système', () => {
  it('records a version on every save, and lists them newest first', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48720,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const empty = await getJson<{ versions: unknown[]; cap: number }>(
        server,
        '/api/admin/persona/history?agent=leo',
      );
      expect(empty.versions).toEqual([]);
      expect(empty.cap).toBe(50);

      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'Version un.',
        voiceMd: '# voix un',
        note: 'premier jet',
      });
      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'Version deux.',
        voiceMd: '# voix deux',
      });

      const history = await getJson<{
        versions: Array<{ id: string; note?: string; personaChars: number; actor: string }>;
      }>(server, '/api/admin/persona/history?agent=leo');
      expect(history.versions).toHaveLength(2);
      // Newest first: the second save is at index 0, and carries no note.
      expect(history.versions[0]?.note).toBeUndefined();
      expect(history.versions[1]?.note).toBe('premier jet');
      expect(history.versions[1]?.personaChars).toBe('Version un.'.length);
      expect(history.versions[0]?.actor.length).toBeGreaterThan(0);
    } finally {
      await server.stop();
    }
  });

  it('returns one version in full, and diffs it against the CURRENT prompt', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48721,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'ligne un\nligne deux',
        voiceMd: 'voix',
      });
      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'ligne un\nligne DEUX',
        voiceMd: 'voix',
      });

      const history = await getJson<{ versions: Array<{ id: string }> }>(
        server,
        '/api/admin/persona/history?agent=leo',
      );
      const oldest = history.versions[1]!.id;

      const detail = await getJson<{ persona: string; voiceMd: string; id: string }>(
        server,
        `/api/admin/persona/history/detail?agent=leo&id=${oldest}`,
      );
      expect(detail.persona).toBe('ligne un\nligne deux');
      expect(detail.voiceMd).toBe('voix');

      const diff = await getJson<{
        to: string;
        persona: { added: number; removed: number; lines: Array<{ kind: string; text: string }> };
        voice: { added: number; removed: number };
      }>(server, `/api/admin/persona/history/diff?agent=leo&id=${oldest}`);
      expect(diff.to).toBe('current');
      expect(diff.persona.added).toBe(1);
      expect(diff.persona.removed).toBe(1);
      expect(
        diff.persona.lines.some((line) => line.kind === 'keep' && line.text === 'ligne un'),
      ).toBe(true);
      expect(diff.voice.added + diff.voice.removed).toBe(0);
    } finally {
      await server.stop();
    }
  });

  it('diffs one version against another when `to` names one', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48722,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'PUT', '/api/admin/persona', { agent: 'leo', persona: 'A' });
      await sendJson(server, 'PUT', '/api/admin/persona', { agent: 'leo', persona: 'B' });
      await sendJson(server, 'PUT', '/api/admin/persona', { agent: 'leo', persona: 'C' });
      const history = await getJson<{ versions: Array<{ id: string }> }>(
        server,
        '/api/admin/persona/history?agent=leo',
      );
      const [newest, , oldest] = history.versions.map((version) => version.id);

      const diff = await getJson<{
        from: string;
        to: string;
        persona: { lines: Array<{ text: string }> };
      }>(server, `/api/admin/persona/history/diff?agent=leo&id=${oldest!}&to=${newest!}`);
      expect(diff.from).toBe(oldest);
      expect(diff.to).toBe(newest);
      expect(diff.persona.lines.map((line) => line.text)).toEqual(['A', 'C']);
    } finally {
      await server.stop();
    }
  });

  it('restores a version as a NEW save: the prompt changes, and nothing is removed from history', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48723,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'original',
        voiceMd: 'voix originale',
      });
      await sendJson(server, 'PUT', '/api/admin/persona', {
        agent: 'leo',
        persona: 'regrettable',
        voiceMd: 'voix regrettable',
      });
      const before = await getJson<{ versions: Array<{ id: string }> }>(
        server,
        '/api/admin/persona/history?agent=leo',
      );
      const originalId = before.versions[1]!.id;

      const { status, body } = await sendJson(server, 'POST', '/api/admin/persona/restore', {
        agent: 'leo',
        id: originalId,
      });
      expect(status).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ ok: true });

      // The live prompt really changed, read back through the ordinary route.
      const persona = await getJson<{ persona: string; voiceMd: string }>(
        server,
        '/api/admin/persona?agent=leo',
      );
      expect(persona.persona).toBe('original');
      expect(persona.voiceMd).toBe('voix originale');

      // And history GREW: the regrettable version is still restorable.
      const after = await getJson<{ versions: Array<{ id: string; note?: string }> }>(
        server,
        '/api/admin/persona/history?agent=leo',
      );
      expect(after.versions).toHaveLength(3);
      expect(after.versions[0]?.note).toContain(originalId);

      // Journaled as a RESTORE, not as an ordinary edit.
      expect(await auditText()).toContain('admin.persona.restored');
    } finally {
      await server.stop();
    }
  });

  it('404s an unknown version instead of restoring something else', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48724,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const detail = await get(
        server,
        '/api/admin/persona/history/detail?agent=leo&id=2020-01-01T00-00-00-000Z',
      );
      expect(detail.status).toBe(404);

      const restore = await sendJson(server, 'POST', '/api/admin/persona/restore', {
        agent: 'leo',
        id: '2020-01-01T00-00-00-000Z',
      });
      expect(restore.status).toBe(400);
      expect(await auditText()).toContain('admin.persona.restored.refused');
    } finally {
      await server.stop();
    }
  });

  it('refuses a version id that is really a path, before it becomes one', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48725,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { status } = await get(
        server,
        '/api/admin/persona/history/detail?agent=leo&id=..%2F..%2Fagent.yaml',
      );
      expect(status).toBe(404);
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §4 — note mémoire créée et modifiée à la main', () => {
  it('creates a note through the route and reads it back with source "system"', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48730,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { status } = await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'lessons',
        key: 'revue-du-lundi',
        content: 'La revue du lundi commence à neuf heures.',
      });
      expect(status).toBe(200);

      const memory = await getJson<{
        entries: Array<{ scope: string; key: string; content: string; source?: string }>;
      }>(server, '/api/memory?agent=leo');
      const note = memory.entries.find((entry) => entry.key === 'revue-du-lundi');
      expect(note?.content).toBe('La revue du lundi commence à neuf heures.');
      // What a human typed is not what the agent learned.
      expect(note?.source).toBe('system');

      // The KEY is governance and is audited; the CONTENT never is.
      const audit = await auditText();
      expect(audit).toContain('admin.memory.note');
      expect(audit).toContain('revue-du-lundi');
      expect(audit).not.toContain('neuf heures');
    } finally {
      await server.stop();
    }
  });

  it('replaces an existing note rather than creating a duplicate key', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48731,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'lessons',
        key: 'k',
        content: 'premier',
      });
      await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'lessons',
        key: 'k',
        content: 'second',
      });

      const memory = await getJson<{ entries: Array<{ key: string; content: string }> }>(
        server,
        '/api/memory?agent=leo',
      );
      const matching = memory.entries.filter((entry) => entry.key === 'k');
      expect(matching).toHaveLength(1);
      expect(matching[0]?.content).toBe('second');
    } finally {
      await server.stop();
    }
  });

  it('writes a team-scope note to the SHARED team memory, not the agent’s own', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48732,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'team',
        key: 'process-revue',
        content: 'La revue passe par une PR.',
      });

      // Read the shared file directly: the note must be THERE, not in the
      // agent's own database.
      const shared = new SqliteMemoryBackend(join(azizHome, 'memory', 'team.sqlite'));
      try {
        expect(shared.list({ scope: 'team' }).map((entry) => entry.key)).toContain('process-revue');
      } finally {
        shared.close();
      }
    } finally {
      await server.stop();
    }
  });

  it('refuses an empty content, an unknown scope and an unknown agent, and audits each refusal', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({
      azizHome,
      port: 48733,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const noContent = await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'lessons',
        key: 'k',
        content: '   ',
      });
      expect(noContent.status).toBe(400);

      const badScope = await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'leo',
        scope: 'inventé',
        key: 'k',
        content: 'x',
      });
      expect(badScope.status).toBe(400);

      const ghost = await sendJson(server, 'POST', '/api/admin/memory/note', {
        agent: 'fantome',
        scope: 'lessons',
        key: 'k',
        content: 'x',
      });
      expect(ghost.status).toBe(400);
      // A typo must never conjure a memory for an agent that does not exist.
      expect(await pathExistsOnDisk(join(azizHome, 'agents', 'fantome'))).toBe(false);

      expect(await auditText()).toContain('admin.memory.note.refused');
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §5 — « en ce moment » sur un agent', () => {
  it('reports host, heartbeat, spend, last messages and the current task', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 48740 });
    await server.start();
    try {
      // Real journal entries, written the way the host writes them.
      const journal = await openAgentJournal('leo');
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'message.in',
        data: { channelId: 'C123', text: 'Peux-tu regarder la PR 12 ?' },
      });
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'slack.message.out',
        data: { channelId: 'C123', text: 'Je regarde.' },
      });

      // A real ledger with a real spend and a real assigned task.
      const company = openP1Company();
      const human = { name: 'boss', kind: 'human' as const };
      try {
        await company.recordSpend(human, 'leo', 1.25, null);
        const goal = await company.createGoal(human, { title: 'G', why: 'W' });
        const project = await company.createProject(human, { goalId: goal.id, title: 'P' });
        const task = await company.createTask(human, {
          projectId: project.id,
          title: 'Regarder la PR 12',
          assignee: 'leo',
        });
        await company.updateTaskStatus(human, task.id, 'ready');
        await company.updateTaskStatus(human, task.id, 'in_progress');
      } finally {
        company.close();
      }

      const now = await getJson<{
        agent: string;
        host: { alive: boolean };
        currentTask: { title: string; status: string } | null;
        lastIn: { preview: string; channelId: string | null } | null;
        lastOut: { preview: string } | null;
        spend: { dayUsd: number; monthUsd: number; available: boolean };
      }>(server, '/api/agents/leo/now');

      expect(now.agent).toBe('leo');
      expect(now.host.alive).toBe(false);
      expect(now.currentTask).toMatchObject({ title: 'Regarder la PR 12', status: 'in_progress' });
      expect(now.lastIn).toMatchObject({
        preview: 'Peux-tu regarder la PR 12 ?',
        channelId: 'C123',
      });
      expect(now.lastOut?.preview).toBe('Je regarde.');
      expect(now.spend).toMatchObject({ dayUsd: 1.25, monthUsd: 1.25, available: true });
    } finally {
      await server.stop();
    }
  });

  it('truncates a long message body instead of shipping the whole thing', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 48741 });
    await server.start();
    try {
      const journal = await openAgentJournal('leo');
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'message.in',
        data: { text: 'x'.repeat(1000) },
      });
      const now = await getJson<{ lastIn: { preview: string } | null }>(
        server,
        '/api/agents/leo/now',
      );
      expect(now.lastIn?.preview.length).toBeLessThanOrEqual(201);
      expect(now.lastIn?.preview.endsWith('…')).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('explains WHY a stopped host is stopped, from the journal', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 48742 });
    await server.start();
    try {
      const journal = await openAgentJournal('leo');
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'watch.restart.failed',
        data: { reason: 'died-within-60s', backoffMs: 30000 },
      });
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'host.stopped',
        data: {},
      });

      const now = await getJson<{ stopCause: { type: string } | null }>(
        server,
        '/api/agents/leo/now',
      );
      // The MOST RECENT cause wins: the agent is stopped, not crash-looping.
      expect(now.stopCause?.type).toBe('host.stopped');
    } finally {
      await server.stop();
    }
  });

  it('surfaces the last error of the day, and nothing older than 24 h', async () => {
    if (!(await createAgent('leo'))) return;
    const server = new DashboardServer({ azizHome, port: 48743 });
    await server.start();
    try {
      const journal = await openAgentJournal('leo');
      await journal.append({
        ts: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
        agent: 'leo',
        type: 'session.failed',
        data: { error: 'panne ancienne' },
      });
      const stale = await getJson<{ lastError: unknown }>(server, '/api/agents/leo/now');
      expect(stale.lastError).toBeNull();

      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'session.failed',
        data: { error: 'panne du jour' },
      });
      const fresh = await getJson<{ lastError: { type: string; detail: string } | null }>(
        server,
        '/api/agents/leo/now',
      );
      expect(fresh.lastError).toMatchObject({ type: 'session.failed', detail: 'panne du jour' });
    } finally {
      await server.stop();
    }
  });

  it('404s an unknown agent and 400s an invalid name, without touching the filesystem', async () => {
    const server = new DashboardServer({ azizHome, port: 48744 });
    await server.start();
    try {
      expect((await get(server, '/api/agents/fantome/now')).status).toBe(404);
      expect((await get(server, '/api/agents/..%2F..%2Fetc/now')).status).toBe(400);
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §6 — rotation du jeton depuis le dashboard', () => {
  it('returns the new token once, adopts it in place, and kills the old one', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 48750,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    const oldToken = server.token;
    try {
      const { status, body } = await sendJson(
        server,
        'POST',
        '/api/admin/dashboard/rotate-token',
        {},
      );
      expect(status).toBe(200);
      const result = JSON.parse(body) as { ok: boolean; token: string };
      expect(result.ok).toBe(true);
      expect(result.token).toMatch(/^[0-9a-f]{32}$/);
      expect(result.token).not.toBe(oldToken);

      // The OLD token is dead immediately -- that is the whole point, and why
      // the UI confirms twice.
      const withOld = await rawRequest(server.port, `/api/agents?token=${oldToken}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(withOld.status).toBe(401);

      // The NEW one works on this same running process, with no restart.
      const withNew = await rawRequest(server.port, `/api/agents?token=${result.token}`, {
        host: `127.0.0.1:${String(server.port)}`,
      });
      expect(withNew.status).toBe(200);

      // And it really is on disk, where `aziz dashboard` will read it next.
      const onDisk = (await readFile(join(azizHome, 'dashboard.token'), 'utf8')).trim();
      expect(onDisk).toBe(result.token);
    } finally {
      await server.stop();
    }
  });

  it('journals the rotation WITHOUT the token', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 48751,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { body } = await sendJson(server, 'POST', '/api/admin/dashboard/rotate-token', {});
      const token = (JSON.parse(body) as { token: string }).token;

      const audit = await auditText();
      expect(audit).toContain('admin.dashboard.token.rotated');
      // A credential must never reach an append-only file.
      expect(audit).not.toContain(token);
    } finally {
      await server.stop();
    }
  });
});

describe('P1 §7 — acquittement des alertes', () => {
  /** Emit `count` real alerts through the real bus, newest last. */
  async function seedAlerts(
    count: number,
    severity: 'info' | 'warn' | 'critical' = 'warn',
    agent = 'leo',
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      await emitAlert({
        azizHome,
        severity,
        kind: 'test.kind',
        agent,
        title: `Alerte ${String(i)}`,
        detail: 'detail',
        dedupeKey: `test:${randomUUID()}`,
      });
      const rows = (await readFile(join(azizHome, 'alerts.ndjson'), 'utf8'))
        .split('\n')
        .filter((line) => line.length > 0);
      ids.push((JSON.parse(rows[rows.length - 1]!) as { hash: string }).hash);
    }
    return ids;
  }

  it('exposes a stable id and acked flag on every alert', async () => {
    const [id] = await seedAlerts(1);
    const server = new DashboardServer({
      azizHome,
      port: 48760,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const before = await getJson<{
        events: Array<{ id: string; acked: boolean }>;
        openCount: number;
      }>(server, '/api/alerts');
      expect(before.events[0]?.id).toBe(id);
      expect(before.events[0]?.acked).toBe(false);
      expect(before.openCount).toBe(1);

      const { status, body } = await sendJson(server, 'POST', '/api/admin/alerts/ack', { id });
      expect(status).toBe(200);
      expect(JSON.parse(body)).toMatchObject({ ok: true, acked: 1 });

      const after = await getJson<{
        events: Array<{ acked: boolean; ackedBy?: string }>;
        openCount: number;
      }>(server, '/api/alerts');
      expect(after.events[0]?.acked).toBe(true);
      expect(after.events[0]?.ackedBy).toBeDefined();
      expect(after.openCount).toBe(0);

      expect(await auditText()).toContain('admin.alerts.acked');
    } finally {
      await server.stop();
    }
  });

  it('acknowledges a batch, and never removes the alert from the journal', async () => {
    const ids = await seedAlerts(3);
    const server = new DashboardServer({
      azizHome,
      port: 48761,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { body } = await sendJson(server, 'POST', '/api/admin/alerts/ack', { ids });
      expect(JSON.parse(body)).toMatchObject({ ok: true, acked: 3 });

      // Acknowledging is not dismissing: `alerts.ndjson` is a journal.
      const list = await getJson<{ events: Array<{ acked: boolean }> }>(server, '/api/alerts');
      expect(list.events).toHaveLength(3);
      expect(list.events.every((event) => event.acked)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it('filters by severity, agent and state, applying the filter BEFORE the limit', async () => {
    await seedAlerts(2, 'info', 'leo');
    await seedAlerts(1, 'critical', 'mia');
    const server = new DashboardServer({
      azizHome,
      port: 48762,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const critical = await getJson<{ events: Array<{ severity: string; agent: string }> }>(
        server,
        '/api/alerts?severity=critical',
      );
      expect(critical.events).toHaveLength(1);
      expect(critical.events[0]).toMatchObject({ severity: 'critical', agent: 'mia' });

      const forLeo = await getJson<{ events: unknown[] }>(server, '/api/alerts?agent=leo');
      expect(forLeo.events).toHaveLength(2);

      // "The most recent critical alert" must be that, not "the critical ones
      // among the most recent".
      const oneCritical = await getJson<{ events: Array<{ severity: string }> }>(
        server,
        '/api/alerts?severity=critical&limit=1',
      );
      expect(oneCritical.events[0]?.severity).toBe('critical');
    } finally {
      await server.stop();
    }
  });

  it('state=open hides acknowledged alerts and state=acked shows only them', async () => {
    const ids = await seedAlerts(3);
    const server = new DashboardServer({
      azizHome,
      port: 48763,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      await sendJson(server, 'POST', '/api/admin/alerts/ack', { id: ids[0] });

      const open = await getJson<{ events: unknown[] }>(server, '/api/alerts?state=open');
      expect(open.events).toHaveLength(2);
      const acked = await getJson<{ events: unknown[] }>(server, '/api/alerts?state=acked');
      expect(acked.events).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it('an acknowledged critical alert stops degrading /healthz', async () => {
    const [id] = await seedAlerts(1, 'critical');
    const server = new DashboardServer({
      azizHome,
      port: 48764,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      // `/healthz` legitimately answers 503 here (no supervisor is running in
      // a temp home), and that 503 carries a complete payload -- so the body
      // is read directly rather than through `getJson`'s 200 assertion.
      const readHealth = async (): Promise<HealthzResponse> =>
        JSON.parse((await get(server, '/healthz')).body) as HealthzResponse;

      expect((await readHealth()).recentCriticalAlerts).toBe(1);

      await sendJson(server, 'POST', '/api/admin/alerts/ack', { id });

      const after = await readHealth();
      expect(after.recentCriticalAlerts).toBe(0);
      // The alert is still there, and still reported as the last one.
      expect(after.lastAlert?.severity).toBe('critical');
    } finally {
      await server.stop();
    }
  });

  it('refuses a request with no ids, and audits the refusal', async () => {
    const server = new DashboardServer({
      azizHome,
      port: 48765,
      admin: buildAdminActions(azizHome),
    });
    await server.start();
    try {
      const { status } = await sendJson(server, 'POST', '/api/admin/alerts/ack', {});
      expect(status).toBe(400);
      expect(await auditText()).toContain('admin.alerts.acked.refused');
    } finally {
      await server.stop();
    }
  });
});

/**
 * Lot « Utilisateurs & rôles » — real users in a real `users.json`, real
 * tokens over the real HTTP surface. Nothing is mocked: each request below
 * carries a token that was minted by the real store and is resolved by the
 * real `resolvePrincipal`.
 */
