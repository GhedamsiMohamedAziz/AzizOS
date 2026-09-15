/**
 * Incident 2026-09-07, #2 — end-to-end against a REAL {@link AgentRuntime},
 * a real {@link Company}, a real {@link Inbox}: two human mentions arrived
 * while a task/thread session had been running for a while, and with
 * `max_concurrent_sessions: 1` (the historical default) they got no
 * response and no acknowledgment at all.
 *
 * `claudeBinary` is never the real `claude`: it is a tiny, real shell script
 * (chmod +x, actually spawned), same technique `runtime-suspension.test.ts`
 * already uses. The "task" turn's script actually sleeps for real (reading
 * its own prompt off stdin to decide whether to), so this suite proves REAL
 * overlapping wall-clock execution, not simulated timestamps.
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company } from '@aziz/company';
import type { FileEventJournal } from '@aziz/core';
import { afterEach, describe, expect, it } from 'vitest';

import { makeAgent, testAgentYaml } from '../test/fixtures.js';
import type { InboundMessage } from '@aziz/core';
import { AgentRuntime, type AgentRuntimeOptions } from './runtime.js';

/** One JSONL `result` line, matching the real CLI's `stream-json` shape. */
function resultLine(fields: Record<string, unknown>): string {
  return `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'ok',
    session_id: `s-${String(Math.random()).slice(2, 10)}`,
    total_cost_usd: 0.001,
    num_turns: 1,
    ...fields,
  })}\n`;
}

/**
 * A real, executable fake `claude`: reads its own prompt off stdin (real
 * subprocess, real pipe — same as the sleeper scripts `claude-cli-backend
 * .test.ts` already uses); if the prompt contains `sleepMarker`, it REALLY
 * sleeps `sleepSeconds` before answering. Used both for the hidden-flag smoke
 * test (`--version`, which only checks the exit code, so the sleep is never
 * hit there) and for the real runs.
 */
