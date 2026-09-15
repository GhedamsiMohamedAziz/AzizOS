/**
 * The workflow engine wakes up INSIDE a running supervisor the moment
 * `$AZIZ_HOME/workflows/` appears (incident 2026-09-09: the first definition
 * was imported from the dashboard hours after `aziz watch` booted, and a
 * manual run then sat in `pending` for ever because the engine had only
 * looked once, at boot).
 *
 * Real process: the built `aziz` binary is spawned as `watch` against a
 * disposable `$AZIZ_HOME`; nothing is stubbed. The proof is the engine's own
 * journal gaining `workflow.registry.loaded` while the process is still the
 * same pid -- no restart in between.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/** The built `aziz` binary, exactly what launchd runs. */
function cliEntry(): string {
  return fileURLToPath(new URL('../../dist/main.js', import.meta.url));
}

const EXAMPLE = fileURLToPath(
  new URL('../../../../workflows/examples/cout-hebdo.yaml', import.meta.url),
);

async function waitFor(
  predicate: () => Promise<boolean>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} : rien apres ${String(timeoutMs)} ms`);
}

describe('aziz watch: the workflow engine starts when workflows/ appears', () => {
  let azizHome = '';
  let child: ChildProcess | null = null;

  afterEach(async () => {
    if (child !== null && child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child?.once('exit', resolve));
    }
    child = null;
    if (azizHome !== '') {
      // No retry: the supervisor's exit was awaited just above, and a process
      // that has exited is not writing any more.
      await rm(azizHome, { recursive: true, force: true });
    }
  });

  it('boots with no engine, then starts it on a later tick without a restart', async () => {
    azizHome = await mkdtemp(join(tmpdir(), 'aziz-watch-wake-'));
    // Shortest tick the supervisor accepts, so the wake-up is observed fast.
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ watch: { interval_ms: 5000 } }),
    );

    const stdout: string[] = [];
    child = spawn(process.execPath, [cliEntry(), 'watch'], {
      env: { ...process.env, AZIZ_HOME: azizHome },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
    child.stderr?.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
    const pid = child.pid;

    await waitFor(
      () => Promise.resolve(stdout.join('').includes('moteur de workflows inactif')),
      'le superviseur a demarre sans moteur',
      30_000,
    );

    // The operator imports a first definition -- the directory did not exist
    // when the supervisor booted.
    await mkdir(join(azizHome, 'workflows'), { recursive: true });
    await writeFile(join(azizHome, 'workflows', 'cout-hebdo.yaml'), await readFile(EXAMPLE));

    const journalPath = join(azizHome, 'workflow-audit.ndjson');
    await waitFor(
      async () => {
        try {
          return (await readFile(journalPath, 'utf8')).includes('workflow.registry.loaded');
        } catch {
          return false;
        }
      },
      'le moteur a charge le registre',
      30_000,
    );

    // `workflow.registry.loaded` is journaled INSIDE `startWorkflowEngine`,
    // i.e. before it returns and before the supervisor prints its line -- and
    // the line then has to cross a pipe into this process. Asserting on
    // `stdout` the instant the journal line appears reads a buffer that is
    // legitimately one hop behind, which is how this failed under load. Wait
    // for the line.
    await waitFor(
      () => Promise.resolve(stdout.join('').includes('moteur de workflows demarre')),
      'le superviseur a annonce le demarrage du moteur',
      30_000,
    );
    expect(stdout.join('')).toContain('moteur de workflows demarre');
    // Same process all along: the engine woke up, the supervisor did not.
    expect(child.pid).toBe(pid);
    expect(child.exitCode).toBeNull();
  }, 90_000);
});
