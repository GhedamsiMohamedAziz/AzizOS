/**
 * Supervisor against the REAL Docker daemon and a REAL hash-chained journal.
 * No mock: containers actually die, are actually restarted, and the crash
 * loop is actually exhausted.
 *
 * Backoff constants are shrunk (base 50 ms instead of 1 s) so the five-strike
 * budget can be spent inside a test; the algorithm under test is the same.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import type { AuditEvent } from '@aziz/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AgentContainerManager, MANAGED_LABEL } from './container-manager.js';
import { DockerClient, resolveDockerSocketPath } from './docker-client.js';
import { Supervisor } from './supervisor.js';

const TEST_IMAGE = 'node:24-slim';
const TEST_LABEL = 'aziz.test';
/**
 * Per-file scope. The three real-Docker suites run in parallel; without a
 * per-suite label each `afterAll` would force-remove the OTHER suites' live
 * containers. Everything still carries `aziz.test=1` for a manual sweep.
 */
const SUITE_LABEL = 'aziz.test.suite';
const SUITE = 'supervisor';
const OWN_LABELS: Record<string, string> = { [TEST_LABEL]: '1', [SUITE_LABEL]: SUITE };
const OWN_FILTERS = [`${TEST_LABEL}=1`, `${SUITE_LABEL}=${SUITE}`];
const SOCKET = resolveDockerSocketPath();

if (SOCKET === null) {
  console.warn(
    '[supervisor.test] SKIPPED (loud): no Docker socket found. The real-daemon ' +
      'supervision tests cannot run and no mock is substituted.',
  );
}

const suite = SOCKET === null ? describe.skip : describe;