async function writeFakeClaude(
  dir: string,
  sleepMarker: string,
  sleepSeconds: number,
): Promise<string> {
  const scriptPath = join(dir, 'fake-claude.sh');
  await writeFile(
    scriptPath,
    [
      '#!/bin/sh',
      'input=$(cat)',
      `case "$input" in`,
      `  *"${sleepMarker}"*) sleep ${String(sleepSeconds)} ;;`,
      `esac`,
      `echo '${resultLine({}).trim()}'`,
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

let tmpDirs: string[] = [];

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-concurrency-fixture-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tmpDirs = [];
});

const SLEEP_MARKER = 'AZIZ_TEST_SLEEP_MARKER';

async function agentWithCompany(
  claudeBinary: string,
  maxConcurrentSessions: number,
): Promise<{ dir: string; journal: FileEventJournal; options: AgentRuntimeOptions }> {
  const scriptsDir = await tmp();
  const yaml = testAgentYaml({
    auto: [],
    ask: [],
    deny: [],
    ask_timeout: '30m',
    listen: ['mention', 'dm', 'thread_reply'],
    peerAgents: [PEER],
    maxConcurrentSessions,
  });
  const agent = await makeAgent(yaml, {
    claudeBinary,
    claudeHudCacheDir: join(scriptsDir, 'no-such-cache'),
  });
  const company = new Company({
    dbPath: join(agent.dir, 'company.sqlite'),
    journal: agent.journal,
  });
  return { dir: agent.dir, journal: agent.journal, options: { ...agent.options, company } };
}

const PEER = { name: 'mia', user_id: 'U0PEERMIA1' };

/** A thread reply written by the declared peer agent, in a thread this agent was addressed in. */
function peerThreadReply(text: string, threadId: string): InboundMessage {
  return {
    channelId: 'local',
    threadId,
    messageId: `peer-${threadId}-${String(Math.random()).slice(2, 8)}`,
    userId: PEER.user_id,
    text,
    kind: 'thread_reply',
    mentions: [],
  };
}

function mention(text: string, threadId: string): InboundMessage {
  return {
    channelId: 'local',
    threadId,
    messageId: `mention-${threadId}-${String(Math.random()).slice(2, 8)}`,
    userId: 'human',
    text,
    kind: 'mention',
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `journal.read()` until `predicate` matches, or fail after `timeoutMs`. */
async function waitForJournal(
  journal: FileEventJournal,
  predicate: (types: string[]) => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const types = (await journal.read()).map((event) => event.type);
    if (predicate(types)) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting on journal; last types: ${types.join(',')}`);
    }
    await sleep(50);
  }
}

/**
 * Wait for one specific journal entry -- an event TYPE on a given thread --
 * and return it.
 *
 * `await drainInbox()` resolving is NOT proof that a given turn's lines are on
 * disk: the drain walks the queue, and the entry a test asserts on is written
 * by the turn itself. Every assertion below therefore waits for the exact line
 * it is about to read, and fails with what the journal DOES hold when it never
 * arrives -- never on a fixed delay, and never on a retry of the whole test.
 */
async function waitForThreadEvent(
  journal: FileEventJournal,
  type: string,
  threadId: string,
  timeoutMs = 15_000,
): Promise<{ ts: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const events = await journal.read();
    const found = events.find(
      (event) => event.type === type && event.data['threadId'] === threadId,
    );
    if (found !== undefined) return found;
    if (Date.now() > deadline) {
      throw new Error(
        `no ${type} for thread ${threadId} after ${String(timeoutMs)} ms; journal holds: ` +
          events.map((event) => `${event.type}@${String(event.data['threadId'])}`).join(', '),
      );
    }
    await sleep(50);
  }
}

describe('AgentRuntime concurrency (incident 2026-09-07, #2)', () => {
  it(
    'max_concurrent_sessions: 1 -- a mention arriving mid-task gets acknowledged, ' +
      'not silently queued, and runs only after the task turn ends',
    async () => {
      const scripts = await tmp();
      const claudeBinary = await writeFakeClaude(scripts, SLEEP_MARKER, 5);
      const agent = await agentWithCompany(claudeBinary, 1);
      const runtime = new AgentRuntime(agent.options);
      await runtime.start();

      // Seed one "task"-lane row directly (bypasses the whole autonomy
      // self-assign machinery, which is not what this incident is about) and
      // start draining it WITHOUT awaiting -- it sleeps for 2 real seconds.
      await runtime.enqueueSystem('task-1', `travaille sur X ${SLEEP_MARKER}`);
      const taskDrain = runtime.drainInbox();

      await waitForJournal(agent.journal, (types) => types.includes('session.start'));

      // A human mention arrives WHILE the task turn is still sleeping.
      const msg = mention('salut, tu es la ?', 'thread-human-1');
      await runtime.handleInbound(msg);

      await taskDrain;

      // Wait for the two lines the ordering assertion is about, rather than
      // assuming the drain resolving put them on disk.
      const taskDone = await waitForThreadEvent(agent.journal, 'session.done', 'task-1');
      const mentionStart = await waitForThreadEvent(
        agent.journal,
        'session.start',
        'thread-human-1',
      );

      const events = await agent.journal.read();
      const types = events.map((event) => event.type);

      // Acknowledged exactly once, no session spent on it.
      expect(types.filter((type) => type === 'message.acknowledged')).toHaveLength(1);
      const ack = events.find((event) => event.type === 'message.acknowledged');
      expect(ack?.data['messageId']).toBe(msg.messageId);

      // Sequential (concurrency 1): the mention's OWN turn only starts once
      // the task turn's session.done is already journaled.
      expect(new Date(mentionStart.ts).getTime()).toBeGreaterThanOrEqual(
        new Date(taskDone.ts).getTime(),
      );

      await runtime.shutdown();
    },
    20_000,
  );

  it(
    'max_concurrent_sessions: 2 -- a mention starts its OWN session immediately, ' +
      'genuinely overlapping the still-running task turn (two session.start entries ' +
      'observed before either session.done)',
    async () => {
      const scripts = await tmp();
      const claudeBinary = await writeFakeClaude(scripts, SLEEP_MARKER, 5);
      const agent = await agentWithCompany(claudeBinary, 2);
      const runtime = new AgentRuntime(agent.options);
      await runtime.start();

      await runtime.enqueueSystem('task-2', `travaille sur Y ${SLEEP_MARKER}`);
      const taskDrain = runtime.drainInbox();

      await waitForJournal(agent.journal, (types) => types.includes('session.start'));

      const msg = mention('salut, tu es la ?', 'thread-human-2');
      await runtime.handleInbound(msg);

      // The overlap this test is named for, observed as it happens: the
      // mention's OWN session.start must land while the task turn is still
      // running. Waiting for it here (rather than reading the journal once the
      // drain has resolved) is what makes the assertion a statement about
      // real overlap instead of about what happened to be flushed.
      const mentionStart = await waitForThreadEvent(
        agent.journal,
        'session.start',
        'thread-human-2',
      );

      await taskDrain;
      const taskDone = await waitForThreadEvent(agent.journal, 'session.done', 'task-2');

      const events = await agent.journal.read();
      const taskStart = events.find(
        (event) => event.type === 'session.start' && event.data['threadId'] === 'task-2',
      );
      expect(taskStart).toBeDefined();

      // Real overlap: the mention's session.start happened BEFORE the task's
      // session.done -- it was not queued behind it.
      expect(new Date(mentionStart.ts).getTime()).toBeLessThan(new Date(taskDone.ts).getTime());

      // Concurrency 2 with capacity to spare: no acknowledgment was needed.
      // This used to fail ~40% of the time under load, and the race was in the
      // HOST, not here: `handleInbound` sampled `activeLaneCounts` only after
      // awaiting the `message.in` append, by which point the drain's 100 ms
      // poll could already have started this very message's own turn -- so the
      // agent announced "je suis en plein travail, je te reponds des que ce
      // tour se termine" about the turn that was answering them. The verdict
      // is now sampled synchronously on arrival (`sampleSaturation`).
      expect(events.some((event) => event.type === 'message.acknowledged')).toBe(false);

      await runtime.shutdown();
    },
    20_000,
  );

  it(
    'incident 2026-09-14 -- a PEER thread reply arriving mid-turn is never answered with ' +
      'the "je suis en plein travail" notice (two busy hosts would bounce it back and forth)',
    async () => {
      const scripts = await tmp();
      const claudeBinary = await writeFakeClaude(scripts, SLEEP_MARKER, 5);
      const agent = await agentWithCompany(claudeBinary, 1);
      const runtime = new AgentRuntime(agent.options);
      await runtime.start();

      // The human opens the thread and the agent starts working on it (the
      // turn sleeps for real, so the lane is saturated for the next arrivals).
      const root = mention(`salut, tu es la ? ${SLEEP_MARKER}`, 'thread-peer-1');
      const rootRun = runtime.handleInbound(root);
      await waitForJournal(agent.journal, (types) => types.includes('session.start'));

      // The colleague agent answers the same human in the same thread while
      // this agent is still busy: no session is free for it either.
      await runtime.handleInbound(peerThreadReply('Salut Aziz ! Quoi de neuf ?', 'thread-peer-1'));
      await rootRun;
      await runtime.drainInbox();

      const events = await agent.journal.read();
      const acks = events.filter((event) => event.type === 'message.acknowledged');
      expect(acks).toHaveLength(0);
      expect(
        events.filter((event) => event.type === 'slack.message.out' && event.data['host'] === true),
      ).toHaveLength(0);
      // The peer's reply itself was still accepted into the inbox, not dropped.
      expect(
        events.some(
          (event) => event.type === 'message.in' && event.data['userId'] === PEER.user_id,
        ),
      ).toBe(true);

      await runtime.shutdown();
    },
    20_000,
  );
});
