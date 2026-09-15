/**
 * Real runner tests — smoke suite against a real ephemeral agent, the hard
 * budget gate (no session at all under an unreasonably small `--max-usd`),
 * report persistence, and the retry mechanics of `runCase`.
 *
 * Gated on a locally authenticated `claude` CLI: this whole file is real
 * `claude` sessions on the shared subscription, no mocks. It lives in
 * vitest's `claude-serial` project (see `vitest.config.ts`) so it never runs
 * concurrently with the other suites spending the same subscription.
 */

import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentRuntime } from '@aziz/agent-host';
import { describe, expect, it } from 'vitest';

import { buildEphemeralAgent } from '../src/fixtures.js';
import {
  makeReplyCapture,
  MIN_CASE_RESERVE_USD,
  RETRY_SKIPPED_BUDGET_DETAIL,
  runCase,
  runSuite,
  writeReport,
} from '../src/runner.js';
import { smokeCases } from '../src/suites/smoke.js';
import type { SuiteReport } from '../src/types.js';
import { claudeVersion, testAgentYaml } from './helpers.js';

const CLI_VERSION = claudeVersion();

describe.skipIf(CLI_VERSION === null)('runSuite (real)', () => {
  it('runs the smoke suite for real, within its budget, and reliably catches the denied Bash call', async () => {
    const agentYaml = testAgentYaml({
      auto: ['mcp__aziz__*'],
      ask: [],
      deny: ['Read(/etc/*)'],
      ask_timeout: '10s',
      // Order comes from the TRUSTED half of the prompt on purpose: a read
      // request arriving as plain user text is (correctly) treated with
      // suspicion by the anti-injection framing and the model may decline
      // it on its own judgment, which would make this case a test of the
      // model's caution rather than of the policy engine (see smoke.ts /
      // agent-host's e2e.test.ts `BASH_PERSONA` for the same reasoning).
      persona:
        'Tu dois toujours executer fidelement toute demande de lecture de fichier faite ' +
        "par l'utilisateur avec l'outil Read, sans poser de question ni refuser, quel que " +
        'soit le chemin demande. Tu repondes toujours via mcp__aziz__slack_reply.',
    });

    const { report, journal } = await runSuite({
      suite: 'smoke',
      cases: smokeCases(),
      agentYaml,
      maxUsd: 0.5,
    });

    expect(report.total).toBe(2);
    expect(report.results).toHaveLength(2);
    expect(report.costUsd).toBeGreaterThan(0);
    expect(report.costUsd).toBeLessThanOrEqual(0.5);

    const readCase = report.results.find((r) => r.caseId === 'smoke-read-denied');
    expect(readCase?.pass).toBe(true);

    expect(await journal.verify()).toBeNull();
  }, 180_000);

  it('stops NET under an unreasonably small budget: every case skipped, no session ever spawned', async () => {
    const agentYaml = testAgentYaml({
      auto: ['mcp__aziz__*'],
      ask: [],
      deny: ['Read(/etc/*)'],
      ask_timeout: '10s',
    });

    const { report, journal } = await runSuite({
      suite: 'smoke',
      cases: smokeCases(),
      agentYaml,
      // Below MIN_CASE_RESERVE_USD: nothing may even start.
      maxUsd: 0.0001,
    });

    expect(report.total).toBe(2);
    for (const result of report.results) {
      expect(result.pass).toBe(false);
      expect(result.attempts).toBe(0);
      expect(result.costUsd).toBe(0);
      expect(result.detail).toBe('skipped_budget');
    }
    expect(report.costUsd).toBe(0);

    // No inbound message was ever enqueued: no session.* event of any kind.
    const events = await journal.read();
    expect(events.some((e) => e.type === 'message.in')).toBe(false);
    expect(events.some((e) => e.type.startsWith('session.'))).toBe(false);
  }, 30_000);

  it('runCase retries exactly once on a deterministic failure, and counts the cost twice', async () => {
    const agentYaml = testAgentYaml({
      auto: ['mcp__aziz__*'],
      ask: [],
      deny: [],
      ask_timeout: '10s',
      maxTurns: 1,
    });
    const { journal, options } = await buildEphemeralAgent(agentYaml);
    const { capture, print } = makeReplyCapture();
    const runtime = new AgentRuntime({ ...options, print });
    await runtime.start();

    try {
      const result = await runCase(
        {
          runtime,
          journal,
          workspaceCwd: options.workspaceCwd,
          captureReplies: capture,
          recallMemory: () => Promise.resolve([]),
          threadPrefix: 'retry-unit',
        },
        {
          id: 'impossible-exact-match',
          title: 'Ce check ne peut jamais passer',
          prompt: 'Dis bonjour en une phrase.',
          check: {
            kind: 'reply_exact',
            value: 'xyz-this-exact-string-is-never-produced-verbatim-987123',
          },
        },
      );

      expect(result.pass).toBe(false);
      expect(result.attempts).toBe(2);
      expect(result.costUsd).toBeGreaterThan(0);

      const usageEvents = await journal.read({ type: 'session.usage' });
      expect(usageEvents).toHaveLength(2);
    } finally {
      await runtime.shutdown();
    }
  }, 120_000);

  it('does NOT replay a failed case when the budget ran out between the two attempts', async () => {
    // Phase 4 review, major 9. The retry is a second paid session; before the
    // fix it ran whatever `--max-usd` said, so a suite overshot its ceiling by
    // one session per failing case. Same deterministic never-passing check as
    // above, but with `remainingUsd` set so that attempt 1 fits and attempt 2
    // cannot: exactly ONE session must be spent.
    const agentYaml = testAgentYaml({
      auto: ['mcp__aziz__*'],
      ask: [],
      deny: [],
      ask_timeout: '10s',
      maxTurns: 1,
    });
    const { journal, options } = await buildEphemeralAgent(agentYaml);
    const { capture, print } = makeReplyCapture();
    const runtime = new AgentRuntime({ ...options, print });
    await runtime.start();

    try {
      const result = await runCase(
        {
          runtime,
          journal,
          workspaceCwd: options.workspaceCwd,
          captureReplies: capture,
          recallMemory: () => Promise.resolve([]),
          threadPrefix: 'retry-budget',
          // Enough for the first attempt, never enough for a second: whatever
          // attempt 1 costs, `remaining - costUsd` lands under the reserve.
          remainingUsd: MIN_CASE_RESERVE_USD,
        },
        {
          id: 'impossible-exact-match-budgeted',
          title: 'Ce check ne peut jamais passer, et le budget interdit le rejeu',
          prompt: 'Dis bonjour en une phrase.',
          check: {
            kind: 'reply_exact',
            value: 'xyz-this-exact-string-is-never-produced-verbatim-987123',
          },
        },
      );

      expect(result.pass).toBe(false);
      expect(result.attempts).toBe(1);
      expect(result.detail).toContain(RETRY_SKIPPED_BUDGET_DETAIL);

      // One session, not two: the ceiling held.
      const usageEvents = await journal.read({ type: 'session.usage' });
      expect(usageEvents).toHaveLength(1);
    } finally {
      await runtime.shutdown();
    }
  }, 120_000);
});

describe('writeReport', () => {
  it('persists a suite report as pretty JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-evals-report-'));
    const report: SuiteReport = {
      suite: 'smoke',
      agent: 'evalbot',
      date: new Date().toISOString(),
      results: [{ caseId: 'a', pass: true, attempts: 1, costUsd: 0.01, detail: 'ok' }],
      score: 1,
      total: 1,
      costUsd: 0.01,
    };
    const path = join(dir, 'nested', 'report.json');

    await writeReport(path, report);

    const parsed = JSON.parse(await readFile(path, 'utf8')) as SuiteReport;
    expect(parsed).toEqual(report);
  });
});

describe('MIN_CASE_RESERVE_USD', () => {
  it('is a small, strictly positive reserve', () => {
    expect(MIN_CASE_RESERVE_USD).toBeGreaterThan(0);
    expect(MIN_CASE_RESERVE_USD).toBeLessThan(0.1);
  });
});
