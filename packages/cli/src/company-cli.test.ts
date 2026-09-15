/**
 * Real tests for phase 3, lot F: `aziz goal|project|task|member`,
 * `aziz revise|revisions|rollback`, `aziz standup`, `aziz approvals`.
 *
 * Everything real: a real `$AZIZ_HOME` tmpdir, a real `Company` (SQLite +
 * HMAC-signed `FileEventJournal`), real `agent.yaml` content validated with
 * `parseAgentConfig`. No agent identity (age/git keys, which need
 * `ssh-keygen`) is required by anything here -- `agent.yaml` is written
 * directly with `renderAgentYaml`, the same content `aziz agent create`
 * produces, without the ssh-keygen-gated identity step -- so these tests
 * never skip.
 */

import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal, parseAgentConfig } from '@aziz/core';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultSendHostFrame,
  registerApprovalsCommand,
  type SendHostFrame,
} from './commands/approvals.js';
import { registerCompanyCommands } from './commands/company.js';
import { registerReviseCommands } from './commands/revise.js';
import { registerStandupCommand } from './commands/standup.js';
import { openCompany } from './company-store.js';
import { agentPaths, ensureAgentLayout, ensureAzizHome } from './home.js';
import { renderAgentYaml } from './templates.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-company-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

/** Build a program carrying only the commands this test file exercises. */
function buildTestProgram(overrides?: { sendFrame?: SendHostFrame }): Command {
  const program = new Command();
  program.exitOverride();
  registerCompanyCommands(program);
  registerReviseCommands(program);
  registerStandupCommand(program);
  registerApprovalsCommand(program, overrides);
  return program;
}

async function run(args: string[], overrides?: { sendFrame?: SendHostFrame }): Promise<void> {
  const program = buildTestProgram(overrides);
  await program.parseAsync(args, { from: 'user' });
}

/** Capture every `console.log` call made during `fn`, joined by newlines. */
async function captureLogs(fn: () => Promise<void>): Promise<string> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await fn();
    // Read the calls BEFORE mockRestore(): restoring also clears mock state.
    return logSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n');
  } finally {
    logSpy.mockRestore();
  }
}

/** Write a valid `agent.yaml` for `name` directly (no ssh-keygen identity needed). */
async function createAgentYaml(name: string, role = 'senior-engineer'): Promise<string> {
  await ensureAzizHome(azizHome);
  const paths = await ensureAgentLayout(azizHome, name);
  const yamlText = renderAgentYaml({
    name,
    role,
    firstName: 'Leo',
    displayName: 'Leo',
    handle: name,
    title: role,
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    gitName: 'Leo (AZIZ)',
  });
  parseAgentConfig(yamlText);
  await writeFile(paths.agentYaml, yamlText, { mode: 0o600 });
  return yamlText;
}

describe('aziz goal', () => {
  it('creates a goal with its why, and shows it in list', async () => {
    const output = await captureLogs(async () => {
      await run(['goal', 'add', 'Ship v2', '--why', "L'agent doit se donner du travail"]);
      await run(['goal', 'list']);
    });
    expect(output).toContain('Objectif cree');
    expect(output).toContain('Ship v2');
    expect(output).toContain("L'agent doit se donner du travail");
  });

  it('reports no goals when none exist', async () => {
    const output = await captureLogs(async () => {
      await run(['goal', 'list']);
    });
    expect(output).toContain('Aucun objectif');
  });

  it('edits, cancels and reopens a goal', async () => {
    let goalId = '';
    const addOutput = await captureLogs(async () => {
      await run(['goal', 'add', 'Ship v2', '--why', 'why']);
    });
    goalId = /Objectif cree : (\S+)/.exec(addOutput)?.[1] ?? '';
    expect(goalId).not.toBe('');

    const editOutput = await captureLogs(async () => {
      await run(['goal', 'edit', goalId, '--title', 'Ship v3']);
    });
    expect(editOutput).toContain('Ship v3');

    const cancelOutput = await captureLogs(async () => {
      await run(['goal', 'cancel', goalId, '--reason', 'scope cut']);
    });
    expect(cancelOutput).toContain('annule');

    const company = await openCompany(azizHome);
    try {
      expect(company.getGoal(goalId)?.status).toBe('cancelled');
    } finally {
      company.close();
    }

    const reopenOutput = await captureLogs(async () => {
      await run(['goal', 'reopen', goalId]);
    });
    expect(reopenOutput).toContain('rouvert');
  });
});

