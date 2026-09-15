/**
 * Real tests for `aziz alerts list|test`: a real, hash-chained
 * `alerts.ndjson` (through `@aziz/agent-host`'s `emitAlert`), read back via
 * `tailAlerts` and the registered `list`/`test` commands on a bare
 * `Command`. No mocks.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emitAlert } from '@aziz/agent-host';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAlertsCommand, tailAlerts } from './alerts.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-alerts-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = new Command();
  registerAlertsCommand(program);
  await program.parseAsync(args, { from: 'user' });
}

describe('tailAlerts', () => {
  it('returns [] when alerts.ndjson does not exist yet', async () => {
    expect(await tailAlerts(azizHome, 20)).toEqual([]);
  });

  it('returns real alerts, newest first, bounded by n', async () => {
    for (let i = 0; i < 3; i += 1) {
      await emitAlert({
        azizHome,
        severity: 'warn',
        kind: 'watch.unhealthy',
        agent: `agent-${String(i)}`,
        title: `Titre ${String(i)}`,
        detail: `Detail ${String(i)}`,
        dedupeKey: `k${String(i)}`,
        now: i,
      });
    }

    const entries = await tailAlerts(azizHome, 20);
    expect(entries).toHaveLength(3);
    // Newest first.
    expect(entries[0]).toMatchObject({ agent: 'agent-2', title: 'Titre 2', severity: 'warn' });
    expect(entries[2]).toMatchObject({ agent: 'agent-0' });

    expect(await tailAlerts(azizHome, 1)).toHaveLength(1);
  });
});

describe('aziz alerts list / test', () => {
  it('"list" prints "Aucune alerte." when there is nothing yet', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await run(['alerts', 'list']);
      expect(logSpy).toHaveBeenCalledWith('Aucune alerte.');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('"list --json" prints real journaled alerts as JSON', async () => {
    await emitAlert({
      azizHome,
      severity: 'critical',
      kind: 'policy.violation.detected',
      agent: 'nina',
      title: 'Violation',
      detail: 'detail',
      dedupeKey: 'k',
      now: 0,
    });

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await run(['alerts', 'list', '--json']);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const printed = JSON.parse(logSpy.mock.calls[0]![0] as string) as Array<{
        kind: string;
        agent: string | null;
      }>;
      expect(printed).toHaveLength(1);
      expect(printed[0]).toMatchObject({ kind: 'policy.violation.detected', agent: 'nina' });
    } finally {
      logSpy.mockRestore();
    }
  });

  it('"test" emits a real alert, journaled and readable back through "list"', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await run(['alerts', 'test']);
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Alerte journalisee'));
    } finally {
      logSpy.mockRestore();
    }

    const entries = await tailAlerts(azizHome, 5);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'alerts.test', severity: 'info' });
  });
});
