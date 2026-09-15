/**
 * Real tests for the admin audit reader: a REAL `FileEventJournal` writes a
 * REAL hash-chained, HMAC-signed `admin-audit.ndjson` in a temp `$AZIZ_HOME`,
 * and the reader is asked the questions the dashboard asks it. No mocks.
 *
 * The point of the tamper test is that it is a genuine tamper: the file is
 * edited on disk after the fact, exactly as an attacker or a careless `sed`
 * would, and the reader must say so rather than serving the edited row as
 * genuine.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ADMIN_AUDIT_FILE,
  adminAuditFilesInOrder,
  filterAuditEntries,
  parseAuditAction,
  readAdminAudit,
  readAdminAuditAll,
  toAuditEntry,
  verifyAdminAuditWindow,
} from './admin-audit.js';
import { readJournalBounded } from './journal-threads.js';
import { parseJournalLines } from './journal-verify.js';

let azizHome: string;
let hmacKey: Buffer;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-audit-'));
  hmacKey = randomBytes(32);
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

function journal(filePath: string): FileEventJournal {
  return FileEventJournal.create({ filePath, hmacKey });
}

/** Write `count` real admin entries, alternating accepted and refused. */
async function seedTrail(count: number): Promise<void> {
  const j = journal(join(azizHome, ADMIN_AUDIT_FILE));
  for (let i = 0; i < count; i += 1) {
    const refused = i % 2 === 1;
    await j.append({
      ts: new Date(Date.UTC(2026, 8, 1, 0, i)).toISOString(),
      agent: 'dashboard-admin',
      type: refused ? 'admin.deploy.refused' : 'admin.deploy',
      data: refused
        ? { agent: `a${String(i % 3)}`, reason: 'hote arrete' }
        : { agent: `a${String(i % 3)}`, pid: 1000 + i },
    });
  }
}

describe('parseAuditAction', () => {
  it('strips the admin prefix and the refused suffix, keeping one filterable action', () => {
    expect(parseAuditAction('admin.deploy')).toEqual({ action: 'deploy', refused: false });
    expect(parseAuditAction('admin.deploy.refused')).toEqual({ action: 'deploy', refused: true });
    expect(parseAuditAction('admin.company.task.created')).toEqual({
      action: 'company.task.created',
      refused: false,
    });
  });

  it('leaves a type with no admin prefix alone', () => {
    expect(parseAuditAction('journal.rotated')).toEqual({
      action: 'journal.rotated',
      refused: false,
    });
  });
});

describe('toAuditEntry', () => {
  it('lifts agent and reason out of the payload and keeps the rest as the excerpt', async () => {
    const j = journal(join(azizHome, ADMIN_AUDIT_FILE));
    await j.append({
      ts: '2026-09-01T00:00:00.000Z',
      agent: 'dashboard-admin',
      type: 'admin.policy.updated.refused',
      data: { agent: 'leo', reason: 'regle protegee', added: ['deny:Bash'] },
    });
    const [line] = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    const entry = toAuditEntry(line!);

    expect(entry.actor).toBe('dashboard-admin');
    expect(entry.action).toBe('policy.updated');
    expect(entry.refused).toBe(true);
    expect(entry.agent).toBe('leo');
    expect(entry.reason).toBe('regle protegee');
    // The excerpt carries what is left, and neither `agent` nor `reason` twice.
    expect(entry.excerpt).toContain('deny:Bash');
    expect(entry.excerpt).not.toContain('regle protegee');
  });

  it('says "inconnu" rather than inventing an agent when the request named none', async () => {
    const j = journal(join(azizHome, ADMIN_AUDIT_FILE));
    await j.append({
      ts: '2026-09-01T00:00:00.000Z',
      agent: 'dashboard-admin',
      type: 'admin.unauthorized.refused',
      data: { agent: 'inconnu', reason: '401 sur /api/admin/deploy' },
    });
    const [line] = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    expect(toAuditEntry(line!).agent).toBe('inconnu');
  });
});

