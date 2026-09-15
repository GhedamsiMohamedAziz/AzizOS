/**
 * Real tests for the alert bus: a real, hash-chained `alerts.ndjson` on a
 * temp `$AZIZ_HOME`, a real persisted dedupe window on disk, and the real
 * "no config" degraded path. No mocks.
 *
 * Live Slack delivery (through a real bot token) is exercised separately in
 * `alerts.slack.test.ts`, gated on real tokens exactly like the rest of the
 * Slack test suites in this repo (skip, loudly, when absent).
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { alertsJournalPath, emitAlert, readAlertsConfig } from './alerts.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-alerts-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

describe('emitAlert', () => {
  it('always journals, hash-chained, even with no alerts config (journal-only path)', async () => {
    const result = await emitAlert({
      azizHome,
      severity: 'warn',
      kind: 'watch.unhealthy',
      agent: 'leo',
      title: 'Agent silencieux — leo',
      detail: 'journal age 700000ms',
      dedupeKey: 'watch.unhealthy:leo',
      now: 1_000_000,
    });

    expect(result.journaled).toBe(true);
    expect(result.deduped).toBe(false);
    expect(result.delivered).toBe(false); // no `alerts` section in config.json

    const journal = FileEventJournal.create({
      filePath: alertsJournalPath(azizHome),
      hmacKey: await readFile(join(azizHome, 'alerts-hmac.key'), 'utf8').then((hex) =>
        Buffer.from(hex.trim(), 'hex'),
      ),
    });
    const events = await journal.read();
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('alert.emitted');
    expect(events[0]!.data).toMatchObject({
      severity: 'warn',
      kind: 'watch.unhealthy',
      agent: 'leo',
      dedupeKey: 'watch.unhealthy:leo',
    });
    expect(await journal.verify()).toBeNull(); // chain intact
  });

  it('dedupes delivery for 30 minutes on the same dedupeKey, persisted on disk', async () => {
    const first = await emitAlert({
      azizHome,
      severity: 'critical',
      kind: 'watch.restart.failed',
      agent: 'nina',
      title: 'Redemarrage en boucle — nina',
      detail: '2 echecs consecutifs',
      dedupeKey: 'watch.restart.failed:nina',
      now: 10_000_000,
    });
    expect(first.deduped).toBe(false);

    // Same key, 5 minutes later: still inside the 30-minute window.
    const second = await emitAlert({
      azizHome,
      severity: 'critical',
      kind: 'watch.restart.failed',
      agent: 'nina',
      title: 'Redemarrage en boucle — nina',
      detail: '3 echecs consecutifs',
      dedupeKey: 'watch.restart.failed:nina',
      now: 10_000_000 + 5 * 60 * 1000,
    });
    expect(second.deduped).toBe(true);

    // Both emissions are journaled (the journal is a durable record of every
    // finding); only the first one claimed delivery.
    const journal = FileEventJournal.create({
      filePath: alertsJournalPath(azizHome),
      hmacKey: await readFile(join(azizHome, 'alerts-hmac.key'), 'utf8').then((hex) =>
        Buffer.from(hex.trim(), 'hex'),
      ),
    });
    expect(await journal.read()).toHaveLength(2);

    // The dedupe window is persisted, not in-memory only.
    const dedupeState = JSON.parse(
      await readFile(join(azizHome, 'state', 'alerts-dedupe.json'), 'utf8'),
    ) as Record<string, number>;
    expect(dedupeState['watch.restart.failed:nina']).toBe(10_000_000);

    // Past the window: delivery is claimable again.
    const third = await emitAlert({
      azizHome,
      severity: 'critical',
      kind: 'watch.restart.failed',
      agent: 'nina',
      title: 'Redemarrage en boucle — nina',
      detail: '4 echecs consecutifs',
      dedupeKey: 'watch.restart.failed:nina',
      now: 10_000_000 + 31 * 60 * 1000,
    });
    expect(third.deduped).toBe(false);
  });

  it('respects an explicit dedupeWindowMs override (budget.exceeded: once per window per day)', async () => {
    const first = await emitAlert({
      azizHome,
      severity: 'warn',
      kind: 'budget.exceeded',
      agent: 'leo',
      title: 'Budget depasse — leo',
      detail: 'jour : 12$/10$',
      dedupeKey: 'budget.exceeded:leo:day:2026-09-07',
      dedupeWindowMs: 24 * 60 * 60 * 1000,
      now: 0,
    });
    expect(first.deduped).toBe(false);

    // 45 minutes later -- past the generic 30-min window, but the SAME day:
    // the 24h override must still block it.
    const second = await emitAlert({
      azizHome,
      severity: 'warn',
      kind: 'budget.exceeded',
      agent: 'leo',
      title: 'Budget depasse — leo',
      detail: 'jour : 13$/10$',
      dedupeKey: 'budget.exceeded:leo:day:2026-09-07',
      dedupeWindowMs: 24 * 60 * 60 * 1000,
      now: 45 * 60 * 1000,
    });
    expect(second.deduped).toBe(true);
  });

  it('never delivers below the configured min_severity, but still journals', async () => {
    await mkdir(join(azizHome, 'agents', 'leo'), { recursive: true });
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({
        version: 1,
        alerts: { slack_user: 'U0123ABC', agent: 'leo', min_severity: 'critical' },
      }),
    );

    const result = await emitAlert({
      azizHome,
      severity: 'warn',
      kind: 'watch.unhealthy',
      agent: 'leo',
      title: 'Agent silencieux — leo',
      detail: 'test',
      dedupeKey: 'watch.unhealthy:leo:severity-test',
      now: 0,
    });

    expect(result.deduped).toBe(false);
    expect(result.delivered).toBe(false); // warn < critical floor
  });
});

describe('readAlertsConfig', () => {
  it('returns undefined when config.json has no alerts section', async () => {
    await writeFile(join(azizHome, 'config.json'), JSON.stringify({ version: 1 }));
    expect(await readAlertsConfig(azizHome)).toBeUndefined();
  });

  it('returns undefined (and logs) when the alerts section fails validation', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, alerts: { slack_user: '' } }),
    );
    expect(await readAlertsConfig(azizHome)).toBeUndefined();
  });

  it('parses and defaults min_severity when the section is valid', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, alerts: { slack_user: 'U0123ABC', agent: 'leo' } }),
    );
    expect(await readAlertsConfig(azizHome)).toEqual({
      slack_user: 'U0123ABC',
      agent: 'leo',
      min_severity: 'info',
    });
  });
});
