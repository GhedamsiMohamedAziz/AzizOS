/**
 * Real tests: real agents (real age keys via `ssh-keygen`), a real
 * agent-host process spawned and killed for real, real journals read back
 * through `@aziz/core`'s `FileEventJournal`. No mocks.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { alertsJournalPath, ensureJournalHmacKey } from '@aziz/agent-host';
import { FileEventJournal, readLock, writeLock } from '@aziz/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { resolveAgentHostEntry } from '../agent-host-entry.js';
import { agentPaths } from '../home.js';
import { loadAgentVault } from '../identity.js';
import { buildProgram } from '../main.js';
import { deployLocal } from './deploy.js';
import {
  acquireWatchPidfile,
  backoffDelayMs,
  checkAgent,
  journalWatchStarted,
  pruneRestartFailures,
  runWatchTick,
  watchJournal,
  watchPidPath,
  WATCH_HMAC_KEY_FILE,
} from './watch.js';

const execFileAsync = promisify(execFile);

let sshKeygenAvailable = true;

function claudeAvailable(): boolean {
  try {
    execFileSync('claude', ['--version'], { stdio: 'ignore' });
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

function pathReadable(path: string): Promise<boolean> {
  return stat(path)
    .then(() => true)
    .catch(() => false);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let azizHome: string;

beforeAll(async () => {
  try {
    await execFileAsync('ssh-keygen', ['-A']).catch(() => undefined);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') sshKeygenAvailable = false;
  }
});

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-watch-'));
  process.env.AZIZ_HOME = azizHome;
});

afterEach(async () => {
  delete process.env.AZIZ_HOME;
  await rm(azizHome, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  const program = buildProgram();
  await program.parseAsync(args, { from: 'user' });
}

async function createAgent(name: string): Promise<boolean> {
  if (!sshKeygenAvailable) {
    console.warn('SKIP: ssh-keygen not on PATH');
    return false;
  }
  await run([
    'agent',
    'create',
    name,
    '--role',
    'senior-engineer',
    '--first-name',
    'Leo',
    '--email',
    `${name}@example.com`,
  ]);
  return true;
}

/** Events of one type in watch's OWN journal, oldest first. */
async function watchEvents(type: string): Promise<
  {
    ts: string;
    data: Record<string, unknown>;
  }[]
> {
  const journal = await watchJournal(azizHome);
  return journal.read({ type });
}

describe('acquireWatchPidfile', () => {
  // `releaseWatchPidfile(azizHome)` a disparu : relâcher un verrou exige
  // désormais le JETON de la prise, que seul le preneur détient. Les deux
  // premiers cas écrivent un ENTIER NU, c'est-à-dire l'ancien format : ils
  // valent maintenant aussi comme preuve que la tolérance de lecture marche.

  it('refuse un second watch tant que le premier est vivant (ancien format)', async () => {
    const pidPath = watchPidPath(azizHome);
    await writeFile(pidPath, `${String(process.pid)}\n`, { mode: 0o600 });

    await expect(acquireWatchPidfile(azizHome)).rejects.toThrow(/deja actif/);

    await rm(pidPath, { force: true });
  });

  it('prend le pidfile une fois le precedent mort (ancien format, pid perime)', async () => {
    const pidPath = watchPidPath(azizHome);
    // Un pid indubitablement mort : lancé, attendu, puis réutilisé tel quel.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)']);
    const deadPid = await new Promise<number>((resolve) => {
      dead.on('close', () => resolve(dead.pid ?? 0));
    });
    await writeFile(pidPath, `${String(deadPid)}\n`, { mode: 0o600 });

    const lock = await acquireWatchPidfile(azizHome);
    expect((await readLock(pidPath))?.record.pid).toBe(process.pid);
    // Et ce qui est écrit est le NOUVEAU format, jamais l'entier nu relu.
    expect((await readLock(pidPath))?.legacy).toBe(false);

    await lock.release();
    expect(await pathReadable(pidPath)).toBe(false);
  });

  it('une seconde prise sur un pidfile vivant echoue pendant que la premiere tient (M12)', async () => {
    // `process.pid` est vivant de façon prouvable (c'est NOUS), donc la seconde
    // tentative ne doit jamais atteindre le chemin de réclamation.
    const first = await acquireWatchPidfile(azizHome);

    await expect(acquireWatchPidfile(azizHome)).rejects.toThrow(/deja actif/);

    // Le verrou du premier détenteur est intact après le refus du second.
    expect((await readLock(watchPidPath(azizHome)))?.record.token).toBe(first.token);

    await first.release();
  });

  it('echoue en ELOOP et laisse le fichier vise intact (M15)', async () => {
    const decoy = join(azizHome, 'decoy.txt');
    await writeFile(decoy, 'original\n');
    await symlink(decoy, watchPidPath(azizHome));

    await expect(acquireWatchPidfile(azizHome)).rejects.toMatchObject({ code: 'ELOOP' });

    expect(await readFile(decoy, 'utf8')).toBe('original\n');
  });
});

