/**
 * Real tests for `aziz status --json`'s journal-age computation (DÉFAUT 3,
 * incident 2026-09-07: `lastJournalEventAgeMs` came back `null` (or absent,
 * under its old, inconsistent name `lastEventAgeMs`) for agents whose
 * `state/audit.ndjson` really held events). A real `FileEventJournal`
 * (`@aziz/core`), a real `agent.yaml` (validated with `parseAgentConfig`), no
 * mock anywhere.
 *
 * Deliberately does NOT go through `buildProgram()`/`main.ts`: that pulls in
 * every registered command, `journal.ts` included, which imports `@aziz/web`
 * -- unrelated to this file and irrelevant to what is under test here. Only
 * `registerStatusCommand` is registered, on its own bare `Command`.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { writeSuspension, type Suspension } from '@aziz/agent-host';
import { FileEventJournal, parseAgentConfig } from '@aziz/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentPaths, ensureAgentLayout, ensureAzizHome } from '../home.js';
import { renderAgentYaml } from '../templates.js';
import { collectAgentStatuses, lastJournalEventAgeMs, registerStatusCommand } from './status.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-status-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

function buildTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerStatusCommand(program);
  return program;
}

async function run(args: string[]): Promise<void> {
  await buildTestProgram().parseAsync(args, { from: 'user' });
}

async function captureLog(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    return logSpy.mock.calls.map((call) => String(call[0])).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

/** Write a valid `agent.yaml` for `name` directly -- no identity/ssh-keygen needed here. */
async function createAgentYaml(name: string): Promise<void> {
  await ensureAzizHome(azizHome);
  const paths = await ensureAgentLayout(azizHome, name);
  const yamlText = renderAgentYaml({
    name,
    role: 'senior-engineer',
    firstName: 'Leo',
    displayName: 'Leo',
    handle: name,
    title: 'senior-engineer',
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo (AZIZ)',
  });
  parseAgentConfig(yamlText);
  await writeFile(paths.agentYaml, yamlText, { mode: 0o600 });
}

/**
 * Append `n` real events to `name`'s journal through a real
 * {@link FileEventJournal} -- the exact writer path the real host uses
 * (`AgentRuntime.append` in `@aziz/agent-host`). The HMAC key is a random
 * buffer rather than one derived from a real age vault: the vault's own
 * derivation is `ensureJournalHmacKey`'s concern (exercised elsewhere,
 * e.g. `ops.test.ts`), irrelevant to what is under test here -- a
 * `FileEventJournal` never reads its key back, only signs with it. Returns
 * the ISO timestamp of the LAST event appended.
 */
async function appendRealJournalEvents(name: string, count: number): Promise<string> {
  const paths = agentPaths(azizHome, name);
  const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey: randomBytes(32) });
  let lastTs = '';
  for (let i = 0; i < count; i += 1) {
    lastTs = new Date(Date.now() - (count - i) * 1000).toISOString();
    await journal.append({
      ts: lastTs,
      agent: name,
      type: 'session.usage',
      data: { costUsd: 0.01 },
    });
  }
  return lastTs;
}

describe('lastJournalEventAgeMs (real FileEventJournal)', () => {
  it('returns null when the journal file does not exist', async () => {
    const paths = agentPaths(azizHome, 'ghost');
    expect(await lastJournalEventAgeMs(paths.journal, Date.now())).toBeNull();
  });

  it('returns a positive age matching the LAST real event appended', async () => {
    await createAgentYaml('bob');
    const lastTs = await appendRealJournalEvents('bob', 3);
    const paths = agentPaths(azizHome, 'bob');

    const now = Date.now();
    const age = await lastJournalEventAgeMs(paths.journal, now);

    expect(age).not.toBeNull();
    expect(age).toBeGreaterThan(0);
    expect(age).toBeCloseTo(now - new Date(lastTs).getTime(), -2);
  });

  it('updates as further events are appended (age tracks the true last line, not the first)', async () => {
    await createAgentYaml('bob');
    const paths = agentPaths(azizHome, 'bob');
    const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey: randomBytes(32) });

    await journal.append({
      ts: '2020-01-01T00:00:00.000Z',
      agent: 'bob',
      type: 'session.start',
      data: {},
    });
    const oldAge = await lastJournalEventAgeMs(paths.journal, Date.now());

    const recentTs = new Date().toISOString();
    await journal.append({ ts: recentTs, agent: 'bob', type: 'session.usage', data: {} });
    const newAge = await lastJournalEventAgeMs(paths.journal, Date.now());

    expect(oldAge).toBeGreaterThan(newAge ?? Number.POSITIVE_INFINITY);
    expect(newAge).toBeLessThan(5000);
  });
});