describe('filterAuditEntries', () => {
  it('filters by action, agent, actor and lower time bound, and combines them', async () => {
    await seedTrail(6);
    const lines = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    const entries = lines.map(toAuditEntry);

    expect(filterAuditEntries(entries, { action: 'deploy' })).toHaveLength(6);
    expect(filterAuditEntries(entries, { agent: 'a0' })).toHaveLength(2);
    expect(filterAuditEntries(entries, { actor: 'quelquun-dautre' })).toHaveLength(0);
    expect(
      filterAuditEntries(entries, { since: '2026-09-01T00:03:00.000Z' }).map((e) => e.seq),
    ).toEqual([4, 5, 6]);
    expect(
      filterAuditEntries(entries, { agent: 'a0', since: '2026-09-01T00:03:00.000Z' }),
    ).toHaveLength(1);
  });

  it('treats an empty filter string as "no filter", not as "match the empty string"', async () => {
    await seedTrail(3);
    const lines = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    const entries = lines.map(toAuditEntry);
    expect(
      filterAuditEntries(entries, { action: '', agent: '', actor: '', since: '' }),
    ).toHaveLength(3);
  });
});

describe('verifyAdminAuditWindow', () => {
  it('accepts a genuine chain', async () => {
    await seedTrail(4);
    const lines = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    expect(verifyAdminAuditWindow(lines, hmacKey)).toEqual({ chainOk: true });
  });

  it('detects a row edited on disk, and names the seq it broke at', async () => {
    await seedTrail(4);
    const path = join(azizHome, ADMIN_AUDIT_FILE);
    const rows = (await readFile(path, 'utf8')).split('\n').filter((l) => l.length > 0);
    // A real tamper: rewrite the agent an action targeted, leaving the hash
    // and HMAC untouched -- exactly what an editor or a `sed` produces.
    const tampered = JSON.parse(rows[2]!) as { data: Record<string, unknown> };
    tampered.data['agent'] = 'quelquun-dautre';
    rows[2] = JSON.stringify(tampered);
    await writeFile(path, `${rows.join('\n')}\n`);

    const verdict = verifyAdminAuditWindow(
      parseJournalLines(await readFile(path, 'utf8')),
      hmacKey,
    );
    expect(verdict.chainOk).toBe(false);
    expect(verdict.brokenAtSeq).toBe(3);
  });

  it('detects a re-signed row when the HMAC key is not the attacker’s', async () => {
    await seedTrail(3);
    const path = join(azizHome, ADMIN_AUDIT_FILE);
    // Rebuild the whole file with a DIFFERENT key: the hash chain is then
    // internally consistent, and only the HMAC catches it. This is the
    // "rewrite attack" the journal's HMAC exists for.
    const forgedKey = randomBytes(32);
    await rm(path, { force: true });
    await rm(`${path}.head`, { force: true });
    const forged = FileEventJournal.create({ filePath: path, hmacKey: forgedKey });
    await forged.append({
      ts: '2026-09-01T00:00:00.000Z',
      agent: 'dashboard-admin',
      type: 'admin.deploy',
      data: { agent: 'leo' },
    });

    const verdict = verifyAdminAuditWindow(
      parseJournalLines(await readFile(path, 'utf8')),
      hmacKey,
    );
    expect(verdict.chainOk).toBe(false);
  });

  it('does not require the window to start at seq 1', async () => {
    await seedTrail(5);
    const lines = parseJournalLines(await readFile(join(azizHome, ADMIN_AUDIT_FILE), 'utf8'));
    // A bounded read legitimately starts mid-chain: the ZERO_HASH anchor must
    // not be asserted there, or every long trail would report itself broken.
    expect(verifyAdminAuditWindow(lines.slice(2), hmacKey)).toEqual({ chainOk: true });
  });

  it('accepts an empty window', () => {
    expect(verifyAdminAuditWindow([], hmacKey)).toEqual({ chainOk: true });
  });
});

