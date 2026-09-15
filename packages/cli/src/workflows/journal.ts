/**
 * `$AZIZ_HOME/workflow-audit.ndjson` — the workflow engine's own journal
 * (plan lot 2, point 6).
 *
 * Exactly the arrangement `watch-audit.ndjson` uses, and for the same reason:
 * a hash-chained journal has ONE legitimate writer, and the engine only ever
 * runs inside the supervisor. A second process appending here would corrupt
 * the chain (`FileEventJournal` documents the invariant), so `aziz workflow
 * run` deliberately does NOT journal — it creates a run row, and the
 * supervisor journals `workflow.run.created` when it picks it up.
 *
 * What goes in: ids, types, durations, costs, statuses. Never a prompt body,
 * never a task description, never a mail. An operator reading this file must
 * be able to reconstruct what happened without reading what was said.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';

/** The engine's journal, next to `watch-audit.ndjson`. */
export const WORKFLOW_JOURNAL_FILE = 'workflow-audit.ndjson';
/** 0600 file holding the 32-byte HMAC key of that journal. */
export const WORKFLOW_HMAC_KEY_FILE = 'workflow-hmac.key';

/** `$AZIZ_HOME/workflow-audit.ndjson`. */
export function workflowJournalPath(azizHome: string): string {
  return join(azizHome, WORKFLOW_JOURNAL_FILE);
}

/**
 * Read (or create) the journal's HMAC key — same contract as
 * `ensureWatchHmacKey`: a 0600 key file inside the 0700 `$AZIZ_HOME`, minted
 * on first use so the chain is signed from its very first event.
 */
export async function ensureWorkflowHmacKey(azizHome: string): Promise<Buffer> {
  const path = join(azizHome, WORKFLOW_HMAC_KEY_FILE);
  try {
    const hex = (await readFile(path, 'utf8')).trim();
    const key = Buffer.from(hex, 'hex');
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(azizHome, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  await writeFile(path, `${key.toString('hex')}\n`, { mode: 0o600 });
  return key;
}

// One journal object per `$AZIZ_HOME`: `FileEventJournal` keeps the chain
// head in memory, so two instances on the same file inside one process would
// each believe they own the tail.
const journals = new Map<string, FileEventJournal>();

/** The engine's journal for `azizHome`, opened once per process. */
export async function workflowJournal(azizHome: string): Promise<FileEventJournal> {
  const cached = journals.get(azizHome);
  if (cached !== undefined) return cached;
  const journal = FileEventJournal.create({
    filePath: workflowJournalPath(azizHome),
    hmacKey: await ensureWorkflowHmacKey(azizHome),
  });
  journals.set(azizHome, journal);
  return journal;
}
