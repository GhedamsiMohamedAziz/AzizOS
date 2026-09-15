import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileEventJournal } from '@aziz/core';
import type { ApprovalRequest } from '@aziz/core';

import { HostApprovalGate } from './approval-gate.js';

let dir: string;
let journalPath: string;
let journal: FileEventJournal;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-approval-'));
  journalPath = join(dir, 'audit.ndjson');
  journal = FileEventJournal.create({ filePath: journalPath, hmacKey: randomBytes(32) });
});

const gates: HostApprovalGate[] = [];

afterEach(async () => {
  // Settle pending requests before removing the tmpdir, so a late expiry
  // timer never writes into a journal whose directory is already gone.
  for (const g of gates.splice(0)) g.dispose();
  await rm(dir, { recursive: true, force: true });
});

const BASE = {
  agent: 'leo',
  tool: 'Bash',
  input: { command: 'rm -rf build', token: 'xoxb-not-a-real-token-value' },
  reason: 'policy rule "Bash" = ask',
  timeoutMs: 200,
} satisfies Omit<ApprovalRequest, 'id' | 'requestedAt'>;

function gate(options: {
  notify?: (request: ApprovalRequest) => Promise<void>;
  defaultTimeoutMs?: number;
}) {
  const seen: ApprovalRequest[] = [];
  const instance = new HostApprovalGate({
    journal,
    agent: 'leo',
    notify:
      options.notify ??
      ((request) => {
        seen.push(request);
        return Promise.resolve();
      }),
    defaultTimeoutMs: options.defaultTimeoutMs ?? 200,
  });
  gates.push(instance);
  return { gate: instance, seen };
}

async function types(): Promise<string[]> {
  const events = await journal.read();
  return events.map((event) => event.type);
}

/**
 * Wait until `notify` has been called (request journaled + delivered).
 * Polling instead of a fixed sleep: under a parallel test run, the fsync of
 * `approval.requested` can take well over 10 ms.
 */