describe('adminAuditFilesInOrder', () => {
  it('is just the live file when no archive directory exists', async () => {
    expect(await adminAuditFilesInOrder(azizHome)).toEqual([join(azizHome, ADMIN_AUDIT_FILE)]);
  });

  it('puts sorted archives before the live file', async () => {
    await mkdir(join(azizHome, 'archive'), { recursive: true });
    await writeFile(join(azizHome, 'archive', 'admin-audit-2026-09-02.ndjson'), '');
    await writeFile(join(azizHome, 'archive', 'admin-audit-2026-09-01.ndjson'), '');
    // An unrelated file in the same directory must not be read as audit.
    await writeFile(join(azizHome, 'archive', 'autre.ndjson'), '');

    expect(await adminAuditFilesInOrder(azizHome)).toEqual([
      join(azizHome, 'archive', 'admin-audit-2026-09-01.ndjson'),
      join(azizHome, 'archive', 'admin-audit-2026-09-02.ndjson'),
      join(azizHome, ADMIN_AUDIT_FILE),
    ]);
  });
});

describe('readAdminAudit', () => {
  it('answers newest first, pages with limit/offset, and reports the true total', async () => {
    await seedTrail(10);

    const first = await readAdminAudit(azizHome, { limit: 3 }, hmacKey, readJournalBounded);
    expect(first.total).toBe(10);
    expect(first.chainOk).toBe(true);
    expect(first.entries.map((e) => e.seq)).toEqual([10, 9, 8]);

    const second = await readAdminAudit(
      azizHome,
      { limit: 3, offset: 3 },
      hmacKey,
      readJournalBounded,
    );
    expect(second.entries.map((e) => e.seq)).toEqual([7, 6, 5]);
  });

  it('applies filters BEFORE paging, so "the 3 latest refusals" really is that', async () => {
    await seedTrail(10);
    const result = await readAdminAudit(
      azizHome,
      { limit: 3, action: 'deploy', agent: 'a1' },
      hmacKey,
      readJournalBounded,
    );
    expect(result.entries.every((entry) => entry.agent === 'a1')).toBe(true);
    expect(result.total).toBe(3);
  });

  it('reads archives and the live file as one trail', async () => {
    await mkdir(join(azizHome, 'archive'), { recursive: true });
    const archived = journal(join(azizHome, 'archive', 'admin-audit-2026-08.ndjson'));
    await archived.append({
      ts: '2026-08-01T00:00:00.000Z',
      agent: 'dashboard-admin',
      type: 'admin.stop',
      data: { agent: 'vieux' },
    });
    await seedTrail(2);

    const result = await readAdminAudit(azizHome, {}, hmacKey, readJournalBounded);
    expect(result.total).toBe(3);
    expect(result.entries.map((entry) => entry.agent)).toContain('vieux');
  });

  it('returns the rows even when the chain is broken — hiding them would hide the incident', async () => {
    await seedTrail(4);
    const path = join(azizHome, ADMIN_AUDIT_FILE);
    const rows = (await readFile(path, 'utf8')).split('\n').filter((l) => l.length > 0);
    const tampered = JSON.parse(rows[1]!) as { data: Record<string, unknown> };
    tampered.data['agent'] = 'efface';
    rows[1] = JSON.stringify(tampered);
    await writeFile(path, `${rows.join('\n')}\n`);

    const result = await readAdminAudit(azizHome, {}, hmacKey, readJournalBounded);
    expect(result.chainOk).toBe(false);
    expect(result.chainBrokenAtSeq).toBe(2);
    expect(result.entries).toHaveLength(4);
  });

  it('answers an empty, verified trail on a home that has none', async () => {
    const result = await readAdminAudit(azizHome, {}, hmacKey, readJournalBounded);
    expect(result).toMatchObject({ entries: [], total: 0, chainOk: true, truncated: false });
  });
});

describe('readAdminAuditAll', () => {
  it('returns every matching entry, unpaged, for the NDJSON export', async () => {
    await seedTrail(10);
    const all = await readAdminAuditAll(azizHome, { limit: 2 }, readJournalBounded);
    // `limit` is meaningless here on purpose: the export is the full filtered
    // set, not the page the table happened to be showing.
    expect(all).toHaveLength(10);
    expect(all[0]?.seq).toBe(10);
  });

  it('honours the filters', async () => {
    await seedTrail(10);
    const refused = (await readAdminAuditAll(azizHome, { agent: 'a2' }, readJournalBounded)).map(
      (entry) => entry.agent,
    );
    expect(refused).toEqual(['a2', 'a2', 'a2']);
  });
});
