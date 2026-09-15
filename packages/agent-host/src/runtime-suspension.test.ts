/**
 * Subscription-limit resilience, end-to-end against a REAL {@link AgentRuntime}
 * (phase 8): detection -> suspension, holding new work without loss, and
 * automatic reprise — no `claude` session anywhere, no mock.
 *
 * `claudeBinary` here is never the real `claude`: it is a tiny, real shell
 * script (chmod +x, actually spawned) that prints a scripted
 * `--output-format stream-json` line, exactly the technique
 * `claude-cli-backend.test.ts` already uses for its own watchdog tests ("a
 * tiny shell script, not the `claude` binary"). `AgentRuntime.start()`'s
 * hidden-flag smoke test spawns the SAME script, so this suite needs no real
 * `claude` on PATH at all — which is also what lets it exercise the ACTUAL
 * `session.rate_limited` verdict `runTurn` already detects
 * ({@link "./autonomy.js".isRateLimitError}) rather than re-implementing it.
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FileEventJournal } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { inboundDm, makeAgent, testAgentYaml } from '../test/fixtures.js';
import { Inbox } from './inbox.js';
import { AgentRuntime, type AgentRuntimeOptions } from './runtime.js';
import { readSuspension, writeSuspension } from './suspension.js';

/** One JSONL `result` line, terminated, matching CLI 2.1.261's real shape. */
function resultLine(fields: Record<string, unknown>): string {
  return `${JSON.stringify({ type: 'result', session_id: 's-1', total_cost_usd: 0.001, num_turns: 1, ...fields })}\n`;
}

/**
 * A real, executable fake `claude`: reads (and discards) stdin, prints ONE
 * scripted `result` line, exits 0. Used both for the hidden-flag smoke test
 * (`--version`, which only checks the exit code) and for the real run.
 *
 * The JSONL payload is written to its OWN file and `cat`, rather than
 * embedded in the script's source through shell quoting: a JSON payload
 * carries its own `"` and `\` characters, and getting those to survive a
 * shell single/double-quoting pass intact is exactly the kind of fragility
 * this sidesteps entirely.
 */
async function writeFakeClaude(dir: string, line: string): Promise<string> {
  const outPath = join(dir, 'fake-claude.out');
  await writeFile(outPath, line, 'utf8');
  const scriptPath = join(dir, 'fake-claude.sh');
  await writeFile(scriptPath, `#!/bin/sh\ncat >/dev/null\ncat "${outPath}"\nexit 0\n`, {
    mode: 0o755,
  });
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

const RATE_LIMITED_LINE = resultLine({
  subtype: 'error_during_execution',
  is_error: true,
  result: 'Claude AI usage limit reached. Try again after your limit resets.',
});

const SUCCESS_LINE = resultLine({ subtype: 'success', is_error: false, result: 'ok' });

let tmpDirs: string[] = [];

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-suspension-fixture-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tmpDirs = [];
});

/** A real agent, chat mode, with `claudeHudCacheDir` pointed at nothing (deterministic: `available: false`). */
async function agentWithFakeClaude(
  claudeBinary: string,
  extra: Partial<AgentRuntimeOptions> = {},
): Promise<{ dir: string; journal: FileEventJournal; options: AgentRuntimeOptions }> {
  const scriptsDir = await tmp();
  const yaml = testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' });
  return makeAgent(yaml, {
    claudeBinary,
    claudeHudCacheDir: join(scriptsDir, 'no-such-cache'),
    ...extra,
  });
}

async function journalTypes(journal: FileEventJournal): Promise<string[]> {
  return (await journal.read()).map((event) => event.type);
}

describe('AgentRuntime: rate_limited detection -> suspension (phase 8, task point 1)', () => {
  it(
    'defers the message (never fails it), writes suspended.json, journals ' +
      'agent.suspended, and posts the notice once',
    async () => {
      const scripts = await tmp();
      const claudeBinary = await writeFakeClaude(scripts, RATE_LIMITED_LINE);
      const printed: string[] = [];
      const agent = await agentWithFakeClaude(claudeBinary, {
        print: (text) => {
          printed.push(text);
        },
      });
      const runtime = new AgentRuntime(agent.options);
      await runtime.start();

      const msg = inboundDm('salut');
      await runtime.handleInbound(msg);

      const types = await journalTypes(agent.journal);
      expect(types).toContain('session.rate_limited');
      expect(types).not.toContain('session.failed');
      expect(types).toContain('agent.suspended');

      const inbox = new Inbox(join(agent.options.stateDir, 'aziz.sqlite'));
      expect(inbox.getState(msg.messageId)).toBe('deferred');

      const suspension = await readSuspension(agent.options.stateDir);
      expect(suspension).not.toBeNull();
      expect(suspension?.reason).toBe('subscription_limit');
      expect(suspension?.window).toBe('unknown'); // no statusline cache in this test
      expect(new Date(suspension?.resumeAt ?? 0).getTime()).toBeGreaterThan(Date.now());
      expect(runtime.suspendedInfo()).toEqual(suspension);

      // The notice, posted exactly once (chat mode -> `print`).
      const notices = printed.filter((text) => text.includes("Limite d'abonnement atteinte"));
      expect(notices).toHaveLength(1);

      inbox.close();
      await runtime.shutdown();
    },
  );

  it('holds a NEW message during the suspension too: deferred, not lost, no new session', async () => {
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, RATE_LIMITED_LINE);
    const agent = await agentWithFakeClaude(claudeBinary);
    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    const first = inboundDm('salut');
    await runtime.handleInbound(first);
    expect(runtime.suspendedInfo()).not.toBeNull();

    const startsBeforeSecond = (await journalTypes(agent.journal)).filter(
      (t) => t === 'session.start',
    ).length;
    expect(startsBeforeSecond).toBe(1);

    const second = inboundDm('encore un message');
    await runtime.handleInbound(second);

    const inbox = new Inbox(join(agent.options.stateDir, 'aziz.sqlite'));
    expect(inbox.getState(second.messageId)).toBe('deferred');

    // No second session was ever opened for it.
    const startsAfterSecond = (await journalTypes(agent.journal)).filter(
      (t) => t === 'session.start',
    ).length;
    expect(startsAfterSecond).toBe(1);

    inbox.close();
    await runtime.shutdown();
  });
});