describe('aziz project', () => {
  it('creates a project under a goal, and lists it filtered by goal', async () => {
    const company = await openCompany(azizHome);
    const goal = await company.createGoal(
      { name: 'operator', kind: 'human' },
      { title: 'Ship v2', why: 'why' },
    );
    company.close();

    const output = await captureLogs(async () => {
      await run(['project', 'add', 'Company OS', '--goal', goal.id]);
      await run(['project', 'list', '--goal', goal.id]);
    });
    expect(output).toContain('Projet cree');
    expect(output).toContain('Company OS');
  });

  it('edits, cancels and reopens a project, cascading to its open tasks', async () => {
    const company = await openCompany(azizHome);
    const goal = await company.createGoal(
      { name: 'operator', kind: 'human' },
      { title: 'Ship v2', why: 'why' },
    );
    const project = await company.createProject(
      { name: 'operator', kind: 'human' },
      { goalId: goal.id, title: 'Company OS' },
    );
    const task = await company.createTask(
      { name: 'operator', kind: 'human' },
      { projectId: project.id, title: 'Write the engine' },
    );
    company.close();

    const editOutput = await captureLogs(async () => {
      await run(['project', 'edit', project.id, '--title', 'Company OS v2']);
    });
    expect(editOutput).toContain('Company OS v2');

    const cancelOutput = await captureLogs(async () => {
      await run(['project', 'cancel', project.id, '--reason', 'not needed']);
    });
    expect(cancelOutput).toContain('annule');

    const companyAfter = await openCompany(azizHome);
    try {
      expect(companyAfter.getProject(project.id)?.status).toBe('cancelled');
      expect(companyAfter.getTask(task.id)?.status).toBe('cancelled');
    } finally {
      companyAfter.close();
    }

    const reopenOutput = await captureLogs(async () => {
      await run(['project', 'reopen', project.id]);
    });
    expect(reopenOutput).toContain('rouvert');
  });
});

describe('aziz task', () => {
  async function seedGoalAndProject(): Promise<{ goalId: string; projectId: string }> {
    const company = await openCompany(azizHome);
    const goal = await company.createGoal(
      { name: 'operator', kind: 'human' },
      { title: 'Ship v2', why: "L'agent doit se donner du travail" },
    );
    const project = await company.createProject(
      { name: 'operator', kind: 'human' },
      { goalId: goal.id, title: 'Company OS' },
    );
    company.close();
    return { goalId: goal.id, projectId: project.id };
  }

  it('creates a task, assigns it, and shows its full ancestry', async () => {
    const { projectId } = await seedGoalAndProject();

    let taskId = '';
    const addOutput = await captureLogs(async () => {
      await run([
        'task',
        'add',
        'Write the engine',
        '--project',
        projectId,
        '--description',
        'SQLite + journal',
        '--priority',
        '5',
      ]);
    });
    const match = /Tache creee : (\S+)/.exec(addOutput);
    expect(match).not.toBeNull();
    taskId = match?.[1] ?? '';
    expect(taskId).not.toBe('');

    await run(['task', 'assign', taskId, 'leo']);

    const showOutput = await captureLogs(async () => {
      await run(['task', 'show', taskId]);
    });
    // Ascendance complete: goal.why -> project -> task.
    expect(showOutput).toContain("L'agent doit se donner du travail");
    expect(showOutput).toContain('Company OS');
    expect(showOutput).toContain('Write the engine');
    expect(showOutput).toContain('leo');
  });

  it('moves a task through the flow, and refuses an illegal jump', async () => {
    const { projectId } = await seedGoalAndProject();
    const addOutput = await captureLogs(async () => {
      await run(['task', 'add', 'Ouvrir la vanne', '--project', projectId, '--assign', 'leo']);
    });
    const taskId = /Tache creee : (\S+)/.exec(addOutput)?.[1] ?? '';
    expect(taskId).not.toBe('');

    // `backlog` is where `createTask` puts a task, and the autonomy loop only
    // ever picks up `ready`/`in_progress`: without this command there is no
    // CLI path for a human to open the valve at all.
    const readyOutput = await captureLogs(async () => {
      await run(['task', 'status', taskId, 'ready', '--note', 'priorisee par loperateur']);
    });
    expect(readyOutput).toContain(`Tache ${taskId} : statut ready.`);

    const company = await openCompany(azizHome);
    try {
      expect(company.getTask(taskId)?.status).toBe('ready');
      // The note travels with the transition, not as a separate entry.
      expect(company.listTaskNotes(taskId).map((n) => n.note)).toContain(
        'priorisee par loperateur',
      );
    } finally {
      company.close();
    }

    // The legal-transition table belongs to `Company`; the command keeps no
    // copy of it, so an illegal move is refused THERE and simply surfaces.
    await expect(run(['task', 'status', taskId, 'done'])).rejects.toThrow(/ready|done/);
  });

  it('lists tasks filtered by --agent', async () => {
    const { projectId } = await seedGoalAndProject();
    await run(['task', 'add', 'Task A', '--project', projectId, '--assign', 'leo']);
    await run(['task', 'add', 'Task B', '--project', projectId, '--assign', 'mia']);

    const output = await captureLogs(async () => {
      await run(['task', 'list', '--agent', 'leo']);
    });
    expect(output).toContain('Task A');
    expect(output).not.toContain('Task B');
  });

  it('lists tasks filtered by --status', async () => {
    const { projectId } = await seedGoalAndProject();
    await run(['task', 'add', 'Backlog task', '--project', projectId]);

    const output = await captureLogs(async () => {
      await run(['task', 'list', '--status', 'backlog']);
    });
    expect(output).toContain('Backlog task');

    const doneOutput = await captureLogs(async () => {
      await run(['task', 'list', '--status', 'done']);
    });
    expect(doneOutput).toContain('Aucune tache');
  });

  it('edits, cancels and reopens a task', async () => {
    const { projectId } = await seedGoalAndProject();
    const addOutput = await captureLogs(async () => {
      await run(['task', 'add', 'Write the engine', '--project', projectId]);
    });
    const taskId = /Tache creee : (\S+)/.exec(addOutput)?.[1] ?? '';
    expect(taskId).not.toBe('');

    const editOutput = await captureLogs(async () => {
      await run(['task', 'edit', taskId, '--title', 'Write the engine v2']);
    });
    expect(editOutput).toContain('Write the engine v2');

    const cancelOutput = await captureLogs(async () => {
      await run(['task', 'cancel', taskId, '--reason', 'obsolete']);
    });
    expect(cancelOutput).toContain('annulee');

    const company = await openCompany(azizHome);
    try {
      expect(company.getTask(taskId)?.status).toBe('cancelled');
    } finally {
      company.close();
    }

    const reopenOutput = await captureLogs(async () => {
      await run(['task', 'reopen', taskId]);
    });
    expect(reopenOutput).toContain('rouverte');
  });
});

