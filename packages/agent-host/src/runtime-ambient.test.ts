/**
 * `AgentRuntime`'s `'ambient'` path (phase 5, ADR-0005): spontaneous
 * interjection on an unaddressed channel message, gated by a shared
 * `max_proactive_per_hour` throttle and a bounded, tool-less relevance judge.
 *
 * The parsing/prompt-shape pieces are pure unit tests (free, run everywhere).
 * The three-way decision — throttled / PASS / INTERJECT — is proven
 * end-to-end against a REAL `claude` session, gated exactly like
 * `runtime.test.ts`: no mock, loud skip when `claude` is absent. Kept to two
 * real sessions total (`fast` tier, `max_turns: 1`, no MCP config, no plugin
 * dirs) to stay well under the ~$0.10 budget this suite must respect.
 */

import { rm } from 'node:fs/promises';

import { parseAgentConfig, type FileEventJournal } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  claudeVersion,
  ensureBuilt,
  inboundAmbient,
  makeAgent,
  testAgentYaml,
} from '../test/fixtures.js';
import { AgentRuntime, buildAmbientJudgePrompt, parseAmbientVerdict } from './runtime.js';

// ---------------------------------------------------------------------------
// Unit: verdict parsing (free)
// ---------------------------------------------------------------------------

describe('parseAmbientVerdict', () => {
  it('accepts a clean PASS, case- and whitespace-insensitive', () => {
    expect(parseAmbientVerdict('PASS')).toEqual({ kind: 'pass' });
    expect(parseAmbientVerdict('  pass  ')).toEqual({ kind: 'pass' });
    expect(parseAmbientVerdict('Pass')).toEqual({ kind: 'pass' });
  });

  it('accepts a clean INTERJECT and extracts its phrase', () => {
    expect(parseAmbientVerdict('INTERJECT: essaie Vantage pour le cloud cost tracking')).toEqual({
      kind: 'interject',
      text: 'essaie Vantage pour le cloud cost tracking',
    });
  });

  it('treats anything else as malformed (null) -- never licence to post', () => {
    expect(parseAmbientVerdict('')).toBeNull();
    expect(parseAmbientVerdict('maybe?')).toBeNull();
    expect(parseAmbientVerdict('INTERJECT:')).toBeNull();
    expect(parseAmbientVerdict('INTERJECT:   ')).toBeNull();
    expect(parseAmbientVerdict('je pense que oui')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Unit: judge prompt shape (free)
// ---------------------------------------------------------------------------

describe('buildAmbientJudgePrompt', () => {
  it('fences the untrusted message and names the two allowed answer shapes', () => {
    const config = parseAgentConfig(
      testAgentYaml({
        auto: [],
        ask: [],
        deny: [],
        ask_timeout: '30m',
        persona: 'Ingenieure finance, experte cout cloud.',
      }),
    );
    const prompt = buildAmbientJudgePrompt(config, 'un outil pour tracer les couts cloud ?');
    expect(prompt).toContain('Ingenieure finance, experte cout cloud.');
    expect(prompt).toContain('<slack_message>');
    expect(prompt).toContain('un outil pour tracer les couts cloud ?');
    expect(prompt).toContain('</slack_message>');
    expect(prompt).toContain('PASS');
    expect(prompt).toContain('INTERJECT:');
  });
});

// ---------------------------------------------------------------------------
// Real end-to-end (gated exactly like runtime.test.ts)
// ---------------------------------------------------------------------------

const CLI_VERSION = claudeVersion();

if (CLI_VERSION === null) {
  console.warn(
    '[runtime-ambient.test] SKIPPING real claude e2e: `claude` binary not found on PATH. ' +
      'Ambient end-to-end tests cannot run. No mock is substituted.',
  );
} else {
  ensureBuilt();
}

describe.skipIf(CLI_VERSION === null)('AgentRuntime ambient path, throttle at zero (free)', () => {
  let dir = '';
  let runtime: AgentRuntime;
  let journal: FileEventJournal;

  beforeAll(async () => {
    const yaml = testAgentYaml({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      listen: ['mention', 'ambient'],
      persona: 'Ingenieure finance, experte cout cloud.',
    }).replace('max_proactive_per_hour: 3', 'max_proactive_per_hour: 0');
    const agent = await makeAgent(yaml);
    dir = agent.dir;
    journal = agent.journal;
    runtime = new AgentRuntime(agent.options);
    await runtime.start();
  }, 60_000);

  afterAll(async () => {
    await runtime.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  it('skips the judge entirely -- no session, no cost -- when the proactive budget is exhausted', async () => {
    await runtime.handleInbound(
      inboundAmbient("quelqu'un connait un outil pour tracer les depenses cloud ?"),
    );

    const events = await journal.read();
    const types = events.map((event) => event.type);
    expect(types).toContain('ambient.skipped_throttle');
    // The whole point: no session was ever started for this row.
    expect(types).not.toContain('session.start');
    expect(types).not.toContain('slack.message.out');
  }, 30_000);
});

// Sequential by construction (no `.concurrent`): one subscription, one
// socket -- the two cases below build on the same started runtime.
describe.skipIf(CLI_VERSION === null)('AgentRuntime ambient path, real relevance judge', () => {
  let dir = '';
  let runtime: AgentRuntime;
  let journal: FileEventJournal;

  beforeAll(async () => {
    const yaml = testAgentYaml({
      auto: [],
      ask: [],
      deny: [],
      ask_timeout: '30m',
      listen: ['mention', 'ambient'],
      persona:
        'Ingenieure finance, experte en suivi et optimisation des couts cloud (FinOps). ' +
        "Tu n'interviens JAMAIS sur des sujets hors de ton domaine (cafe, meteo, blagues, etc).",
    });
    const agent = await makeAgent(yaml);
    dir = agent.dir;
    journal = agent.journal;
    runtime = new AgentRuntime(agent.options);
    await runtime.start();
  }, 60_000);

  afterAll(async () => {
    await runtime.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  it("interjects in the triggering message's own thread on an on-topic ambient message", async () => {
    const message = inboundAmbient(
      "quelqu'un connait un outil pour tracer les depenses cloud de l'equipe ?",
    );
    await runtime.handleInbound(message);

    const events = await journal.read();
    const types = events.map((event) => event.type);
    expect(types).toContain('ambient.interjected');
    expect(types).toContain('slack.message.out');

    const out = events.find((event) => event.type === 'slack.message.out');
    expect(out?.data['ambient']).toBe(true);
    // Posted as a reply to the ambient message ITSELF, never a foreign thread.
    expect(out?.data['threadId']).toBe(message.messageId);
    expect(out?.data['channelId']).toBe(message.channelId);
    expect(String(out?.data['text']).length).toBeGreaterThan(0);

    const judged = events.find((event) => event.type === 'ambient.interjected');
    expect(Number(judged?.data['costUsd'])).toBeGreaterThanOrEqual(0);
  }, 90_000);

  it('passes silently -- nothing posted -- on a message clearly outside its domain', async () => {
    const before = (await journal.read()).length;
    const message = inboundAmbient("je vais chercher un cafe, quelqu'un veut quelque chose ?");
    await runtime.handleInbound(message);

    const events = (await journal.read()).slice(before);
    const types = events.map((event) => event.type);
    expect(types).toContain('ambient.pass');
    expect(types).not.toContain('ambient.interjected');
    expect(types).not.toContain('slack.message.out');
  }, 90_000);
});