suite('Supervisor (real daemon, real journal)', () => {
  const docker = new DockerClient({ socketPath: SOCKET ?? '/var/run/docker.sock' });
  const manager = new AgentContainerManager(docker);
  const dirs: string[] = [];

  beforeAll(async () => {
    await docker.pullImage(TEST_IMAGE);
  }, 600_000);

  afterAll(async () => {
    const containers = await docker.listContainers({ all: true, labels: OWN_FILTERS });
    for (const container of containers) {
      await docker
        .removeContainer(container.Id, { force: true, volumes: true })
        .catch(() => undefined);
    }
    const volumes = await docker.listVolumes(OWN_FILTERS);
    for (const volume of volumes) {
      await docker.removeVolume(volume.Name, true).catch(() => undefined);
    }
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  }, 120_000);

  async function makeJournal(): Promise<FileEventJournal> {
    const dir = await mkdtemp(join(tmpdir(), 'aziz-test-journal-'));
    dirs.push(dir);
    return FileEventJournal.create({
      filePath: join(dir, 'audit.ndjson'),
      hmacKey: Buffer.from('aziz-test-supervisor-key'),
    });
  }

  /** A supervised agent container whose command is `cmd`. */
  async function makeAgent(cmd: string[]): Promise<{ agent: string; id: string }> {
    const agent = `aziz-test-sup-${Math.random().toString(36).slice(2, 10)}`;
    const id = await manager.createAgentContainer({
      name: agent,
      image: TEST_IMAGE,
      volumeName: `aziz-test-vol-${agent}`,
      cmd,
      labels: { ...OWN_LABELS },
    });
    return { agent, id };
  }

  function makeSupervisor(journal: FileEventJournal, intervalMs = 100): Supervisor {
    return new Supervisor({
      docker,
      journal,
      intervalMs,
      baseBackoffMs: 50,
      windowMs: 10 * 60_000,
      maxRestarts: 5,
      labelFilters: OWN_FILTERS,
    });
  }

  /**
   * Assert that `predicate` STAYS true for `windowMs`, by sampling — the
   * "nothing more happened" counterpart of {@link waitForEvents}. A single
   * fixed sleep followed by one assertion is the shape that made this file
   * flaky under parallel load (docs/build/lessons.md): the sleep was both the
   * only sample and, when the machine stalled, too short for the event that
   * was on its way. Sampling keeps the check honest and lets the window be
   * generous.
   */
  async function expectStable(
    journal: FileEventJournal,
    predicate: (events: AuditEvent[]) => boolean,
    windowMs: number,
    what: string,
  ): Promise<void> {
    const deadline = Date.now() + windowMs;
    for (;;) {
      const events = await journal.read();
      if (!predicate(events)) {
        throw new Error(`${what} stopped holding; saw: ${events.map((e) => e.type).join(', ')}`);
      }
      if (Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Poll the journal until `predicate` holds, or fail after `timeoutMs`. */
  async function waitForEvents(
    journal: FileEventJournal,
    predicate: (events: AuditEvent[]) => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<AuditEvent[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const events = await journal.read();
      if (predicate(events)) return events;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out waiting for ${what}; saw: ${events.map((e) => e.type).join(', ')}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  it('restarts a container that exits on its own and journals the lifecycle', async () => {
    const journal = await makeJournal();
    const { agent, id } = await makeAgent(['sh', '-c', 'sleep 1']);
    await manager.start(id);
    const firstStart = (await docker.inspectContainer(id)).State.StartedAt;

    const supervisor = makeSupervisor(journal);
    supervisor.start();
    try {
      const events = await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.restarted'),
        60_000,
        'container.restarted',
      );
      const types = events.map((e) => e.type);
      expect(types).toContain('container.died');
      expect(types).toContain('container.restarted');
      const restarted = events.find((e) => e.type === 'container.restarted');
      expect(restarted?.agent).toBe(agent);
      expect(restarted?.data['containerId']).toBe(id);
      expect(restarted?.data['attempt']).toBe(1);
      // Real restart: the daemon reports a strictly later start time.
      const restartedAt = (await docker.inspectContainer(id)).State.StartedAt;
      expect(Date.parse(restartedAt)).toBeGreaterThan(Date.parse(firstStart));
      expect(await journal.verify()).toBeNull();
    } finally {
      await supervisor.stop();
      await manager.remove(id);
    }
  }, 180_000);

  it('restarts a container killed by hand', async () => {
    const journal = await makeJournal();
    const { agent, id } = await makeAgent(['sh', '-c', 'sleep 300']);
    await manager.start(id);

    const supervisor = makeSupervisor(journal);
    supervisor.start();
    try {
      await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.started'),
        60_000,
        'container.started',
      );
      await docker.killContainer(id);
      const events = await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.restarted'),
        60_000,
        'container.restarted after manual kill',
      );
      expect(events.find((e) => e.type === 'container.died')?.data['exitCode']).toBe(137);
      expect(await manager.agentState(agent)).toBe('running');
    } finally {
      await supervisor.stop();
      await manager.remove(id);
    }
  }, 180_000);

  it('gives up after 5 restarts in the window and journals crash_looped', async () => {
    const journal = await makeJournal();
    const { id } = await makeAgent(['sh', '-c', 'exit 1']);
    await manager.start(id);

    const supervisor = makeSupervisor(journal, 50);
    supervisor.start();
    try {
      const events = await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.crash_looped'),
        120_000,
        'container.crash_looped',
      );
      const restarts = events.filter((e) => e.type === 'container.restarted');
      expect(restarts).toHaveLength(5);
      expect(restarts.at(-1)?.data['attempt']).toBe(5);
      const looped = events.find((e) => e.type === 'container.crash_looped');
      expect(looped?.data['containerId']).toBe(id);
      expect(supervisor.isCrashLooped(id)).toBe(true);

      // No further attempt: the count stays frozen for a window covering
      // several scans (interval 50 ms), sampled rather than slept through.
      await expectStable(
        journal,
        (all) =>
          all.filter((e) => e.type === 'container.restarted').length === 5 &&
          all.filter((e) => e.type === 'container.crash_looped').length === 1,
        3_000,
        'the restart budget staying spent',
      );
      expect((await docker.inspectContainer(id)).State.Running).toBe(false);
      expect(await journal.verify()).toBeNull();
    } finally {
      await supervisor.stop();
      await manager.remove(id);
    }
  }, 300_000);

  it('never restarts a frozen (paused) container and journals freeze/thaw', async () => {
    const journal = await makeJournal();
    const { agent, id } = await makeAgent(['sh', '-c', 'sleep 300']);
    await manager.start(id);

    const supervisor = makeSupervisor(journal);
    supervisor.start();
    try {
      await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.started'),
        60_000,
        'container.started',
      );
      await manager.freeze(id);
      await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.frozen'),
        60_000,
        'container.frozen',
      );
      expect(await manager.agentState(agent)).toBe('frozen');

      await manager.thaw(id);
      const events = await waitForEvents(
        journal,
        (all) => all.some((e) => e.type === 'container.thawed'),
        60_000,
        'container.thawed',
      );
      expect(events.some((e) => e.type === 'container.restarted')).toBe(false);
      expect(await manager.agentState(agent)).toBe('running');
    } finally {
      await supervisor.stop();
      await manager.remove(id);
    }
  }, 180_000);

  it('stop() leaves no timer and no pending work; reset() clears the terminal state', async () => {
    const journal = await makeJournal();
    const supervisor = makeSupervisor(journal, 20);
    supervisor.start();
    supervisor.start(); // idempotent
    // Long enough for several 20 ms scans even on a loaded machine.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await supervisor.stop();
    await supervisor.stop(); // idempotent
    const before = (await journal.read()).length;
    await expectStable(
      journal,
      (all) => all.length === before,
      2_000,
      'a stopped supervisor journalling nothing more',
    );

    supervisor.reset('nonexistent');
    expect(supervisor.isCrashLooped('nonexistent')).toBe(false);
  }, 60_000);

  it('forgets containers that disappear between scans', async () => {
    const journal = await makeJournal();
    const { id } = await makeAgent(['sh', '-c', 'sleep 300']);
    await manager.start(id);
    const supervisor = makeSupervisor(journal, 60_000);
    await supervisor.tick();
    expect((await journal.read()).some((e) => e.type === 'container.started')).toBe(true);

    await manager.remove(id);
    await supervisor.tick(); // must not throw on the vanished container
    expect(supervisor.isCrashLooped(id)).toBe(false);
    const managed = await docker.listContainers({
      all: true,
      labels: [`${MANAGED_LABEL}=1`, ...OWN_FILTERS],
    });
    expect(managed.map((c) => c.Id)).not.toContain(id);
  }, 120_000);
});