describe('lock.legacy_format', () => {
  it("journalise UNE fois un host.pid encore ecrit a l'ancien format (entier nu)", async () => {
    if (!(await createAgent('vieuxverrou'))) return;
    const paths = agentPaths(azizHome, 'vieuxverrou');
    // Exactement ce qu'une version precedente laissait sur le disque : un
    // entier nu, celui d'un process bien vivant (nous).
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });

    await checkAgent(azizHome, 'vieuxverrou');
    await checkAgent(azizHome, 'vieuxverrou');

    const events = await watchEvents('lock.legacy_format');
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ path: paths.hostPid, pid: process.pid });
  });

  it('ne journalise rien pour un verrou au format courant', async () => {
    if (!(await createAgent('verroufrais'))) return;
    const paths = agentPaths(azizHome, 'verroufrais');
    await writeLock(paths.hostPid, process.pid);

    await checkAgent(azizHome, 'verroufrais');

    expect(await watchEvents('lock.legacy_format')).toEqual([]);
  });
});

describe('checkAgent: redeploy on death', () => {
  it.skipIf(!claudeAvailable())(
    'redeploys a real agent-host that really died (SIGKILL), through the exact deploy --local path',
    async () => {
      if (!(await createAgent('watchdead'))) return;
      const paths = agentPaths(azizHome, 'watchdead');

      // Spawned with a pipe stdin (kept open, unlike `deploy`'s /dev/null) so
      // it stays up long enough for this test to kill it deliberately.
      const host = spawn(process.execPath, [resolveAgentHostEntry()], {
        env: { ...process.env, AZIZ_AGENT_DIR: paths.root },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      try {
        // Attendre `host.started` DANS LE JOURNAL, pas l'apparition du
        // pidfile. Depuis `locks.ts`, `host.pid` est écrit au tout premier
        // instant du processus (`claimHostPidFile`) : sa présence dit « le
        // processus existe », plus « il a fini de démarrer ». La distinction
        // n'est pas cosmétique ici — tuer l'hôte avant qu'il ait journalisé
        // son démarrage, c'est comparer un « avant » qui n'existe pas au
        // « après » du redéploiement. (Sous `aziz deploy`, `host.pid` n'a
        // JAMAIS voulu dire « démarré » : le parent l'écrit avant que l'enfant
        // n'ait exécuté une ligne.)
        const started = await waitFor(
          () =>
            readFile(paths.journal, 'utf8').then(
              (raw) => raw.includes('"host.started"'),
              () => false,
            ),
          30_000,
        );
        expect(started).toBe(true);
        const oldPid = (await readLock(paths.hostPid))?.record.pid;
        expect(oldPid).toBe(host.pid);

        // A real crash: SIGKILL leaves the pidfile behind (no clean shutdown).
        host.kill('SIGKILL');
        const dead = await waitFor(() => Promise.resolve(!processAlive(oldPid ?? 0)), 15_000);
        expect(dead).toBe(true);
        expect(await pathReadable(paths.hostPid)).toBe(true); // stale, not cleaned up

        const result = await checkAgent(azizHome, 'watchdead');
        expect(result.action).toBe('redeployed');
        // `deployLocal`'s stdin is /dev/null (deploy.ts, unlike this test's
        // own pipe-stdin spawn above), so the freshly redeployed host reads
        // EOF and shuts down almost immediately -- often before any poll
        // loop could observe its pidfile mid-flight. The pid it spawned
        // with is exactly what `checkAgent` reports, straight from
        // `deployLocal`'s return value; asserting on that (and on the
        // journals below) avoids racing a process that may already be gone.
        expect(result.detail).toBeDefined();
        const newPid = Number.parseInt(result.detail!.replace('pid ', ''), 10);
        expect(newPid).not.toBe(oldPid);

        // The restart is journalled in WATCH's own journal (never the
        // agent's, which the live host owns as sole writer).
        const restarted = await watchEvents('watch.restarted');
        expect(restarted).toHaveLength(1);
        expect(restarted[0]!.data).toMatchObject({ agent: 'watchdead', pid: newPid });

        // The redeploy went through `deployLocal` -- the exact `aziz deploy
        // --local` path -- which really did start a second host: a second
        // `host.started` shows up in the agent's OWN journal. `deployLocal`
        // only spawns and returns (detached, unref'd), so this polls for the
        // new host to actually reach that point rather than racing it. Read
        // as raw text (not through `FileEventJournal`, which a concurrently
        // writing process must never share) to stay a pure observer.
        const redeployed = await waitFor(async () => {
          const raw = await readFile(paths.journal, 'utf8').catch(() => '');
          return (raw.match(/"host\.started"/g) ?? []).length >= 2;
        }, 30_000);
        expect(redeployed).toBe(true);

        // Cleanup: best-effort, the redeployed host is likely already gone.
        if (processAlive(newPid)) process.kill(newPid, 'SIGKILL');
      } finally {
        if (host.pid !== undefined && processAlive(host.pid)) host.kill('SIGKILL');
      }
    },
    120_000,
  );

  it('reports redeploy-failed (never throws) for an agent with no agent.yaml', async () => {
    const result = await checkAgent(azizHome, 'ghost');
    expect(result.action).toBe('redeploy-failed');
    expect(result.detail).toMatch(/introuvable/);
  });
});

describe("watch's own journal", () => {
  it('writes to watch-audit.ndjson under a 0600 key of its own, never the agent journal', async () => {
    if (!(await createAgent('watchown'))) return;
    const paths = agentPaths(azizHome, 'watchown');
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });

    const farFuture = Date.now() + 20 * 60 * 1000;
    expect((await checkAgent(azizHome, 'watchown', farFuture)).action).toBe('unhealthy');

    const events = await watchEvents('watch.unhealthy');
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ agent: 'watchown' });

    const keyStat = await stat(join(azizHome, WATCH_HMAC_KEY_FILE));
    expect(keyStat.mode & 0o777).toBe(0o600);

    // The agent's journal was NOT touched: it has exactly one legitimate
    // writer, its own agent-host.
    expect(await readFile(paths.journal, 'utf8').catch(() => '')).not.toContain('watch.');
  });

  it('journals watch.started at boot, so the audit file exists before any incident', async () => {
    const created = await createAgent('watchstart');

    await journalWatchStarted(azizHome, 15_000);

    expect(await pathReadable(join(azizHome, 'watch-audit.ndjson'))).toBe(true);
    const events = await watchEvents('watch.started');
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({
      agent: 'watch',
      intervalMs: 15_000,
      agents: created ? ['watchstart'] : [],
    });
  });
});

