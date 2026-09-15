/**
 * Cycle de vie des agents (phase 8), teste pour de vrai : vrais dossiers
 * temporaires, vraies cles age/ed25519 generees par `createAgentOnDisk`,
 * vraie base `company.sqlite` ouverte par `openCompany`, vrai hote detache
 * spawne par `deployLocal` pour le refus "hote encore actif". Aucun mock,
 * aucun double de test.
 */

import { execFile, execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

import { parseAgentConfig } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { writeAgentConfig } from './admin-actions.js';
import { createAgentOnDisk } from './commands/agent-create.js';
import {
  ARCHIVED_MARKER_FILE,
  ARCHIVED_TASK_NOTE,
  archiveAgent,
  duplicateAgent,
  listArchived,
  regenerateAvatar,
  restoreAgent,
  updateIdentity,
} from './commands/agent-lifecycle.js';
import { deployLocal, stopAgentHost } from './commands/deploy.js';
import { humanActor, openCompany } from './company-store.js';
import { agentPaths, listAgentNames } from './home.js';

let sshKeygenAvailable = true;

beforeAll(async () => {
  try {
    await promisify(execFile)('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

/**
 * `deployLocal` spawne un VRAI agent-host, qui teste le binaire `claude`
 * avant de demarrer. On saute bruyamment plutot que de substituer un faux
 * hote -- meme garde que `cli.test.ts`.
 */
function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    console.warn(
      'SKIP (loud): `claude` absent du PATH -- le refus "hote encore actif" ne peut pas etre ' +
        'teste avec un vrai hote. Aucun faux hote ne le remplace.',
    );
    return false;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function pathReadable(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-lifecycle-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

/** Cree un vrai agent (vraies cles) ou signale bruyamment l'absence d'ssh-keygen. */
async function createAgent(name: string, firstName = 'Leo'): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen absent du PATH -- impossible de creer un vrai agent');
    return false;
  }
  await createAgentOnDisk({
    azizHome,
    name,
    firstName,
    email: `${name}@example.com`,
    timezone: 'Europe/Paris',
    role: 'senior-engineer',
  });
  return true;
}

/** Une vraie tache inachevee assignee a `agent`, dans la vraie `company.sqlite`. */
async function createUnfinishedTask(agent: string): Promise<string> {
  const company = await openCompany(azizHome);
  try {
    const goal = await company.createGoal(humanActor(), { title: 'Objectif', why: 'pourquoi' });
    const project = await company.createProject(humanActor(), {
      goalId: goal.id,
      title: 'Projet',
    });
    const task = await company.createTask(humanActor(), {
      projectId: project.id,
      title: 'Tache en cours',
      assignee: agent,
    });
    return task.id;
  } finally {
    company.close();
  }
}

describe('archiveAgent', () => {
  it('refuse quand confirmName ne vaut pas exactement le nom de l agent', async () => {
    if (!(await createAgent('leo'))) return;
    const result = await archiveAgent(azizHome, 'leo', { confirmName: 'Leo' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('confirmation invalide');
    expect(await listAgentNames(azizHome)).toEqual(['leo']);
    expect(await pathReadable(join(azizHome, 'archived'))).toBe(false);
  });

  it('repond notFound pour un agent inexistant', async () => {
    const result = await archiveAgent(azizHome, 'fantome', { confirmName: 'fantome' });
    expect(result.ok).toBe(false);
    expect(result.notFound).toBe(true);
  });

  it.skipIf(!claudeAvailable())(
    'refuse tant qu un vrai hote tourne encore, puis accepte une fois arrete',
    async () => {
      if (!(await createAgent('leo'))) return;
      const { pid } = await deployLocal(azizHome, 'leo');
      expect(pid).toBeDefined();
      try {
        const refused = await archiveAgent(azizHome, 'leo', { confirmName: 'leo' });
        expect(refused.ok).toBe(false);
        expect(refused.error).toContain('aziz stop leo');
        expect(await listAgentNames(azizHome)).toEqual(['leo']);
      } finally {
        await stopAgentHost(azizHome, 'leo');
        await waitFor(async () => Promise.resolve(!processAlive(pid!)), 30_000);
        if (processAlive(pid!)) process.kill(pid!, 'SIGKILL');
      }

      const accepted = await archiveAgent(azizHome, 'leo', { confirmName: 'leo' });
      expect(accepted.ok).toBe(true);
      expect(await listAgentNames(azizHome)).toEqual([]);
    },
    90_000,
  );

  it('deplace le dossier, ecrit ARCHIVED.json, retire l agent du roster et annote ses taches', async () => {
    if (!(await createAgent('leo'))) return;
    const taskId = await createUnfinishedTask('leo');
    const before = agentPaths(azizHome, 'leo').root;

    const result = await archiveAgent(azizHome, 'leo', {
      confirmName: 'leo',
      reason: 'fin de mission',
    });
    expect(result.ok).toBe(true);
    const archivedTo = result.archivedTo!;
    expect(archivedTo.startsWith(join(azizHome, 'archived'))).toBe(true);
    expect(await pathReadable(before)).toBe(false);
    expect(await pathReadable(join(archivedTo, 'agent.yaml'))).toBe(true);
    expect(await pathReadable(join(archivedTo, 'identity', 'age.key'))).toBe(true);

    const marker = JSON.parse(await readFile(join(archivedTo, ARCHIVED_MARKER_FILE), 'utf8')) as {
      name: string;
      archivedAt: string;
      by: string;
      reason?: string;
    };
    expect(marker.name).toBe('leo');
    expect(marker.by).toBe('admin');
    expect(marker.reason).toBe('fin de mission');
    expect(Number.isNaN(Date.parse(marker.archivedAt))).toBe(false);

    expect(await listAgentNames(azizHome)).toEqual([]);

    const company = await openCompany(azizHome);
    try {
      const notes = company.listTaskNotes(taskId);
      expect(notes.map((note) => note.note)).toContain(ARCHIVED_TASK_NOTE);
    } finally {
      company.close();
    }
  });
});

describe('listArchived / restoreAgent', () => {
  it('liste les archives puis les restaure', async () => {
    if (!(await createAgent('leo'))) return;
    const archived = await archiveAgent(azizHome, 'leo', { confirmName: 'leo' });
    expect(archived.ok).toBe(true);

    const entries = await listArchived(azizHome);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.name).toBe('leo');
    expect(entries[0]?.path).toBe(archived.archivedTo);

    const restored = await restoreAgent(azizHome, basename(archived.archivedTo!));
    expect(restored.ok).toBe(true);
    expect(await listAgentNames(azizHome)).toEqual(['leo']);
    expect(await listArchived(azizHome)).toEqual([]);
    expect(await pathReadable(agentPaths(azizHome, 'leo').ageKey)).toBe(true);
  });

  it('refuse une restauration qui ecraserait un agent vivant du meme nom', async () => {
    if (!(await createAgent('leo'))) return;
    const archived = await archiveAgent(azizHome, 'leo', { confirmName: 'leo' });
    expect(archived.ok).toBe(true);
    if (!(await createAgent('leo', 'Lea'))) return;

    const restored = await restoreAgent(azizHome, basename(archived.archivedTo!));
    expect(restored.ok).toBe(false);
    expect(restored.error).toContain('leo');
    expect(await listArchived(azizHome)).toHaveLength(1);
  });

  it('refuse un nom d archive qui sort du dossier archived/', async () => {
    const result = await restoreAgent(azizHome, '../agents');
    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalide');
  });
});

describe('duplicateAgent', () => {
  /** Donne a la source un bloc `accounts.slack` et un vrai roster Slack. */
  async function giveSourceSlack(name: string): Promise<void> {
    const paths = agentPaths(azizHome, name);
    const yaml = (await readFile(paths.agentYaml, 'utf8'))
      .replace(
        'accounts: {}',
        'accounts:\n  slack:\n    app: "A0SOURCE"\n' +
          '    bot_token: $SLACK_BOT_TOKEN\n    app_token: $SLACK_APP_TOKEN',
      )
      .replace('  channels: []', '  channels: ["C0TEAM"]')
      .replace('  allow_users: []', '  allow_users: ["U0HUMAN"]');
    parseAgentConfig(yaml);
    await writeFile(paths.agentYaml, yaml, { mode: 0o600 });
  }

  it('cree un clone neuf : cles distinctes, persona de la source, aucun jeton Slack', async () => {
    if (!(await createAgent('leo'))) return;
    await giveSourceSlack('leo');
    const sourcePaths = agentPaths(azizHome, 'leo');
    const sourceConfig = parseAgentConfig(await readFile(sourcePaths.agentYaml, 'utf8'));

    const result = await duplicateAgent(azizHome, 'leo', { name: 'mia', firstName: 'Mia' });
    expect(result.ok, result.messages.join('; ')).toBe(true);

    const clonePaths = agentPaths(azizHome, 'mia');
    const cloneYaml = await readFile(clonePaths.agentYaml, 'utf8');
    const clone = parseAgentConfig(cloneYaml);

    // Identite neuve.
    expect(clone.name).toBe('mia');
    expect(clone.identity.handle).toBe('mia');
    expect(clone.identity.first_name).toBe('Mia');
    expect(clone.identity.display_name).toBe('Mia');
    expect(clone.identity.email).toBe('mia@example.com');
    expect(clone.identity.git.name).toBe('Mia (AZIZ)');
    expect(clone.workspace.volume).toBe('mia-workspace');

    // Persona / policy / capabilities / limits repris verbatim.
    expect(clone.persona).toBe(sourceConfig.persona);
    expect(clone.policy).toEqual(sourceConfig.policy);
    expect(clone.capabilities).toEqual(sourceConfig.capabilities);
    expect(clone.limits).toEqual(sourceConfig.limits);
    expect(await readFile(clonePaths.voiceMd, 'utf8')).toBe(
      await readFile(sourcePaths.voiceMd, 'utf8'),
    );

    // Meme equipe, mais aucun jeton.
    expect(clone.slack.channels).toEqual(['C0TEAM']);
    expect(clone.slack.allow_users).toEqual(['U0HUMAN']);
    expect(clone.accounts.slack).toBeUndefined();
    expect(cloneYaml).not.toContain('SLACK_BOT_TOKEN');
    expect(cloneYaml).not.toContain('SLACK_APP_TOKEN');

    // Cles materiellement differentes, aucun etat ni coffre copie.
    const sourceAge = await readFile(sourcePaths.ageKey, 'utf8');
    const cloneAge = await readFile(clonePaths.ageKey, 'utf8');
    expect(cloneAge.trim()).not.toBe(sourceAge.trim());
    expect(await readFile(clonePaths.gitKeyPrivate, 'utf8')).not.toBe(
      await readFile(sourcePaths.gitKeyPrivate, 'utf8'),
    );
    expect(await pathReadable(clonePaths.secretsAge)).toBe(false);
  });

  it('refuse une source inconnue et un nom deja pris', async () => {
    if (!(await createAgent('leo'))) return;
    const unknown = await duplicateAgent(azizHome, 'fantome', { name: 'mia' });
    expect(unknown.ok).toBe(false);
    expect(unknown.messages.join(' ')).toContain('introuvable');

    const taken = await duplicateAgent(azizHome, 'leo', { name: 'leo' });
    expect(taken.ok).toBe(false);
    expect(taken.messages.join(' ')).toContain('existe deja');
  });
});

describe('updateIdentity', () => {
  const write = (home: string) => (agent: string, yaml: string) =>
    writeAgentConfig(home, agent, yaml);

  it('applique un patch partiel et signale qu il faut redeployer', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = agentPaths(azizHome, 'leo');

    const result = await updateIdentity(
      azizHome,
      'leo',
      { title: 'Directrice technique', email: 'leo.new@example.com', git_name: 'Leo (AZIZ, CTO)' },
      write(azizHome),
    );
    expect(result.ok, result.error).toBe(true);
    expect(result.messages.join(' ')).toContain('aziz restart leo');

    const config = parseAgentConfig(await readFile(paths.agentYaml, 'utf8'));
    expect(config.identity.title).toBe('Directrice technique');
    expect(config.identity.email).toBe('leo.new@example.com');
    expect(config.identity.git.name).toBe('Leo (AZIZ, CTO)');
    // Le reste de l'identite est intact.
    expect(config.identity.first_name).toBe('Leo');
  });

  it('refuse un email invalide sans rien ecrire', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.agentYaml, 'utf8');

    const result = await updateIdentity(
      azizHome,
      'leo',
      { email: 'pas-un-email', title: 'Ignore' },
      write(azizHome),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('email invalide');
    expect(await readFile(paths.agentYaml, 'utf8')).toBe(before);
  });

  it('refuse un patch vide et un agent inconnu', async () => {
    if (!(await createAgent('leo'))) return;
    const empty = await updateIdentity(azizHome, 'leo', {}, write(azizHome));
    expect(empty.ok).toBe(false);

    const missing = await updateIdentity(azizHome, 'fantome', { title: 'x' }, write(azizHome));
    expect(missing.ok).toBe(false);
    expect(missing.notFound).toBe(true);
  });
});

describe('regenerateAvatar', () => {
  it('reecrit avatar.svg apres un changement de display_name', async () => {
    if (!(await createAgent('leo'))) return;
    const paths = agentPaths(azizHome, 'leo');
    const before = await readFile(paths.avatarSvg, 'utf8');

    const patched = await updateIdentity(
      azizHome,
      'leo',
      { display_name: 'Zoe Martin' },
      (agent, yaml) => writeAgentConfig(azizHome, agent, yaml),
    );
    expect(patched.ok, patched.error).toBe(true);

    const result = await regenerateAvatar(azizHome, 'leo');
    expect(result.ok).toBe(true);
    const after = await readFile(paths.avatarSvg, 'utf8');
    expect(after).not.toBe(before);
    expect(after).toContain('>ZM<');
  });

  it('repond notFound pour un agent inexistant', async () => {
    const result = await regenerateAvatar(azizHome, 'fantome');
    expect(result.ok).toBe(false);
    expect(result.notFound).toBe(true);
  });
});
