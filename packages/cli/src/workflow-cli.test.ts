/**
 * Real tests for `aziz workflow`, on a real temporary `$AZIZ_HOME`.
 *
 * Everything is real: real files on disk, the real commander program, the
 * real `@aziz/workflows` registry. The only thing intercepted is
 * `console.log`/`console.error`, because asserting on what an operator sees
 * IS the point of a CLI test.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerWorkflowCommand } from './commands/workflow.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-workflow-cli-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  process.exitCode = undefined;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerWorkflowCommand(program);
  await program.parseAsync(args, { from: 'user' });
}

/** Capture stdout and stderr of one command, plus the exit code it set. */
async function capture(
  args: string[],
): Promise<{ out: string; err: string; exitCode: number | string | undefined }> {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const before = process.exitCode;
  process.exitCode = undefined;
  try {
    await run(args);
    return {
      out: logSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n'),
      err: errorSpy.mock.calls.map((call) => call.map((arg) => String(arg)).join(' ')).join('\n'),
      exitCode: process.exitCode,
    };
  } finally {
    process.exitCode = before;
    logSpy.mockRestore();
    errorSpy.mockRestore();
  }
}

/** A valid definition, comment included. */
function source(name: string, enabled = true): string {
  return `# Un commentaire de l'operateur.
name: ${name}
description: Un workflow de demonstration
version: 3
enabled: ${String(enabled)}
timezone: Africa/Tunis

triggers:
  - cron: '0 17 * * 5'
  - manual: true

limits:
  budget_usd: 2.5

steps:
  - id: cout
    type: command
    agent: leo
    run: aziz cost --verify
  - id: synthese
    type: ask
    agent: leo
    needs: [cout]
    prompt: Resume \${{ steps.cout.output.total_usd }} $
`;
}

/** Write `content` to a file inside the temporary home and return its path. */
async function file(name: string, content: string): Promise<string> {
  const path = join(azizHome, name);
  await writeFile(path, content);
  return path;
}

describe('aziz workflow validate', () => {
  it("affiche l'ordre topologique et ne fixe aucun code d'erreur", async () => {
    const path = await file('demo.yaml', source('demo'));
    const { out, exitCode } = await capture(['workflow', 'validate', path]);
    expect(exitCode).toBeUndefined();
    expect(out).toContain('OK : demo (version 3)');
    expect(out).toContain('ordre        : cout -> synthese');
    expect(out).toContain('budget       : 2.50 $ par run');
    expect(out).toContain('cron 0 17 * * 5, manual');
  });

  it('liste les erreurs et sort en code 1', async () => {
    const path = await file(
      'casse.yaml',
      `name: demo
description: d
version: 1
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1
steps:
  - id: a
    type: command
    agent: leo
    needs: [fantome]
    run: aziz status
`,
    );
    const { err, exitCode } = await capture(['workflow', 'validate', path]);
    expect(exitCode).toBe(1);
    expect(err).toContain('Workflow invalide :');
    expect(err).toContain('steps[0].needs[0] : dépendance inconnue : "fantome"');
  });

  it('valide les six exemples livres dans le depot', async () => {
    const examples = join(import.meta.dirname, '..', '..', '..', 'workflows', 'examples');
    for (const name of [
      'backlog-lundi',
      'post-merge-check',
      'rapport-hebdo',
      'retro-equipe-mensuelle',
      'revue-pr-quotidienne',
      'triage-mail',
    ]) {
      const { out, exitCode } = await capture([
        'workflow',
        'validate',
        join(examples, `${name}.yaml`),
      ]);
      expect(exitCode, name).toBeUndefined();
      expect(out).toContain(`OK : ${name}`);
    }
  });
});

