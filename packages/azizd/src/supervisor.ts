/**
 * Container supervision loop (phase 2, lot B — plan decision 5, rev. 2 §8).
 *
 * azizd is the ONLY supervisor: agent containers carry `RestartPolicy: no`,
 * so nothing races this loop. Every scan of the `aziz.managed=1` containers
 * turns state transitions into audit events and restarts what died, with an
 * exponential backoff (1 s, 2 s, 4 s, ...). More than `maxRestarts` restarts
 * inside a 10-minute window ends in the terminal `crash_looped` state: the
 * container is left alone until a human acts. No restart storm, ever.
 *
 * A paused container is `frozen` on purpose (`aziz freeze`) and is never
 * restarted or touched.
 */

import { createOplog, type EventJournal } from '@aziz/core';

import type { DockerClient } from './docker-client.js';
import { AGENT_LABEL, MANAGED_LABEL } from './container-manager.js';

export type SupervisorEventType =
  | 'container.started'
  | 'container.died'
  | 'container.restarted'
  | 'container.crash_looped'
  | 'container.frozen'
  | 'container.thawed';

export interface SupervisorOptions {
  docker: DockerClient;
  journal: EventJournal;
  /** Scan interval, ms (default 15 s). */
  intervalMs?: number;
  /** First backoff delay, doubled per attempt (default 1 s). */
  baseBackoffMs?: number;
  /** Restarts allowed inside `windowMs` before `crash_looped` (default 5). */
  maxRestarts?: number;
  /** Rolling window for the restart budget, ms (default 10 min). */
  windowMs?: number;
  /** Extra label filters, e.g. `['aziz.test=1']` to scope a test run. */
  labelFilters?: string[];
}

/** Per-container supervision bookkeeping. */
interface Tracked {
  agent: string;
  /** Timestamps (ms) of restarts we issued, pruned to `windowMs`. */
  attempts: number[];
  /** Earliest time we may restart again. */
  nextAttemptAt: number;
  /** True once the restart budget is spent: no further attempt is made. */
  crashLooped: boolean;
  /** True while the current death has already been journalled. */
  deathReported: boolean;
  /** Last state we journalled a transition for. */
  lastState: 'running' | 'paused' | 'down' | 'unseen';
}

export class Supervisor {
  private readonly docker: DockerClient;
  private readonly journal: EventJournal;
  private readonly intervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxRestarts: number;
  private readonly windowMs: number;
  private readonly labelFilters: string[];

  private readonly tracked = new Map<string, Tracked>();
  /** Containers a human (via the admin API) stopped on purpose: never restarted. */
  private readonly ignored = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> = Promise.resolve();
  private stopped = true;

  constructor(options: SupervisorOptions) {
    this.docker = options.docker;
    this.journal = options.journal;
    this.intervalMs = options.intervalMs ?? 15_000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxRestarts = options.maxRestarts ?? 5;
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.labelFilters = options.labelFilters ?? [];
  }

  /** Start the periodic scan. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  /** Stop the loop and wait for the in-flight scan. Leaves no pending timer. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
  }

  /** True once a container has spent its restart budget. */
  isCrashLooped(containerId: string): boolean {
    return this.tracked.get(containerId)?.crashLooped ?? false;
  }

  /**
   * Mark a container as intentionally stopped (an admin `stop`): it is left
   * alone until {@link reset}. Without this the supervisor would race the
   * stop and restart the container it is being shut down — doing exactly its
   * job, at exactly the wrong moment.
   */
  ignore(containerId: string): void {
    this.ignored.add(containerId);
  }

  /** Clear the terminal/ignored state after a human intervention. */
  reset(containerId: string): void {
    this.tracked.delete(containerId);
    this.ignored.delete(containerId);
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      this.inFlight = this.tickSafe().then(() => {
        if (!this.stopped) this.schedule();
      });
    }, this.intervalMs);
    // Never hold the process open on our account.
    this.timer.unref();
  }

  private async tickSafe(): Promise<void> {
    try {
      await this.tick();
    } catch (error) {
      // A transient daemon hiccup must not kill the loop.
      createOplog('azizd').warn('supervisor scan failed', { error });
    }
  }

  /** One scan. Public so tests (and the admin API) can drive it deterministically. */
  async tick(): Promise<void> {
    const containers = await this.docker.listContainers({
      all: true,
      labels: [`${MANAGED_LABEL}=1`, ...this.labelFilters],
    });
    const seen = new Set<string>();
    for (const container of containers) {
      seen.add(container.Id);
      if (this.ignored.has(container.Id)) continue;
      await this.reconcile(container.Id, container.Labels[AGENT_LABEL] ?? 'azizd');
    }
    for (const id of [...this.tracked.keys()]) {
      if (!seen.has(id)) this.tracked.delete(id);
    }
    for (const id of [...this.ignored]) {
      if (!seen.has(id)) this.ignored.delete(id);
    }
  }

  private async reconcile(id: string, agent: string): Promise<void> {
    const inspect = await this.docker.inspectContainer(id);
    const state = inspect.State;
    let entry = this.tracked.get(id);
    if (entry === undefined) {
      entry = {
        agent,
        attempts: [],
        nextAttemptAt: 0,
        crashLooped: false,
        deathReported: false,
        lastState: 'unseen',
      };
      this.tracked.set(id, entry);
    }

    if (state.Paused) {
      if (entry.lastState !== 'paused') {
        await this.record('container.frozen', agent, id, {});
        entry.lastState = 'paused';
      }
      return;
    }

    if (state.Running || state.Restarting) {
      if (entry.lastState === 'paused') {
        await this.record('container.thawed', agent, id, {});
      } else if (entry.lastState !== 'running') {
        await this.record('container.started', agent, id, { startedAt: state.StartedAt });
      }
      entry.lastState = 'running';
      entry.deathReported = false;
      return;
    }

    // Not running, not paused: created, exited or dead.
    if (state.Status === 'created') {
      entry.lastState = 'down';
      return;
    }

    if (!entry.deathReported) {
      await this.record('container.died', agent, id, {
        exitCode: state.ExitCode,
        finishedAt: state.FinishedAt,
      });
      entry.deathReported = true;
      entry.lastState = 'down';
      entry.nextAttemptAt = Date.now() + this.backoffFor(entry);
    }

    if (entry.crashLooped) return;

    const now = Date.now();
    if (now < entry.nextAttemptAt) return;

    entry.attempts = entry.attempts.filter((at) => now - at < this.windowMs);
    if (entry.attempts.length >= this.maxRestarts) {
      entry.crashLooped = true;
      await this.record('container.crash_looped', agent, id, {
        attempts: entry.attempts.length,
        windowMs: this.windowMs,
      });
      return;
    }

    entry.attempts.push(now);
    await this.docker.startContainer(id);
    entry.deathReported = false;
    entry.lastState = 'running';
    await this.record('container.restarted', agent, id, { attempt: entry.attempts.length });
  }

  /** Exponential backoff on the attempts already spent in the window. */
  private backoffFor(entry: Tracked): number {
    const now = Date.now();
    const spent = entry.attempts.filter((at) => now - at < this.windowMs).length;
    return this.baseBackoffMs * 2 ** spent;
  }

  private async record(
    type: SupervisorEventType,
    agent: string,
    containerId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.journal.append({
      ts: new Date().toISOString(),
      agent,
      type,
      data: { containerId, ...data },
    });
  }
}