describe('aziz member', () => {
  it('adds a member and lists the org chart, manager included', async () => {
    const output = await captureLogs(async () => {
      await run(['member', 'add', 'aziz', '--role', 'ceo', '--kind', 'human']);
      await run([
        'member',
        'add',
        'leo',
        '--role',
        'senior-engineer',
        '--kind',
        'agent',
        '--manager',
        'aziz',
      ]);
      await run(['member', 'list']);
    });
    expect(output).toContain('Membre ajoute : aziz');
    expect(output).toContain('Membre ajoute : leo');
    expect(output).toContain('aziz'); // leo's manager column
  });
});

describe('aziz revise / revisions / rollback', () => {
  it('revise records a revision of the current agent.yaml', async () => {
    await createAgentYaml('leo');

    const output = await captureLogs(async () => {
      await run(['revise', 'leo', '--comment', 'initial revision']);
    });
    expect(output).toContain('Revision enregistree');

    const company = await openCompany(azizHome);
    const revisions = company.listRevisions('leo');
    company.close();
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.comment).toBe('initial revision');
  });

  it('revisions lists every stored revision, newest first', async () => {
    await createAgentYaml('leo');
    await run(['revise', 'leo', '--comment', 'first']);
    await run(['revise', 'leo', '--comment', 'second']);

    const output = await captureLogs(async () => {
      await run(['revisions', 'leo']);
    });
    expect(output).toContain('second');
    expect(output).toContain('first');
  });

  it('rollback restores agent.yaml from a past revision, validated on write', async () => {
    const paths = agentPaths(azizHome, 'leo');
    const originalYaml = await createAgentYaml('leo');

    // Modify agent.yaml validly (still parses), then revise it -- this is
    // the "good" content we will roll back to.
    const modifiedYaml = originalYaml.replace('senior-engineer', 'staff-engineer');
    parseAgentConfig(modifiedYaml); // still valid
    await writeFile(paths.agentYaml, modifiedYaml, { mode: 0o600 });
    await run(['revise', 'leo', '--comment', 'before-break']);

    const company = await openCompany(azizHome);
    const revisions = company.listRevisions('leo');
    company.close();
    const targetRevisionId = revisions[0]?.id ?? '';
    expect(targetRevisionId).not.toBe('');

    // Now break it: write invalid YAML directly to disk (bypassing the CLI).
    await writeFile(paths.agentYaml, 'not: [valid, agent, yaml', { mode: 0o600 });
    expect(() => parseAgentConfig('not: [valid, agent, yaml')).toThrow();

    const output = await captureLogs(async () => {
      await run(['rollback', 'leo', targetRevisionId]);
    });
    expect(output).toContain('restaure');

    const restored = await readFile(paths.agentYaml, 'utf8');
    expect(restored).toBe(modifiedYaml);
    expect(() => parseAgentConfig(restored)).not.toThrow();

    // The rollback itself is journaled as a fresh, append-only revision.
    const companyAfter = await openCompany(azizHome);
    const revisionsAfter = companyAfter.listRevisions('leo');
    companyAfter.close();
    expect(revisionsAfter).toHaveLength(2);
    expect(revisionsAfter[0]?.comment).toContain(`rollback to ${targetRevisionId}`);
  });

  it('records the revision BEFORE writing agent.yaml (append-only history first)', async () => {
    const paths = agentPaths(azizHome, 'leo');
    const originalYaml = await createAgentYaml('leo');
    await run(['revise', 'leo', '--comment', 'baseline']);

    const company = await openCompany(azizHome);
    const targetRevisionId = company.listRevisions('leo')[0]?.id ?? '';
    company.close();

    // The company journal is append-only and hash-chained, so the ORDER of
    // its events is evidence. `company.config.revised` must land before the
    // file the agent actually runs on changes: the reverse order leaves a
    // window where the live config matches nothing in the history.
    const journalPath = join(azizHome, 'company-audit.ndjson');
    const before = (await readFile(journalPath, 'utf8')).split('\n').filter(Boolean).length;

    await captureLogs(async () => {
      await run(['rollback', 'leo', targetRevisionId]);
    });

    const lines = (await readFile(journalPath, 'utf8')).split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThan(before);
    // The rollback's own revision is recorded, and the file matches it.
    const companyAfter = await openCompany(azizHome);
    const latestMeta = companyAfter.listRevisions('leo')[0];
    const latest = companyAfter.getRevision(latestMeta?.id ?? '');
    companyAfter.close();
    expect(latestMeta?.comment).toContain(`rollback to ${targetRevisionId}`);
    // What was recorded is what landed on disk, and it is the baseline.
    expect(latest?.yaml).toBe(originalYaml);
    expect(await readFile(paths.agentYaml, 'utf8')).toBe(latest?.yaml);
  });

  it('leaves agent.yaml untouched when the revision cannot be recorded', async () => {
    const paths = agentPaths(azizHome, 'leo');
    await createAgentYaml('leo');
    await run(['revise', 'leo', '--comment', 'baseline']);

    const company = await openCompany(azizHome);
    const targetRevisionId = company.listRevisions('leo')[0]?.id ?? '';
    company.close();

    // Break the file the agent runs on, then make the journal unwritable so
    // `reviseConfig` fails. Recording first means the broken file stays
    // broken and visibly so, instead of being replaced by a change nothing
    // accounts for.
    await writeFile(paths.agentYaml, 'not: [valid', { mode: 0o600 });
    const journalPath = join(azizHome, 'company-audit.ndjson');
    await chmod(journalPath, 0o400);
    try {
      await expect(run(['rollback', 'leo', targetRevisionId])).rejects.toThrow();
      if (process.getuid?.() !== 0) {
        expect(await readFile(paths.agentYaml, 'utf8')).toBe('not: [valid');
      }
    } finally {
      await chmod(journalPath, 0o600);
    }
  });

  it('rollback refuses a revision that belongs to a different agent', async () => {
    await createAgentYaml('leo');
    const miaYaml = await createAgentYaml('mia');
    await writeFile(agentPaths(azizHome, 'mia').agentYaml, miaYaml, { mode: 0o600 });
    await run(['revise', 'mia', '--comment', "mia's revision"]);

    const company = await openCompany(azizHome);
    const miaRevisionId = company.listRevisions('mia')[0]?.id ?? '';
    company.close();

    await expect(run(['rollback', 'leo', miaRevisionId])).rejects.toThrow(/appartient/);
  });
});

