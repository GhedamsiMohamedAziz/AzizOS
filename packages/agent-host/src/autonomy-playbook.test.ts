/**
 * Playbook injection into the autonomy loop (phase 4, plan decision 1).
 *
 * Reuses the same real-company/real-inbox harness pattern as
 * `autonomy.test.ts`, but focused on: extraction of `playbook:<name>` from a
 * task's description, resolution against a real {@link PlaybookRegistry},
 * `playbook.unknown` journaling for anything that does not resolve, and the
 * injected method actually reaching `buildTaskPrompt`'s output.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Company, type Task } from '@aziz/company';
import { FileEventJournal, parseAgentConfig, type AgentConfig } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { testAgentYaml } from '../test/fixtures.js';
import { AutonomyLoop, buildTaskPrompt, extractPlaybookRef } from './autonomy.js';
import { Inbox } from './inbox.js';
import { PlaybookRegistry, type Playbook } from './playbooks.js';

const AGENT = 'testbot';

const SHIP_FEATURE: Playbook = {
  name: 'ship-feature',
  description: 'Livrer une fonctionnalite de bout en bout.',
  steps: [
    { title: 'Plan', exit_criteria: 'un plan court existe' },
    { title: 'Tests', exit_criteria: 'les tests passent' },
  ],
  body: 'Corps de la methode ship-feature.',
};

const REGISTRY = PlaybookRegistry.from([SHIP_FEATURE]);

interface Harness {
  dir: string;
  company: Company;
  inbox: Inbox;
  journal: FileEventJournal;
  config: AgentConfig;
}

let harness: Harness;

async function makeHarness(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'aziz-autonomy-playbook-'));
  const journal = FileEventJournal.create({
    filePath: join(dir, 'audit.ndjson'),
    hmacKey: randomBytes(32),
  });
  const company = new Company({ dbPath: join(dir, 'company.sqlite'), journal });
  const inbox = new Inbox(join(dir, 'aziz.sqlite'));
  const config = parseAgentConfig(
    testAgentYaml({ auto: [], ask: [], deny: [], ask_timeout: '30m' }),
  );
  return { dir, company, inbox, journal, config };
}

async function seedTask(h: Harness, description: string): Promise<Task> {
  const human = { name: 'boss', kind: 'human' as const };
  const goal = await h.company.createGoal(human, {
    title: 'Livrer la v2',
    why: 'Les clients attendent',
  });
  const project = await h.company.createProject(human, { goalId: goal.id, title: 'Facturation' });
  const task = await h.company.createTask(human, {
    projectId: project.id,
    title: 'Ajouter la conversion EUR/USD',
    description,
    assignee: AGENT,
  });
  return h.company.updateTaskStatus(human, task.id, 'ready');
}

function makeLoop(h: Harness, playbookRegistry?: PlaybookRegistry): AutonomyLoop {
  return new AutonomyLoop({
    company: h.company,
    inbox: h.inbox,
    agentName: AGENT,
    config: h.config,
    journal: h.journal,
    stateDir: h.dir,
    ...(playbookRegistry === undefined ? {} : { playbookRegistry }),
  });
}

async function types(h: Harness): Promise<string[]> {
  return (await h.journal.read()).map((event) => event.type);
}

beforeEach(async () => {
  harness = await makeHarness();
});

afterEach(async () => {
  harness.inbox.close();
  harness.company.close();
  await rm(harness.dir, { recursive: true, force: true });
});

describe('extractPlaybookRef', () => {
  it('extracts a well-formed reference on its own line', () => {
    expect(extractPlaybookRef('Voir la spec.\nplaybook: ship-feature\n')).toBe('ship-feature');
    expect(extractPlaybookRef('playbook: fix-ci')).toBe('fix-ci');
  });

  it('ignores a hostile or malformed value entirely', () => {
    expect(extractPlaybookRef('playbook: ../../etc/passwd')).toBeNull();
    expect(extractPlaybookRef('playbook: $(rm -rf /)')).toBeNull();
    expect(extractPlaybookRef('playbook: Ship-Feature')).toBeNull();
    expect(extractPlaybookRef('no reference here')).toBeNull();
  });
});

describe('AutonomyLoop playbook injection', () => {
  it('injects the resolved method into the enqueued prompt', async () => {
    await seedTask(harness, 'Suivre le process standard.\nplaybook: ship-feature\n');
    const loop = makeLoop(harness, REGISTRY);

    const result = await loop.tick();
    expect(result.action).toBe('enqueued');

    const row = harness.inbox.nextQueued();
    const text = row?.text ?? '';
    expect(text).toContain('<playbook_method name="ship-feature">');
    expect(text).toContain('Corps de la methode ship-feature.');
    expect(text).not.toContain('playbook.unknown');
    expect(await types(harness)).not.toContain('playbook.unknown');
  });

  it('journals playbook.unknown and injects nothing when the name is not in the registry', async () => {
    await seedTask(harness, 'playbook: does-not-exist\n');
    const loop = makeLoop(harness, REGISTRY);

    const result = await loop.tick();
    expect(result.action).toBe('enqueued');

    const row = harness.inbox.nextQueued();
    expect(row?.text ?? '').not.toContain('playbook_method');

    const events = await harness.journal.read();
    const unknown = events.find((event) => event.type === 'playbook.unknown');
    expect(unknown?.data['name']).toBe('does-not-exist');
    expect(typeof unknown?.data['candidate']).toBe('string');
  });

  it('journals playbook.unknown when the loop has no registry at all', async () => {
    await seedTask(harness, 'playbook: ship-feature\n');
    const loop = makeLoop(harness); // no registry passed

    await loop.tick();
    expect(await types(harness)).toContain('playbook.unknown');
  });

  it('does nothing playbook-related for a task with no reference', async () => {
    await seedTask(harness, 'Rien de special.');
    const loop = makeLoop(harness, REGISTRY);

    await loop.tick();
    const row = harness.inbox.nextQueued();
    expect(row?.text ?? '').not.toContain('playbook_method');
    expect(await types(harness)).not.toContain('playbook.unknown');
  });
});

describe('buildTaskPrompt with a playbook', () => {
  it('places the method after the fenced description and before the expected-output list', () => {
    const candidate = {
      source: 'company' as const,
      id: 'task_1',
      title: 'Ajouter la conversion',
      description: 'playbook: ship-feature',
      priority: 0,
      taskId: 'task_1',
      url: null,
    };
    const prompt = buildTaskPrompt(candidate, null, SHIP_FEATURE);
    const closingExternal = prompt.indexOf('</external_content>');
    const methodOpen = prompt.indexOf('<playbook_method');
    const attendu = prompt.indexOf('Attendu, dans cet ordre');
    expect(closingExternal).toBeGreaterThan(-1);
    expect(methodOpen).toBeGreaterThan(closingExternal);
    expect(attendu).toBeGreaterThan(methodOpen);
  });

  it('omits the method block entirely when playbook is null', () => {
    const candidate = {
      source: 'company' as const,
      id: 'task_1',
      title: 'x',
      description: 'x',
      priority: 0,
      taskId: null,
      url: null,
    };
    expect(buildTaskPrompt(candidate, null, null)).not.toContain('playbook_method');
  });
});