describe('AgentRuntime.resumeFromSuspension (phase 8, task point 2)', () => {
  it(
    'with no statusline cache, lifts the suspension once resumeAt is more than ' +
      '5 minutes in the past, and the requeued messages run in order',
    async () => {
      const scripts = await tmp();
      const claudeBinary = await writeFakeClaude(scripts, SUCCESS_LINE);
      const agent = await agentWithFakeClaude(claudeBinary);

      // Suspended BEFORE start(): AgentRuntime.start() recovers it from disk,
      // exactly like a restart mid-suspension would.
      const since = new Date(Date.now() - 20 * 60_000).toISOString();
      const resumeAt = new Date(Date.now() - 6 * 60_000).toISOString(); // > 5min stale grace
      await writeSuspension(agent.options.stateDir, {
        reason: 'subscription_limit',
        window: 'unknown',
        since,
        resumeAt,
      });

      const runtime = new AgentRuntime(agent.options);
      await runtime.start();
      expect(runtime.suspendedInfo()).not.toBeNull();

      // Two messages arrive while still suspended: both held, in order.
      const first = inboundDm('un');
      const second = inboundDm('deux');
      await runtime.handleInbound(first);
      await runtime.handleInbound(second);

      const inbox = new Inbox(join(agent.options.stateDir, 'aziz.sqlite'));
      expect(inbox.getState(first.messageId)).toBe('deferred');
      expect(inbox.getState(second.messageId)).toBe('deferred');
      expect((await journalTypes(agent.journal)).filter((t) => t === 'session.start')).toHaveLength(
        0,
      );

      // The heartbeat's own first stage: lift the suspension.
      await runtime.resumeFromSuspension(new Date());
      expect(runtime.suspendedInfo()).toBeNull();
      expect(await readSuspension(agent.options.stateDir)).toBeNull();

      const typesAfterResume = await journalTypes(agent.journal);
      expect(typesAfterResume).toContain('agent.resumed');
      const resumedEvent = (await agent.journal.read()).find((e) => e.type === 'agent.resumed');
      expect((resumedEvent?.data as { suspendedForMs: number }).suspendedForMs).toBeGreaterThan(0);

      // Lifting the suspension does not itself drain — that is the
      // heartbeat's `release` + `drain` stages, run here exactly as
      // `HostRhythm.beat()` would.
      expect(inbox.getState(first.messageId)).toBe('deferred');
      runtime.releaseDeferred(new Date());
      await runtime.drainInbox();

      expect(inbox.getState(first.messageId)).toBe('done');
      expect(inbox.getState(second.messageId)).toBe('done');

      const startEvents = (await agent.journal.read()).filter((e) => e.type === 'session.start');
      expect(startEvents).toHaveLength(2);
      // Original enqueue order preserved.
      expect(startEvents[0]?.data['messageId']).toBe(first.messageId);
      expect(startEvents[1]?.data['messageId']).toBe(second.messageId);

      inbox.close();
      await runtime.shutdown();
    },
  );

  it('is a no-op when the agent is not suspended', async () => {
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, SUCCESS_LINE);
    const agent = await agentWithFakeClaude(claudeBinary);
    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    await expect(runtime.resumeFromSuspension(new Date())).resolves.toBeUndefined();
    expect(await journalTypes(agent.journal)).not.toContain('agent.resumed');

    await runtime.shutdown();
  });

  it('does not lift the suspension before resumeAt', async () => {
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, SUCCESS_LINE);
    const agent = await agentWithFakeClaude(claudeBinary);

    await writeSuspension(agent.options.stateDir, {
      reason: 'subscription_limit',
      window: 'unknown',
      since: new Date().toISOString(),
      resumeAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    await runtime.resumeFromSuspension(new Date());
    expect(runtime.suspendedInfo()).not.toBeNull();

    await runtime.shutdown();
  });
});