describe('aziz workflow import / list / show', () => {
  it('importe, puis liste et montre la definition', async () => {
    const path = await file('demo.yaml', source('demo'));

    const imported = await capture(['workflow', 'import', path]);
    expect(imported.exitCode).toBeUndefined();
    expect(imported.out).toContain('Workflow importe : demo');
    expect(await readFile(join(azizHome, 'workflows', 'demo.yaml'), 'utf8')).toBe(source('demo'));

    const listed = await capture(['workflow', 'list']);
    expect(listed.out).toContain('demo');
    expect(listed.out).toContain('actif');
    expect(listed.out).toContain('cron 0 17 * * 5, manual');

    const shown = await capture(['workflow', 'show', 'demo']);
    expect(shown.out).toContain('demo — Un workflow de demonstration');
    expect(shown.out).toContain('prochain passage :');
    expect(shown.out).toMatch(/cout\s+command/);
    expect(shown.out).toMatch(/synthese\s+ask\s+<- cout/);
  });

  it("refuse d'importer une definition invalide, et laisse $AZIZ_HOME propre", async () => {
    const path = await file('casse.yaml', 'name: demo\n');
    const { err, exitCode } = await capture(['workflow', 'import', path]);
    expect(exitCode).toBe(1);
    expect(err).toContain('Workflow invalide :');
    await expect(readFile(join(azizHome, 'workflows', 'demo.yaml'), 'utf8')).rejects.toThrow();
  });

  it("explique quoi faire quand rien n'est installe", async () => {
    const { out } = await capture(['workflow', 'list']);
    expect(out).toContain('Aucun workflow');
    expect(out).toContain('aziz workflow import');
  });
});

describe('aziz workflow draft', () => {
  /*
   * La rédaction elle-même est prouvée contre un VRAI hôte dans
   * `packages/web/src/dashboard-workflows-draft.test.ts` (vraie socket, vraie
   * réponse `workflow_reply`, vrai validateur). Ce qui se prouve ici est la
   * moitié CLI : sur un `$AZIZ_HOME` sans aucun agent vivant, la commande
   * refuse franchement plutôt que d'attendre trois minutes, et elle n'écrit
   * rien.
   */
  it("refuse franchement quand aucun agent ne peut rediger, et n'ecrit rien", async () => {
    const { err, exitCode } = await capture([
      'workflow',
      'draft',
      'Chaque vendredi a 17 h, un rapport de la semaine.',
    ]);
    expect(exitCode).toBe(1);
    expect(err).toContain('agent');
    await expect(readFile(join(azizHome, 'workflows', 'rapport.yaml'), 'utf8')).rejects.toThrow();
  }, 60_000);

  it('refuse un agent inconnu par son nom', async () => {
    const { err, exitCode } = await capture([
      'workflow',
      'draft',
      'Un rapport.',
      '--agent',
      'fantome',
    ]);
    expect(exitCode).toBe(1);
    expect(err).toContain('agent inconnu');
  }, 60_000);
});

describe('aziz workflow enable / disable', () => {
  it("bascule l'etat en preservant les commentaires du fichier", async () => {
    await capture(['workflow', 'import', await file('demo.yaml', source('demo'))]);

    const disabled = await capture(['workflow', 'disable', 'demo']);
    expect(disabled.out).toContain('Workflow inactif : demo');
    const afterDisable = await readFile(join(azizHome, 'workflows', 'demo.yaml'), 'utf8');
    expect(afterDisable).toContain("# Un commentaire de l'operateur.");
    expect(afterDisable).toContain('enabled: false');
    expect((await capture(['workflow', 'list'])).out).toContain('inactif');

    const enabled = await capture(['workflow', 'enable', 'demo']);
    expect(enabled.out).toContain('Workflow actif : demo');
    expect(await readFile(join(azizHome, 'workflows', 'demo.yaml'), 'utf8')).toContain(
      'enabled: true',
    );
  });

  it('echoue franchement sur un workflow inconnu', async () => {
    await expect(run(['workflow', 'disable', 'fantome'])).rejects.toThrow(/ENOENT/);
  });
});
