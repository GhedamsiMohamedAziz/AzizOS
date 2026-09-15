/**
 * Incident 2026-09-07, #4 — Slack replies started with the agent's own name
 * ("Abedaziz : ...", "leo -- ...", "Abedaziz ici, ..."), which is redundant:
 * the message already posts under the bot's own Slack identity.
 *
 * `stripSelfNamePrefix` is proven as a pure function first, then end-to-end
 * against a REAL {@link AgentRuntime} whose fake `claude` backend (a real,
 * executable shell script, same technique as `runtime-suspension.test.ts`)
 * answers with a real self-prefixed line, in chat mode (`channel: null`, so
 * the posted text is observable through `print`).
 */

import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { inboundDm, makeAgent, testAgentYaml } from '../test/fixtures.js';
import { AgentRuntime, stripSelfNamePrefix } from './runtime.js';

describe('stripSelfNamePrefix', () => {
  const names = ['leo', 'Abedaziz', 'Abed'];

  it('strips "Name : " at the start', () => {
    expect(stripSelfNamePrefix('Leo : bonjour', names)).toEqual({
      text: 'bonjour',
      stripped: true,
    });
  });

  it('strips an em dash separator, case-insensitively', () => {
    expect(stripSelfNamePrefix('abedaziz — salut la compagnie', names)).toEqual({
      text: 'salut la compagnie',
      stripped: true,
    });
  });

  it('strips "Name ici, " and "Name ici:"', () => {
    expect(stripSelfNamePrefix('Abedaziz ici, comment ca va ?', names)).toEqual({
      text: 'comment ca va ?',
      stripped: true,
    });
    expect(stripSelfNamePrefix('Abedaziz ici: comment ca va ?', names)).toEqual({
      text: 'comment ca va ?',
      stripped: true,
    });
  });

  it('leaves text with no self-name prefix unchanged', () => {
    expect(stripSelfNamePrefix('bonjour tout le monde', names)).toEqual({
      text: 'bonjour tout le monde',
      stripped: false,
    });
  });

  it('leaves a name appearing mid-message untouched', () => {
    const text = "salut, c'est Abedaziz qui te repond ici pour la demo";
    expect(stripSelfNamePrefix(text, names)).toEqual({ text, stripped: false });
  });

  it('strips only ONCE even if the remaining text also starts with a colon-ish shape', () => {
    // A pathological double-prefix must not be fully unwrapped -- only the
    // regex's single match at the true start is ever removed.
    expect(stripSelfNamePrefix('Leo : Abed : bonjour', names)).toEqual({
      text: 'Abed : bonjour',
      stripped: true,
    });
  });

  it('is a no-op when no names are given', () => {
    expect(stripSelfNamePrefix('Leo : bonjour', [])).toEqual({
      text: 'Leo : bonjour',
      stripped: false,
    });
  });
});

// ---------------------------------------------------------------------------
// End-to-end against a real AgentRuntime, a real fake-claude subprocess.
// ---------------------------------------------------------------------------

/**
 * Real CLI 2.1.261 line shapes (`claude-cli-backend.ts`'s own TSDoc): the
 * `assistant` line is what actually carries the model's TEXT (the `result`
 * line alone produces no `text` execution event -- `runTurn`'s chat-mode
 * fallback only fires off accumulated `text` events), so the fake backend
 * must emit both, in order, exactly like the real CLI does.
 */
function assistantTextLine(text: string): string {
  return `${JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
  })}\n`;
}

function resultLine(resultText: string): string {
  return `${JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: resultText,
    session_id: 's-1',
    total_cost_usd: 0.001,
    num_turns: 1,
  })}\n`;
}

/** A real, executable fake `claude` that always answers with ONE scripted text. */
async function writeFakeClaude(dir: string, resultText: string): Promise<string> {
  const outPath = join(dir, 'fake-claude.out');
  await writeFile(outPath, assistantTextLine(resultText) + resultLine(resultText), 'utf8');
  const scriptPath = join(dir, 'fake-claude.sh');
  await writeFile(scriptPath, `#!/bin/sh\ncat >/dev/null\ncat "${outPath}"\nexit 0\n`, {
    mode: 0o755,
  });
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

let tmpDirs: string[] = [];

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-prefix-fixture-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tmpDirs = [];
});

describe('AgentRuntime: self-name prefix stripped from real outbound replies', () => {
  it('a prefix naming someone OTHER than this agent is left untouched', async () => {
    // `testAgentYaml`'s identity block: display_name "Test Bot", first_name
    // "Test", name "testbot" -- none of which is "Leo". Only THIS agent's own
    // configured names are ever matched: a colleague's name (or, here, an
    // unrelated one) at the start of a message is ordinary content, never
    // stripped.
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, 'Leo : bonjour');
    const printed: string[] = [];
    const yaml = testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' });
    const agent = await makeAgent(yaml, {
      claudeBinary,
      claudeHudCacheDir: join(scripts, 'no-such-cache'),
      print: (text) => {
        printed.push(text);
      },
    });
    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    await runtime.handleInbound(inboundDm('salut'));

    expect(printed.some((text) => text.startsWith('Leo'))).toBe(true);

    const events = await agent.journal.read();
    expect(events.some((event) => event.type === 'slack.prefix_stripped')).toBe(false);

    await runtime.shutdown();
  });

  it("the agent's own configured name IS stripped when the backend echoes it", async () => {
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, 'testbot : bonjour');
    const printed: string[] = [];
    const yaml = testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' });
    const agent = await makeAgent(yaml, {
      claudeBinary,
      claudeHudCacheDir: join(scripts, 'no-such-cache'),
      print: (text) => {
        printed.push(text);
      },
    });
    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    await runtime.handleInbound(inboundDm('salut'));

    expect(printed.some((text) => text.startsWith('bonjour'))).toBe(true);
    expect(printed.some((text) => text.startsWith('testbot'))).toBe(false);
    const events = await agent.journal.read();
    expect(events.some((event) => event.type === 'slack.prefix_stripped')).toBe(true);
    const out = events.find((event) => event.type === 'slack.message.out');
    const outText = out?.data['text'];
    expect(typeof outText === 'string' ? outText : '').toMatch(/^bonjour/);

    await runtime.shutdown();
  });

  it('a reply with no self-name prefix is posted/journaled unchanged', async () => {
    const scripts = await tmp();
    const claudeBinary = await writeFakeClaude(scripts, 'bonjour, comment puis-je aider ?');
    const printed: string[] = [];
    const yaml = testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' });
    const agent = await makeAgent(yaml, {
      claudeBinary,
      claudeHudCacheDir: join(scripts, 'no-such-cache'),
      print: (text) => {
        printed.push(text);
      },
    });
    const runtime = new AgentRuntime(agent.options);
    await runtime.start();

    await runtime.handleInbound(inboundDm('salut'));

    expect(printed.some((text) => text.startsWith('bonjour, comment puis-je aider ?'))).toBe(true);
    const events = await agent.journal.read();
    expect(events.some((event) => event.type === 'slack.prefix_stripped')).toBe(false);

    await runtime.shutdown();
  });
});