describe('checkAgent: health signal', () => {
  it('journals watch.unhealthy exactly once across repeated stale ticks (no spam)', async () => {
    if (!(await createAgent('watchhealth'))) return;
    const paths = agentPaths(azizHome, 'watchhealth');

    // A real, alive pid (this test process itself) stands in for a live host
    // -- the same trick `aziz status`'s own test suite uses. No journal, no
    // heartbeat file yet: both read as "stale" (no evidence of activity).
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });

    const farFuture = Date.now() + 20 * 60 * 1000;

    const first = await checkAgent(azizHome, 'watchhealth', farFuture);
    expect(first.action).toBe('unhealthy');

    const second = await checkAgent(azizHome, 'watchhealth', farFuture);
    expect(second.action).toBe('unhealthy');

    expect(await watchEvents('watch.unhealthy')).toHaveLength(1);
  });

  it('reports "ok" once the agent journal has a recent event', async () => {
    if (!(await createAgent('watchok'))) return;
    const paths = agentPaths(azizHome, 'watchok');
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });

    // Written as the agent-host would write it: a plain NDJSON line with a
    // fresh `ts`. watch only reads this file (never appends to it).
    await writeFile(
      paths.journal,
      `${JSON.stringify({ seq: 1, ts: new Date().toISOString(), agent: 'watchok', type: 'session.started', data: {} })}\n`,
      { mode: 0o600 },
    );

    const result = await checkAgent(azizHome, 'watchok');
    expect(result.action).toBe('ok');
  });
});

