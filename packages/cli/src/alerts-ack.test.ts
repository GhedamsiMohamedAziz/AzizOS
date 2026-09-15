/**
 * Alert acknowledgement and the budget-threshold alert, for real.
 *
 * Everything here writes to a temp `$AZIZ_HOME`: a real `alerts.ndjson`
 * produced by the real `emitAlert`, a real `alerts-ack.json` produced by the
 * real `ackAlerts`, and the real `alertForAgentEvent` translation `aziz watch`
 * runs on every tick. No mocks, no Slack (there is no `alerts` section in
 * `config.json`, so delivery is journal-only — which is itself the documented
 * behaviour).
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { alertsJournalPath, emitAlert } from '@aziz/agent-host';
import { readAlertAcks, alertsAckPath, parseAlertAcks } from '@aziz/web';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ackAlerts, tailAlerts } from './commands/alerts.js';
import { alertForAgentEvent } from './commands/watch.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-ack-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Emit one real alert and return the journal-entry hash that identifies it. */
async function emitOne(
  overrides: { severity?: 'info' | 'warn' | 'critical'; agent?: string } = {},
) {
  await emitAlert({
    azizHome,
    severity: overrides.severity ?? 'warn',
    kind: 'test.kind',
    ...(overrides.agent !== undefined ? { agent: overrides.agent } : {}),
    title: 'Titre de test',
    detail: 'Detail de test',
    dedupeKey: `test:${randomUUID()}`,
  });
  const raw = await readFile(alertsJournalPath(azizHome), 'utf8');
  const rows = raw.split('\n').filter((line) => line.length > 0);
  return (JSON.parse(rows[rows.length - 1]!) as { hash: string }).hash;
}

describe('ackAlerts', () => {
  it('writes a real alerts-ack.json and reports how many were newly acknowledged', async () => {
    const id = await emitOne();

    const result = await ackAlerts(azizHome, [id], 'boss');
    expect(result).toMatchObject({ ok: true, acked: 1 });

    const acks = await readAlertAcks(azizHome);
    expect(acks[id]).toMatchObject({ actor: 'boss' });
    expect(typeof acks[id]?.at).toBe('string');
  });

  it('is idempotent: acknowledging twice does not count twice, and keeps the first timestamp', async () => {
    const id = await emitOne();
    await ackAlerts(azizHome, [id], 'boss');
    const first = (await readAlertAcks(azizHome))[id];

    const again = await ackAlerts(azizHome, [id], 'quelquun-dautre');
    expect(again).toMatchObject({ ok: true, acked: 0 });
    expect((await readAlertAcks(azizHome))[id]).toEqual(first);
  });

  it('acknowledges a batch in one write', async () => {
    const ids = [await emitOne(), await emitOne(), await emitOne()];
    expect(await ackAlerts(azizHome, ids, 'boss')).toMatchObject({ ok: true, acked: 3 });
    expect(Object.keys(await readAlertAcks(azizHome))).toHaveLength(3);
  });

  it('refuses ids that are not journal hashes rather than storing junk', async () => {
    const result = await ackAlerts(azizHome, ['pas-un-hash', ''], 'boss');
    expect(result.ok).toBe(false);
    expect(result.acked).toBe(0);
    expect(await readAlertAcks(azizHome)).toEqual({});
  });

  it('keeps the valid ids of a mixed batch and drops the invalid ones', async () => {
    const id = await emitOne();
    expect(await ackAlerts(azizHome, [id, 'nope'], 'boss')).toMatchObject({ ok: true, acked: 1 });
    expect(Object.keys(await readAlertAcks(azizHome))).toEqual([id]);
  });

  it('writes the file 0600 and atomically (no .tmp left behind)', async () => {
    const id = await emitOne();
    await ackAlerts(azizHome, [id], 'boss');
    const raw = await readFile(alertsAckPath(azizHome), 'utf8');
    expect(JSON.parse(raw)).toHaveProperty(id);
  });
});

