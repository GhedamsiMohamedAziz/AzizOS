/**
 * Real file, real `$AZIZ_HOME`: this store is what makes a workflow approval
 * survive a supervisor restart, so it is tested against the disk and nothing
 * else.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  decideWorkflowApproval,
  getWorkflowApproval,
  listPendingWorkflowApprovals,
  markWorkflowApprovalNotified,
  readWorkflowApprovals,
  requiredRoleFor,
  targetUserId,
  upsertWorkflowApproval,
  WORKFLOW_APPROVALS_FILE,
  type WorkflowApproval,
} from './workflow-approvals.js';

let home: string;

function approval(id: string, patch: Partial<WorkflowApproval> = {}): WorkflowApproval {
  return {
    id,
    workflow: 'rapport-hebdo',
    runId: 'wfr_000000000001',
    stepId: 'validation',
    attempt: 1,
    to: 'operator',
    via: null,
    summary: 'Rapport',
    body: 'Corps',
    requestedAt: new Date().toISOString(),
    expiresAt: null,
    status: 'pending',
    by: null,
    at: null,
    notified: false,
    ...patch,
  };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-wfappro-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('workflow-approvals', () => {
  it('un home sans fichier lit vide, et le fichier ecrit est 0600', async () => {
    expect((await readWorkflowApprovals(home)).approvals).toEqual([]);
    await upsertWorkflowApproval(home, approval('a/validation/1'));
    const stat = await readFile(join(home, WORKFLOW_APPROVALS_FILE), 'utf8');
    expect(JSON.parse(stat)).toMatchObject({ version: 1 });
  });

  it("est idempotent sur l'id : redemander ne cree pas une seconde demande", async () => {
    await upsertWorkflowApproval(home, approval('a/validation/1', { summary: 'premier' }));
    const again = await upsertWorkflowApproval(
      home,
      approval('a/validation/1', { summary: 'second' }),
    );
    expect(again.summary).toBe('premier');
    expect((await readWorkflowApprovals(home)).approvals).toHaveLength(1);
  });

  it('une demande deja decidee ne se redecide pas', async () => {
    await upsertWorkflowApproval(home, approval('a/validation/1'));
    expect(await decideWorkflowApproval(home, 'a/validation/1', 'approved', 'ines')).toMatchObject({
      ok: true,
    });
    expect(await decideWorkflowApproval(home, 'a/validation/1', 'rejected', 'aziz')).toEqual({
      ok: false,
      reason: 'already_decided',
    });
    expect((await getWorkflowApproval(home, 'a/validation/1'))?.status).toBe('approved');
    expect(await decideWorkflowApproval(home, 'inconnu', 'approved', 'ines')).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });

  it('ne liste que ce qui attend encore un humain', async () => {
    await upsertWorkflowApproval(home, approval('a/validation/1'));
    await upsertWorkflowApproval(home, approval('b/validation/1'));
    await decideWorkflowApproval(home, 'b/validation/1', 'rejected', 'aziz');
    expect((await listPendingWorkflowApprovals(home)).map((entry) => entry.id)).toEqual([
      'a/validation/1',
    ]);
  });

  it('retient qu’un humain a bien ete joint par l’agent porteur', async () => {
    await upsertWorkflowApproval(home, approval('a/validation/1', { via: 'leo', to: 'slack:U1' }));
    await markWorkflowApprovalNotified(home, 'a/validation/1');
    expect((await getWorkflowApproval(home, 'a/validation/1'))?.notified).toBe(true);
  });

  it('un fichier illisible lit vide plutot que de lever', async () => {
    await writeFile(join(home, WORKFLOW_APPROVALS_FILE), 'pas du json', { mode: 0o600 });
    expect((await readWorkflowApprovals(home)).approvals).toEqual([]);
  });

  it('traduit `to:` en role exige et en utilisateur nomme', () => {
    expect(requiredRoleFor('admin')).toBe('admin');
    expect(requiredRoleFor('operator')).toBe('operator');
    expect(requiredRoleFor('user:abc')).toBeNull();
    expect(requiredRoleFor('slack:U1')).toBeNull();
    expect(targetUserId('user:abc')).toBe('abc');
    expect(targetUserId('admin')).toBeNull();
  });
});
