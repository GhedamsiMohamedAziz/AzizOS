/**
 * Les lectures disque partagées par plusieurs domaines : présence d'un
 * chemin, journal NDJSON (fichier entier ou fenêtre de queue bornée), et
 * ouverture du coffre en lecture.
 *
 * La vivacité d'un hôte n'est plus ici : elle est passée dans `@aziz/core`
 * (`lockLiveness`), qui lit le MÊME format de verrou que celui qu'écrivent
 * `aziz deploy` et l'hôte. La copie locale qui vivait ici avait déjà divergé
 * de celle du CLI (elle perdait le pid périmé au lieu de le rendre).
 *
 * Extrait tel quel de `dashboard-server.ts` (ADR-0017). Ce module n'est pas
 * dans la liste nominale du lot : il existe parce que ces helpers sont
 * utilisés par `agents`, `approvals`, `alerts`, `supervision` et `system` à
 * la fois, et qu'aucun d'eux ne lit sqlite (voir `read-store.ts` pour ça).
 */

import { open, readFile } from 'node:fs/promises';

import { AgeFileVault } from '@aziz/core';

import type { WebAgentPaths } from '../agents.js';
import { parseJournalLines, type JournalLine } from '../journal-verify.js';

export { pathExists } from '@aziz/core';

export async function readJournalLinesFromDisk(journalPath: string): Promise<JournalLine[]> {
  try {
    const raw = await readFile(journalPath, 'utf8');
    return parseJournalLines(raw);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/** Open the agent's vault read-only-in-effect (only `.has`/`.get` are ever called on it here). */
export async function openVaultReadOnly(paths: WebAgentPaths): Promise<AgeFileVault | null> {
  try {
    const identity = (await readFile(paths.ageKey, 'utf8')).trim();
    return AgeFileVault.create({ filePath: paths.secretsAge, identity });
  } catch {
    return null;
  }
}

/**
 * `?tail=`-style cap for the fleet-wide journals: never parse more than this
 * many trailing bytes.
 *
 * Il vit ici plutot que dans `routes/supervision.ts` (son point d'origine)
 * parce que trois domaines l'appliquent a la meme lecture : la supervision
 * (`watch-audit.ndjson`), les alertes (`alerts.ndjson`) et la carte
 * « maintenant » d'un agent (son propre journal).
 */
export const WATCH_TAIL_MAX_BYTES = 512 * 1024;

/**
 * Reads at most the last `maxBytes` of `journalPath` and parses whatever
 * complete NDJSON lines fall inside that window.
 *
 * `@aziz/core`'s `FileEventJournal.readTail` was considered and rejected: its
 * constructor's `init()` always reads and parses the ENTIRE file up front
 * (to rebuild the hash chain and validate the persisted head) before
 * `readTail` ever runs its own bounded read, which defeats the point of
 * capping this specific read. So this is a small, local, read-only
 * re-implementation of the same idea as `readTail`'s chunked read (see
 * `packages/core/src/events.ts`): stat the file, read only the tail window,
 * and -- when that window doesn't start at offset 0 -- discard everything
 * before the first newline inside it, since that fragment is very likely
 * the tail half of a line whose head fell outside the window.
 *
 * Exported for direct testing with a reduced `maxBytes` (exercising the
 * `start > 0` fragment-drop branch without fabricating a 512KB file).
 */
export async function readJournalTailWindow(
  journalPath: string,
  maxBytes: number,
): Promise<JournalLine[]> {
  const handle = await open(journalPath, 'r').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (handle === null) return [];
  try {
    const { size } = await handle.stat();
    if (size === 0) return [];
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
    }
    return parseJournalLines(text);
  } finally {
    await handle.close();
  }
}