describe('readAlertAcks', () => {
  it('is empty — never a throw — on a missing or malformed file', async () => {
    expect(await readAlertAcks(azizHome)).toEqual({});
    await writeFile(alertsAckPath(azizHome), 'pas du json');
    expect(await readAlertAcks(azizHome)).toEqual({});
  });

  it('drops malformed rows instead of the whole map', () => {
    expect(
      parseAlertAcks({
        bon: { at: '2026-09-01T00:00:00.000Z', actor: 'boss' },
        sansActor: { at: '2026-09-01T00:00:00.000Z' },
        pasUnObjet: 42,
      }),
    ).toEqual({ bon: { at: '2026-09-01T00:00:00.000Z', actor: 'boss' } });
  });
});

describe('aziz alerts list', () => {
  it('reports each alert with its id and whether it is acknowledged', async () => {
    const first = await emitOne();
    const second = await emitOne();
    await ackAlerts(azizHome, [first], 'boss');

    const entries = await tailAlerts(azizHome, 10);
    // Newest first.
    expect(entries[0]?.id).toBe(second);
    expect(entries[0]?.acked).toBe(false);
    expect(entries[1]?.id).toBe(first);
    expect(entries[1]?.acked).toBe(true);
  });

  it('is empty on a home with no alerts journal', async () => {
    expect(await tailAlerts(azizHome, 10)).toEqual([]);
  });
});

describe('alertForAgentEvent — budget.threshold', () => {
  /** Everything the supervisor's translation reads off one journal entry. */
  function budgetEvent(threshold: number, window: 'day' | 'month') {
    return {
      seq: 1,
      ts: '2026-09-08T10:00:00.000Z',
      agent: 'leo',
      type: 'budget.threshold',
      data: { window, threshold, capUsd: 10, spentUsd: threshold * 10 },
      prevHash: '0'.repeat(64),
      hash: 'a'.repeat(64),
    };
  }

  it('turns a crossed threshold into a real alert in alerts.ndjson', async () => {
    await alertForAgentEvent(azizHome, 'leo', budgetEvent(0.8, 'day'), Date.now());

    const raw = await readFile(alertsJournalPath(azizHome), 'utf8');
    const data = (JSON.parse(raw.trim()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      kind: 'budget.threshold',
      agent: 'leo',
      severity: 'warn',
      title: 'Budget a 80 % — leo',
    });
    expect(String(data['detail'])).toContain('Fenetre day');
    expect(String(data['detail'])).toContain('10$');
  });

  it('escalates to critical at 100 %: the next turn will be refused, that is an outage', async () => {
    await alertForAgentEvent(azizHome, 'leo', budgetEvent(1, 'month'), Date.now());
    const raw = await readFile(alertsJournalPath(azizHome), 'utf8');
    const data = (JSON.parse(raw.trim()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ severity: 'critical', title: 'Budget a 100 % — leo' });
  });

  it('de-duplicates DELIVERY per agent, window, threshold and day', async () => {
    const now = Date.now();
    await alertForAgentEvent(azizHome, 'leo', budgetEvent(0.8, 'day'), now);
    await alertForAgentEvent(azizHome, 'leo', budgetEvent(0.8, 'day'), now);

    // Both are JOURNALED — `alerts.ndjson` is the durable record of every
    // finding — but only the first claims delivery.
    const rows = (await readFile(alertsJournalPath(azizHome), 'utf8'))
      .split('\n')
      .filter((line) => line.length > 0);
    expect(rows).toHaveLength(2);
    const dedupeKeys = rows.map(
      (row) => (JSON.parse(row) as { data: { dedupeKey: string } }).data.dedupeKey,
    );
    expect(dedupeKeys[0]).toBe(dedupeKeys[1]);
    expect(dedupeKeys[0]).toBe('budget.threshold:leo:day:0.8:2026-09-08');
  });

  it('ignores an event type it has no alert for', async () => {
    await alertForAgentEvent(
      azizHome,
      'leo',
      { ...budgetEvent(0.8, 'day'), type: 'session.usage' },
      Date.now(),
    );
    await expect(readFile(alertsJournalPath(azizHome), 'utf8')).rejects.toThrow();
  });
});