describe('backoff per agent', () => {
  it('follows the 15s / 30s / 60s / 120s ladder, doubling up to a 10 min cap', () => {
    expect(backoffDelayMs(1)).toBe(15_000);
    expect(backoffDelayMs(2)).toBe(30_000);
    expect(backoffDelayMs(3)).toBe(60_000);
    expect(backoffDelayMs(4)).toBe(120_000);
    expect(backoffDelayMs(5)).toBe(240_000);
    expect(backoffDelayMs(6)).toBe(480_000);
    expect(backoffDelayMs(7)).toBe(600_000);
    expect(backoffDelayMs(20)).toBe(600_000);
  });

  /**
   * A real agent whose `agent.yaml` is corrupt: every restart attempt goes
   * through the real `deployLocal`, which really fails to parse it. The
   * assertion is on the timestamps watch really wrote in
   * `watch-audit.ndjson` -- 41 ticks of the real 15s tick period, replayed
   * back-to-back through `checkAgent`'s own `now` parameter (the same
   * parameter the resident loop passes).
   */
  it('lengthens the interval between real restart attempts (watch-audit.ndjson timestamps)', async () => {
    if (!(await createAgent('watchloop'))) return;
    const paths = agentPaths(azizHome, 'watchloop');
    await writeFile(paths.agentYaml, 'name: [this is not: valid agent yaml\n', { mode: 0o600 });

    const tickMs = 15_000;
    const t0 = Date.now();
    const actions: string[] = [];
    for (let i = 0; i <= 40; i += 1) {
      actions.push((await checkAgent(azizHome, 'watchloop', t0 + i * tickMs)).action);
    }

    // Every attempt really failed (no spawn happened: the config is invalid).
    expect(actions.filter((a) => a === 'redeploy-failed').length).toBeGreaterThanOrEqual(5);
    expect(actions).toContain('backoff');

    const failures = await watchEvents('watch.restart.failed');
    const offsets = failures.map((event) => new Date(event.ts).getTime() - t0);
    // 0s, then +15s, +30s, +60s, +120s, +240s: the ladder, observed.
    expect(offsets.slice(0, 6)).toEqual([0, 15_000, 45_000, 105_000, 225_000, 465_000]);
    for (const event of failures) {
      expect(event.data).toMatchObject({ agent: 'watchloop', reason: 'deploy-error' });
      expect(event.data['backoffMs'] as number).toBeLessThanOrEqual(600_000);
    }
  }, 60_000);
});

describe('stopped.marker: aziz stop primes watch, deploy clears it', () => {
  it('leaves an agent alone once `aziz stop` marked it as intentionally stopped', async () => {
    if (!(await createAgent('watchstop'))) return;
    const paths = agentPaths(azizHome, 'watchstop');

    await run(['stop', 'watchstop']);
    expect(await pathReadable(paths.stoppedMarker)).toBe(true);

    const result = await checkAgent(azizHome, 'watchstop');
    expect(result.action).toBe('stopped');
    // Nothing was started: no pidfile, no deploy record.
    expect(await pathReadable(paths.hostPid)).toBe(false);
    expect(await pathReadable(paths.deployJson)).toBe(false);

    const stopped = await watchEvents('watch.stopped');
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.data).toMatchObject({ agent: 'watchstop', reason: 'stopped.marker' });
  });

  it('resumes supervision after a real deploy removes the marker', async () => {
    if (!(await createAgent('watchresume'))) return;
    const paths = agentPaths(azizHome, 'watchresume');

    await run(['stop', 'watchresume']);
    expect(await pathReadable(paths.stoppedMarker)).toBe(true);
    expect((await checkAgent(azizHome, 'watchresume')).action).toBe('stopped');

    // The real `aziz deploy --local` code path.
    const { pid } = await deployLocal(azizHome, 'watchresume');
    expect(await pathReadable(paths.stoppedMarker)).toBe(false);
    if (pid !== undefined && processAlive(pid)) process.kill(pid, 'SIGKILL');
    await waitFor(() => Promise.resolve(pid === undefined || !processAlive(pid)), 15_000);

    // Back under supervision: a live-but-silent host is reported unhealthy
    // (this process's own pid stands in for it), not skipped as "stopped".
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    const result = await checkAgent(azizHome, 'watchresume', Date.now() + 20 * 60 * 1000);
    expect(result.action).toBe('unhealthy');
  }, 60_000);
});