async function waitForNotify(seen: ApprovalRequest[], deadlineMs = 5_000): Promise<void> {
  const start = Date.now();
  while (seen.length === 0) {
    if (Date.now() - start > deadlineMs) throw new Error('notify was never called');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** BASE with a timeout wide enough that expiry can never race the test body. */
const NO_EXPIRY = { ...BASE, timeoutMs: 30_000 };

describe('HostApprovalGate (real FileEventJournal, real timers)', () => {
  it('journals the request, notifies, and resolves on an authorized approval', async () => {
    const { gate: g, seen } = gate({});
    const pending = g.request(NO_EXPIRY);

    await waitForNotify(seen);
    expect(seen).toHaveLength(1);
    const id = seen[0]?.id ?? '';
    expect(id).not.toBe('');
    expect(seen[0]?.requestedAt).toMatch(/^\d{4}-/);

    const stillPending = await g.pending();
    expect(stillPending.map((request) => request.id)).toEqual([id]);

    expect(await g.resolve(id, true, 'U-human', true)).toBe(true);
    const settled = await pending;
    expect(settled).toMatchObject({ status: 'approved', by: 'U-human' });
    expect(settled.at).toMatch(/^\d{4}-/);
    expect(await g.pending()).toEqual([]);
    expect(await types()).toEqual(['approval.requested', 'approval.granted']);
  });

  it('records a denial', async () => {
    const { gate: g, seen } = gate({});
    const pending = g.request(NO_EXPIRY);
    await waitForNotify(seen);

    await g.resolve(seen[0]?.id ?? '', false, 'U-human', true);
    const outcome = await pending;
    expect(outcome.status).toBe('denied');
    expect(outcome).toMatchObject({ by: 'U-human' });
    expect(await types()).toEqual(['approval.requested', 'approval.denied']);
  });

  it('expires to a real deny after the real timeout', async () => {
    const { gate: g } = gate({});
    const started = Date.now();
    const outcome = await g.request({ ...BASE, timeoutMs: 200 });

    expect(outcome.status).toBe('expired');
    expect(outcome.at).toMatch(/^\d{4}-/);
    expect(Object.keys(outcome).sort()).toEqual(['at', 'status']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(await types()).toEqual(['approval.requested', 'approval.expired']);
    expect(await g.pending()).toEqual([]);
  });

  it('falls back to defaultTimeoutMs when the caller passes none', async () => {
    const { gate: g, seen } = gate({ defaultTimeoutMs: 150 });
    const outcome = await g.request({ ...BASE, timeoutMs: 0 });

    expect(seen[0]?.timeoutMs).toBe(150);
    expect(outcome.status).toBe('expired');
  });

  it('ignores an unauthorized click, journals it, and leaves the request pending', async () => {
    const { gate: g, seen } = gate({});
    const pending = g.request(NO_EXPIRY);
    await waitForNotify(seen);
    const id = seen[0]?.id ?? '';

    expect(await g.resolve(id, true, 'U-intruder', false)).toBe(false);
    expect((await g.pending()).map((request) => request.id)).toEqual([id]);
    expect(await types()).toEqual(['approval.requested', 'approval.unauthorized_click']);

    // The legitimate answer still lands.
    expect(await g.resolve(id, true, 'U-human', true)).toBe(true);
    expect((await pending).status).toBe('approved');

    const events = await journal.read({ type: 'approval.unauthorized_click' });
    expect(events[0]?.data).toMatchObject({ by: 'U-intruder', approved: true });
  });

  it('returns false when resolving an unknown or already-settled id', async () => {
    const { gate: g, seen } = gate({});
    const pending = g.request(NO_EXPIRY);
    await waitForNotify(seen);
    const id = seen[0]?.id ?? '';

    expect(await g.resolve('no-such-id', true, 'U-human', true)).toBe(false);
    await g.resolve(id, true, 'U-human', true);
    await pending;
    expect(await g.resolve(id, false, 'U-human', true)).toBe(false);
  });

  it('fails closed when the notification cannot be delivered', async () => {
    const { gate: g } = gate({
      notify: () => Promise.reject(new Error('slack post failed')),
    });
    const outcome = await g.request({ ...BASE, timeoutMs: 5000 });

    expect(outcome).toMatchObject({ status: 'denied', by: 'system' });
    expect(await types()).toEqual(['approval.requested', 'approval.notify_failed']);
    expect(await g.pending()).toEqual([]);
  });

  /**
   * The journal records the COMMAND but never a SECRET (lot « P2/P3 » §2).
   *
   * The earlier contract was "no input value, ever", on the argument that the
   * audit journal must not become a secret sink. That was right about secrets
   * and wrong about usefulness: the resulting approvals history said `Bash`
   * and nothing else. So a bounded, redacted preview travels now — and this
   * test is what keeps the "no secret" half honest.
   */
  it('journals a redacted command preview, and still never a secret value', async () => {
    const { gate: g, seen } = gate({});
    const pending = g.request(NO_EXPIRY);
    await waitForNotify(seen);
    await g.resolve(seen[0]?.id ?? '', true, 'U-human', true);
    await pending;

    const raw = await readFile(journalPath, 'utf8');
    // The secret NEVER reaches the file, in any form.
    expect(raw).not.toContain('xoxb-');
    // The command does, because that is what a human is asked to approve.
    expect(raw).toContain('rm -rf build');

    const events = await journal.read();
    for (const event of events) {
      expect(event.agent).toBe('leo');
      // The shape of the input is still recorded...
      expect(event.data['inputKeys']).toEqual(['command', 'token']);
      // ...the raw input object still is not...
      expect(event.data['input']).toBeUndefined();
      // ...and the preview carries the command with the token blanked.
      expect(event.data['inputPreview']).toBe('command=rm -rf build token=***');
    }
    // The chain the gate wrote is intact.
    expect(await journal.verify()).toBeNull();
  });

  it('handles several concurrent approvals independently', async () => {
    const { gate: g, seen } = gate({});
    const a = g.request({ ...BASE, tool: 'Bash', timeoutMs: 30_000 });
    const b = g.request({ ...BASE, tool: 'Write', timeoutMs: 200 });
    const start = Date.now();
    while (seen.length < 2) {
      if (Date.now() - start > 5_000) throw new Error('notify was never called twice');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    const idA = seen.find((request) => request.tool === 'Bash')?.id ?? '';
    await g.resolve(idA, true, 'U-human', true);

    expect((await a).status).toBe('approved');
    expect((await b).status).toBe('expired');
  });
});