describe('collectAgentStatuses (real Company-free, real journal)', () => {
  it('reports a non-null lastJournalEventAgeMs for an agent whose journal really holds events', async () => {
    await createAgentYaml('bob');
    await appendRealJournalEvents('bob', 2);

    const entries = await collectAgentStatuses(azizHome);
    const bob = entries.find((e) => e.name === 'bob');
    expect(bob).toBeDefined();
    expect(bob?.config).toBe('valide');
    expect(bob?.lastJournalEventAgeMs).not.toBeNull();
    expect(bob?.lastJournalEventAgeMs).toBeGreaterThan(0);
  });

  it('reports null for an agent that has no journal at all', async () => {
    await createAgentYaml('bob');
    const entries = await collectAgentStatuses(azizHome);
    expect(entries.find((e) => e.name === 'bob')?.lastJournalEventAgeMs).toBeNull();
  });

  it('reports it independently across several agents, each with its own journal', async () => {
    await createAgentYaml('bob');
    await createAgentYaml('alice');
    await appendRealJournalEvents('bob', 1);
    // `alice` gets none: her entry must stay null while bob's does not.

    const entries = await collectAgentStatuses(azizHome);
    expect(entries.find((e) => e.name === 'bob')?.lastJournalEventAgeMs).toBeGreaterThan(0);
    expect(entries.find((e) => e.name === 'alice')?.lastJournalEventAgeMs).toBeNull();
  });
});

describe('aziz status --json (real command, real journal)', () => {
  it('surfaces a positive lastJournalEventAgeMs through the actual CLI action', async () => {
    await createAgentYaml('bob');
    await appendRealJournalEvents('bob', 3);

    const output = await captureLog(() => run(['status', '--json']));
    const entries = JSON.parse(output) as { name: string; lastJournalEventAgeMs: number | null }[];
    const bob = entries.find((e) => e.name === 'bob');
    expect(bob?.lastJournalEventAgeMs).not.toBeNull();
    expect(bob?.lastJournalEventAgeMs).toBeGreaterThan(0);
  });
});

/**
 * `suspended` (phase 8, subscription resilience): `state/suspended.json`,
 * read the exact same way `AgentRuntime` writes it
 * (`@aziz/agent-host`'s `writeSuspension`), surfaced by both
 * {@link collectAgentStatuses} and the real `aziz status --json` action.
 */
describe('suspended (state/suspended.json, phase 8)', () => {
  const suspension: Suspension = {
    reason: 'subscription_limit',
    window: 'five_hour',
    since: '2026-09-07T10:00:00.000Z',
    resumeAt: '2026-09-07T15:00:00.000Z',
  };

  it('is null for an agent that is not suspended', async () => {
    await createAgentYaml('bob');
    const entries = await collectAgentStatuses(azizHome);
    expect(entries.find((e) => e.name === 'bob')?.suspended).toBeNull();
  });

  it('surfaces state/suspended.json through collectAgentStatuses', async () => {
    await createAgentYaml('bob');
    const paths = agentPaths(azizHome, 'bob');
    await writeSuspension(paths.stateDir, suspension);

    const entries = await collectAgentStatuses(azizHome);
    expect(entries.find((e) => e.name === 'bob')?.suspended).toEqual(suspension);
  });

  it('surfaces it through the real aziz status --json action', async () => {
    await createAgentYaml('bob');
    const paths = agentPaths(azizHome, 'bob');
    await writeSuspension(paths.stateDir, suspension);

    const output = await captureLog(() => run(['status', '--json']));
    const entries = JSON.parse(output) as { name: string; suspended: Suspension | null }[];
    expect(entries.find((e) => e.name === 'bob')?.suspended).toEqual(suspension);
  });

  it('prints a suspended line in the human-readable output', async () => {
    await createAgentYaml('bob');
    const paths = agentPaths(azizHome, 'bob');
    await writeSuspension(paths.stateDir, suspension);

    const output = await captureLog(() => run(['status']));
    expect(output).toMatch(
      /suspendu\s*: oui \(five_hour, reprise prevue 2026-09-07T15:00:00\.000Z\)/,
    );
  });
});