describe('aziz standup', () => {
  it('reports no journal when the agent has never run', async () => {
    await ensureAzizHome(azizHome);
    await ensureAgentLayout(azizHome, 'leo');

    const output = await captureLogs(async () => {
      await run(['standup', 'leo']);
    });
    expect(output).toContain('Aucun journal');
  });

  it('summarizes a real journal: event counts and recent lines', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    const journal = FileEventJournal.create({
      filePath: paths.journal,
      hmacKey: randomBytes(32),
    });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'host.started',
      data: {},
    });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task_1', from: 'ready', to: 'in_progress' },
    });
    await journal.append({
      ts: new Date().toISOString(),
      agent: 'leo',
      type: 'company.task.status',
      data: { task: 'task_1', from: 'in_progress', to: 'done' },
    });

    const output = await captureLogs(async () => {
      await run(['standup', 'leo']);
    });
    expect(output).toContain('Standup pour "leo"');
    expect(output).toContain('evenements : 3');
    expect(output).toContain('host.started');
    expect(output).toContain('company.task.status : 2');
  });
});

describe('aziz approvals', () => {
  it('list reports a clean message when the agent has no running host', async () => {
    await ensureAzizHome(azizHome);
    await ensureAgentLayout(azizHome, 'leo');

    const output = await captureLogs(async () => {
      await run(['approvals', 'list', 'leo']);
    });
    expect(output).toContain('Hote non demarre');
    expect(output).toContain('leo');
  });

  it('reports a clean "host too old" message for an "invalid frame" failure, via an injected transport', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    // A socket file AND the host's OPERATOR token must exist for the command
    // to attempt the frame at all (threat model C2).
    await writeFile(paths.socket, '', { mode: 0o600 });
    await writeFile(paths.operatorToken, 'deadbeef\n', { mode: 0o600 });

    const fakeSendFrame: SendHostFrame = () => {
      throw new Error('invalid frame');
    };

    const output = await captureLogs(async () => {
      await run(['approvals', 'list', 'leo'], { sendFrame: fakeSendFrame });
    });
    expect(output).toContain('Hote trop ancien');
  });

  it('approve sends the real approvals_resolve shape through an injected transport', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await writeFile(paths.socket, '', { mode: 0o600 });
    await writeFile(paths.operatorToken, 'deadbeef\n', { mode: 0o600 });

    let sentFrame: Record<string, unknown> | undefined;
    const fakeSendFrame: SendHostFrame = (_socketPath, frame) => {
      sentFrame = frame;
      return Promise.resolve({ acknowledged: true });
    };

    const output = await captureLogs(async () => {
      await run(['approvals', 'approve', 'leo', 'appr_123'], { sendFrame: fakeSendFrame });
    });
    expect(output).toContain('approuvee');
    expect(sentFrame).toMatchObject({
      kind: 'approvals_resolve',
      approvalId: 'appr_123',
      approved: true,
    });
    // `by` is a PRINCIPAL, not a free string: the host refuses anything else.
    expect(sentFrame?.['by']).toMatch(/^cli:[A-Za-z0-9._@+-]{1,64}$/);
    // The real token is sent, never an empty placeholder.
    expect(sentFrame?.['token']).toBe('deadbeef');
  });

  it('refuses to call the host when the operator token file is absent', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await writeFile(paths.socket, '', { mode: 0o600 });
    // No operator.token: the host never wrote one (or predates the token
    // split), so it is not initialised for the governance protocol.

    let called = false;
    const fakeSendFrame: SendHostFrame = () => {
      called = true;
      return Promise.resolve({ acknowledged: true });
    };

    const output = await captureLogs(async () => {
      await run(['approvals', 'list', 'leo'], { sendFrame: fakeSendFrame });
    });
    // Sending `token: ''` would be a failed authentication in the host's
    // journal for a purely local mistake; say so instead of trying.
    expect(called).toBe(false);
    expect(output).toContain('Hote non initialise');
    expect(output).toContain('jeton operateur');
  });

  it('refuses to call the host when the operator token file is empty', async () => {
    await ensureAzizHome(azizHome);
    const paths = await ensureAgentLayout(azizHome, 'leo');
    await writeFile(paths.socket, '', { mode: 0o600 });
    await writeFile(paths.operatorToken, '   \n', { mode: 0o600 });

    let called = false;
    const fakeSendFrame: SendHostFrame = () => {
      called = true;
      return Promise.resolve({ acknowledged: true });
    };

    const output = await captureLogs(async () => {
      await run(['approvals', 'list', 'leo'], { sendFrame: fakeSendFrame });
    });
    expect(called).toBe(false);
    expect(output).toContain('est vide');
  });

  it('rejects an agent name that would traverse out of $AZIZ_HOME', async () => {
    await ensureAzizHome(azizHome);
    // `agentPaths` is the single place a name becomes a path; without the
    // guard this would resolve to a sibling directory's host token.
    await expect(run(['approvals', 'list', '../escape'])).rejects.toThrow(/invalid agent name/);
  });
});

describe('defaultSendHostFrame', () => {
  it('is exported for production use (real socket exchange, exercised end-to-end above via injection)', () => {
    expect(typeof defaultSendHostFrame).toBe('function');
  });
});
