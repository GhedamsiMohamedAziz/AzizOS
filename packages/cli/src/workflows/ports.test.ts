/**
 * B5 (threat model) — `approvalId` used to be `${runId}/${stepId}/${attempt}`
 * verbatim (`packages/workflows/src/engine.ts`), and `approvalDecisionFileName`
 * below turns it into a filename with `.replace(/[^A-Za-z0-9._-]/g, '_')`. That
 * mapping is not injective: a run named `a` with a step `b/c` and a run named
 * `a/b` with a step `c` produced the exact same string `a/b/c/1` — a real
 * collision, before the filename sanitiser even ran.
 *
 * `engine.ts` now hashes the triple into an opaque hex digest, which makes
 * the sanitiser a no-op (hex is already only `[A-Za-z0-9._-]`). The fields
 * are LENGTH-PREFIXED before hashing (`${len}:${runId}|${len}:${stepId}|
 * ${attempt}`), not merely joined with a fixed separator: a plain separator
 * is itself not injective, since a run or step id can contain it — with a
 * `-`, `("a", "b-c", 1)` and `("a-b", "c", 1)` hash to the identical string.
 * Length-prefixing removes that ambiguity too.
 *
 * This is proven three ways, all real:
 * - a pure demonstration of the OLD string-level collision (`/`-joined)
 *   against the REAL, unmodified {@link approvalDecisionFileName};
 * - a pure demonstration that a NAIVE fixed-separator fix (`-`-joined) would
 *   have merely moved the collision, and that the actual length-prefixed
 *   encoding `engine.ts` uses does not;
 * - a real `WorkflowEngine` (real sqlite store, real registry, real ports —
 *   the same `openWorkflowSession` harness `workflows-lot3-e2e.test.ts`
 *   uses) driven to a real `waiting_approval` step, whose id is checked
 *   against an independent recomputation of the engine's own exact hash
 *   formula, proving both opacity (hex) and determinism (same triple,
 *   recomputed twice, same id both times, and matching the engine's own
 *   output).
 *
 * No agent, no host and no `claude` binary are needed: `to: operator` routes
 * an approval to the dashboard, never to an agent.
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listPendingWorkflowApprovals } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openWorkflowSession, type WorkflowSession } from './engine.js';
import { approvalDecisionFileName, azizMainPath } from './ports.js';

describe('B5 — le sanitizer de nom de fichier ne collisionne plus (ancien schema)', () => {
  it("deux triples run/step/attempt distincts produisaient le meme id sous l'ancien schema `${runId}/${stepId}/${attempt}`", () => {
    const oldApprovalId = (runId: string, stepId: string, attempt: number): string =>
      `${runId}/${stepId}/${String(attempt)}`;

    const idA = oldApprovalId('a', 'b/c', 1);
    const idB = oldApprovalId('a/b', 'c', 1);
    // Both triples are genuinely different (different run, different step),
    // yet the old join produced identical strings, hence identical files.
    expect(idA).toBe(idB);
    expect(approvalDecisionFileName(idA)).toBe(approvalDecisionFileName(idB));
  });

  it('un separateur fixe (`-`) ne fait que deplacer la collision, sans la fermer', () => {
    // A naive "just hash a joined string" fix is not enough: a `-` can occur
    // INSIDE a run or step id, so two different triples can still produce
    // the same string to hash.
    const dashJoinedId = (runId: string, stepId: string, attempt: number): string =>
      createHash('sha256')
        .update(`${runId}-${stepId}-${String(attempt)}`)
        .digest('hex')
        .slice(0, 32);

    const idA = dashJoinedId('a', 'b-c', 1);
    const idB = dashJoinedId('a-b', 'c', 1);
    expect(idA).toBe(idB); // Still a collision under a plain `-` separator.
  });

  it('le hachage prefixe-longueur reel de engine.ts ferme la collision que `-` laissait passer', () => {
    // The EXACT formula `WorkflowEngine.approvalId` uses.
    const lengthPrefixedApprovalId = (runId: string, stepId: string, attempt: number): string => {
      const framed = `${String(runId.length)}:${runId}|${String(stepId.length)}:${stepId}|${String(attempt)}`;
      return createHash('sha256').update(framed).digest('hex').slice(0, 32);
    };

    // The SAME pair that collided under the naive `-` join above.
    const idA = lengthPrefixedApprovalId('a', 'b-c', 1);
    const idB = lengthPrefixedApprovalId('a-b', 'c', 1);
    expect(idA).not.toBe(idB);
    expect(approvalDecisionFileName(idA)).not.toBe(approvalDecisionFileName(idB));

    // And the original `/`-joined collision from the very old scheme too.
    const idC = lengthPrefixedApprovalId('a', 'b/c', 1);
    const idD = lengthPrefixedApprovalId('a/b', 'c', 1);
    expect(idC).not.toBe(idD);
    expect(approvalDecisionFileName(idC)).not.toBe(approvalDecisionFileName(idD));

    // Opaque hex, so the sanitiser that used to lose information is now a
    // no-op: the filename is exactly `<id>.json`.
    expect(approvalDecisionFileName(idA)).toBe(`${idA}.json`);
    expect(idA).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('B5 — approvalId reel emis par le moteur', () => {
  let azizHome: string;

  function runCli(args: string[]): string {
    return execFileSync('node', [azizMainPath(), ...args], {
      env: { ...process.env, AZIZ_HOME: azizHome },
      encoding: 'utf8',
    });
  }

  async function installWorkflow(name: string, yaml: string): Promise<void> {
    const staged = join(azizHome, `staged-${name}.yaml`);
    await writeFile(staged, yaml, { mode: 0o600 });
    runCli(['workflow', 'import', staged]);
  }

  async function tickUntil(
    session: WorkflowSession,
    predicate: () => boolean,
    max = 20,
  ): Promise<void> {
    for (let i = 0; i < max && !predicate(); i += 1) {
      await session.engine.tick();
    }
  }

  beforeEach(async () => {
    azizHome = await mkdtemp(join(tmpdir(), 'aziz-wf-ports-b5-'));
  });

  afterEach(async () => {
    await rm(azizHome, { recursive: true, force: true });
  });

  it("l'id d'approbation reel est un hex opaque, deterministe, egal au hachage de run/step/attempt", async () => {
    const definition = `name: appro-b5
description: Preuve B5 (id d'approbation opaque)
version: 1
enabled: true
timezone: Africa/Tunis
triggers:
  - manual: true
limits:
  budget_usd: 1.0
  timeout: 1h
  concurrency: 1
  missed: skip
  on_concurrent: queue
steps:
  - id: validation
    type: approval
    to: operator
    summary: Rapport
    body: Corps
`;
    await installWorkflow('appro-b5', definition);
    const session = await openWorkflowSession({
      azizHome,
      owner: 'ports-b5',
      mode: 'engine',
    });
    try {
      const created = await session.engine.createManualRun('appro-b5', { actor: 'test' });
      const runId = created.created ? created.run.id : '';
      expect(runId).not.toBe('');
      await tickUntil(session, () => session.store.getRun(runId)?.status === 'waiting_approval');
      expect(session.store.getRun(runId)?.status).toBe('waiting_approval');

      const pending = await listPendingWorkflowApprovals(azizHome);
      expect(pending).toHaveLength(1);
      const id = pending[0]?.id ?? '';

      // Opaque hex, not the old `${runId}/${stepId}/${attempt}`.
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toContain('/');
      expect(id).not.toContain(runId);

      const attempt = session.store.getStepRun(runId, 'validation')?.attempt ?? 1;
      const stepId = 'validation';
      // Determinism: independently recomputing the exact length-prefixed
      // formula `WorkflowEngine.approvalId` uses, from the SAME triple the
      // run actually has, reproduces the SAME id the engine emitted.
      const recompute = (): string => {
        const framed = `${String(runId.length)}:${runId}|${String(stepId.length)}:${stepId}|${String(attempt)}`;
        return createHash('sha256').update(framed).digest('hex').slice(0, 32);
      };
      const recomputed = recompute();
      expect(id).toBe(recomputed);

      // Calling the recomputation again (same inputs) is stable too.
      const recomputedAgain = recompute();
      expect(recomputedAgain).toBe(id);

      // The filename mapping is a no-op on this real id (already-safe hex).
      expect(approvalDecisionFileName(id)).toBe(`${id}.json`);
    } finally {
      await session.close();
    }
  }, 60_000);
});