/** Events of one type in the alerts journal, oldest first. */
async function alertEvents(
  type = 'alert.emitted',
): Promise<{ ts: string; data: Record<string, unknown> }[]> {
  const hmacKey = await readFile(join(azizHome, 'alerts-hmac.key'), 'utf8').then((hex) =>
    Buffer.from(hex.trim(), 'hex'),
  );
  const journal = FileEventJournal.create({ filePath: alertsJournalPath(azizHome), hmacKey });
  return journal.read({ type });
}

describe('runWatchTick: alert sources (phase 8)', () => {
  it('detects task.circuit_opened / budget.exceeded / agent.suspended written by a real agent journal, and never re-alerts on the same event', async () => {
    if (!(await createAgent('watchalerts'))) return;
    const paths = agentPaths(azizHome, 'watchalerts');
    // Deploy would spawn a real host; this agent only needs a vault + journal
    // to exist -- writing directly the way a real host would, exactly the
    // pattern `cost-backfill.test.ts` / `journal-rotate.test.ts` use.
    const vault = await loadAgentVault(paths);
    const hmacKey = await ensureJournalHmacKey(vault);
    const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });

    await journal.append({
      ts: '2026-01-01T00:00:00.000Z',
      agent: 'watchalerts',
      type: 'task.circuit_opened',
      data: { taskId: 'T1', failures: 3, lastError: 'boom' },
    });
    await journal.append({
      ts: '2026-01-01T00:00:01.000Z',
      agent: 'watchalerts',
      type: 'budget.exceeded',
      data: { kind: 'turn', window: 'day', capUsd: 10, spentUsd: 12 },
    });
    await journal.append({
      ts: '2026-01-01T00:00:02.000Z',
      agent: 'watchalerts',
      type: 'agent.suspended',
      data: { window: 'session_5h', resumeAt: '2026-01-01T05:00:00.000Z' },
    });

    // A live-but-arbitrary pid (this test process itself, same trick the
    // "unhealthy" tests above use) so `checkAgent` sees the host as alive
    // and never attempts a real redeploy -- this test is only about the
    // journal-tailing alert source.
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });

    await runWatchTick(azizHome, Date.now());

    // Only the three source events matter here -- `checkAgent`'s OWN health
    // check may also fire `watch.unhealthy` on this same tick (the fake pid
    // is alive but the journal/heartbeat look stale), which is irrelevant
    // noise for this test, so assertions are scoped by `kind`, never on the
    // journal's total length.
    const byKind = async (kind: string): Promise<number> =>
      (await alertEvents()).filter((e) => e.data['kind'] === kind).length;

    expect(await byKind('task.circuit_opened')).toBe(1);
    expect(await byKind('budget.exceeded')).toBe(1);
    expect(await byKind('agent.suspended')).toBe(1);

    const circuit = (await alertEvents()).find((e) => e.data['kind'] === 'task.circuit_opened');
    expect(circuit!.data).toMatchObject({ agent: 'watchalerts', severity: 'warn' });
    const suspended = (await alertEvents()).find((e) => e.data['kind'] === 'agent.suspended');
    expect(suspended!.data['detail'] as string).toContain('05:00');

    // A second tick must not re-alert on the same three events: the cursor
    // advanced past them.
    await runWatchTick(azizHome, Date.now() + 1000);
    expect(await byKind('task.circuit_opened')).toBe(1);
    expect(await byKind('budget.exceeded')).toBe(1);
    expect(await byKind('agent.suspended')).toBe(1);

    // A fourth, NEW event on the next tick is picked up on top of the cursor.
    await journal.append({
      ts: '2026-01-01T00:00:03.000Z',
      agent: 'watchalerts',
      type: 'agent.resumed',
      data: { suspendedForMs: 1000 },
    });
    await runWatchTick(azizHome, Date.now() + 2000);
    expect(await byKind('agent.resumed')).toBe(1);
  });
});

describe('watch.restart.failed: the flapping window (lot « P2/P3 » §1)', () => {
  it('prunes to the 30-minute window and counts what remains', () => {
    const now = 1_000_000_000_000;
    const timestamps = [
      now - 40 * 60_000, // outside
      now - 31 * 60_000, // outside
      now - 29 * 60_000, // inside
      now - 60_000, // inside
    ];
    expect(pruneRestartFailures(timestamps, now)).toBe(2);
    // Pruned IN PLACE: the state object the supervisor holds must not grow
    // forever on an agent that has been flapping for a week.
    expect(timestamps).toEqual([now - 29 * 60_000, now - 60_000]);
  });

  /**
   * The exact shape the consecutive-failure rule cannot see: an agent that
   * fails, comes back, holds for more than ten uninterrupted minutes (which
   * RESETS `failures`), then fails again — three times inside half an hour.
   * `failures` never reaches 2, so before this the fleet flapped in silence.
   *
   * Everything here is real: a real agent whose `agent.yaml` is really
   * corrupt, so every restart attempt really goes through `deployLocal` and
   * really fails; a real `alerts.ndjson` read back through a real
   * `FileEventJournal`. Only the clock is supplied, through `checkAgent`'s own
   * `now` parameter — the same one the resident tick loop passes.
   */
  it('raises ONE critical alert after 3 non-consecutive failures inside 30 minutes', async () => {
    if (!(await createAgent('watchflap'))) return;
    const paths = agentPaths(azizHome, 'watchflap');
    await writeFile(paths.agentYaml, 'name: [this is not: valid agent yaml\n', { mode: 0o600 });

    const minute = 60_000;
    const t0 = Date.now();
    const dead = async (): Promise<void> => {
      await rm(paths.hostPid, { force: true });
    };
    // A live-but-arbitrary pid (this test process itself) is what "the host
    // came back" looks like to `isHostAlive`.
    const alive = async (): Promise<void> => {
      await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    };

    // The alerts journal does not exist until something is actually alerted,
    // so "no alert yet" is the ABSENCE of the file, not an empty one. And a
    // pidfile pointing at a process that writes no journal is legitimately
    // `watch.unhealthy` — a real alert, from a different source, that this
    // test must not count as its own.
    const restartAlerts = async (): Promise<Record<string, unknown>[]> =>
      alertEvents().then(
        (events) => events.map((e) => e.data).filter((d) => d['kind'] === 'watch.restart.failed'),
        () => [],
      );

    await dead();
    expect((await checkAgent(azizHome, 'watchflap', t0)).action).toBe('redeploy-failed');
    // No alert yet: one failed restart is normal operational noise.
    expect(await restartAlerts()).toHaveLength(0);

    await alive();
    await checkAgent(azizHome, 'watchflap', t0 + 1 * minute);
    // Eleven uninterrupted minutes alive resets the consecutive counter.
    await checkAgent(azizHome, 'watchflap', t0 + 12 * minute);

    await dead();
    expect((await checkAgent(azizHome, 'watchflap', t0 + 13 * minute)).action).toBe(
      'redeploy-failed',
    );
    expect(await restartAlerts()).toHaveLength(0);

    await alive();
    await checkAgent(azizHome, 'watchflap', t0 + 14 * minute);
    await checkAgent(azizHome, 'watchflap', t0 + 25 * minute);

    await dead();
    expect((await checkAgent(azizHome, 'watchflap', t0 + 26 * minute)).action).toBe(
      'redeploy-failed',
    );

    const alerts = await restartAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: 'critical',
      kind: 'watch.restart.failed',
      agent: 'watchflap',
      dedupeKey: 'watch.restart.failed:watchflap',
    });
    // The detail names the rule that actually fired, not the consecutive one.
    expect(String(alerts[0]!['detail'])).toContain('3 echecs en 30min');
  }, 60_000);
});
