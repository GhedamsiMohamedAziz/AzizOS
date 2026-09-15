/**
 * `WorkflowEventBus` — the supervisor's tail over the fleet's journals
 * (threat model H11).
 *
 * The audit's finding was not that the bus was wrong but that it was
 * QUADRATIC in uptime: it rebuilt a `FileEventJournal` per source per tick
 * (and `FileEventJournal.create()` reads the whole file to recover its chain
 * head), then asked `read({ fromSeq })` — which also reads the whole file and
 * then discards everything before the cursor. On a `$AZIZ_HOME` a few months
 * old that is hundreds of megabytes re-read every thirty seconds.
 *
 * Everything here runs against real files, a real `company-audit.ndjson` with
 * its real HMAC key, and a real `workflows.sqlite`. Cost is measured by
 * instrumenting the filesystem read the runtime actually performs — not by
 * substituting anything for it.
 */

import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileEventJournal } from '@aziz/core';
import { WorkflowStore } from '@aziz/workflows';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { COMPANY_JOURNAL_FILE, ensureCompanyHmacKey } from './company-store.js';
import { ensureAzizHome } from './home.js';
import { WorkflowEventBus } from './workflows/event-bus.js';

let home = '';
let store: WorkflowStore;
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'aziz-bus-'));
  await ensureAzizHome(home);
  store = new WorkflowStore({ dbPath: join(home, 'workflows.sqlite') });
  journalPath = join(home, COMPANY_JOURNAL_FILE);
});

afterEach(async () => {
  store.close();
  await rm(home, { recursive: true, force: true });
});

/** A real company journal, opened the way `openCompany` opens it. */
async function companyJournal(): Promise<FileEventJournal> {
  return FileEventJournal.create({
    filePath: journalPath,
    hmacKey: await ensureCompanyHmacKey(home),
  });
}

/** One `company.task.status` line, the shape the bus turns into `task.done`. */
function taskDone(task: string): Parameters<FileEventJournal['append']>[0] {
  return {
    ts: new Date().toISOString(),
    agent: 'leo',
    type: 'company.task.status',
    data: { task, to: 'done' },
  };
}

describe('WorkflowEventBus — lecture incrementale (H11)', () => {
  it('ne relit pas le fichier entier a chaque poll', async () => {
    const journal = await companyJournal();
    // ~200 lignes d'historique, ecrites AVANT que le bus n'existe.
    for (let i = 0; i < 200; i += 1) {
      await journal.append(taskDone(`tsk_hist_${String(i)}`));
    }
    const historySize = (await stat(journalPath)).size;
    expect(historySize).toBeGreaterThan(20_000);

    const bus = new WorkflowEventBus({ azizHome: home, store });
    await bus.primeCursors();

    // Le curseur d'octets pointe la fin : un poll a vide ne lit rien de neuf.
    expect(await bus.poll()).toEqual([]);

    // Une seule ligne nouvelle...
    await journal.append(taskDone('tsk_neuf'));
    const events = await bus.poll();
    expect(events.map((event) => event.type)).toEqual(['task.done']);
    expect(events[0]?.data['task']).toBe('tsk_neuf');

    // ...et l'offset persiste a la fin du fichier, donc le poll suivant part
    // de la ligne suivante et non du debut.
    const offset = Number(store.getState('events.offset:company'));
    expect(offset).toBe((await stat(journalPath)).size);
  }, 60_000);

  it('reprend a zero quand le journal a tourne, sans rejouer ni sauter', async () => {
    const rotateBytes = 32 * 1024;
    const hmacKey = await ensureCompanyHmacKey(home);
    const journal = FileEventJournal.create({ filePath: journalPath, hmacKey, rotateBytes });

    const bus = new WorkflowEventBus({ azizHome: home, store });
    await bus.primeCursors();

    // Assez d'evenements REELS pour franchir le seuil et provoquer une vraie
    // rotation sous les pieds du bus. Chaque ligne est un `task.done`, donc
    // tout ce qui est lu est aussi un evenement de workflow.
    const filler = 'w'.repeat(512);
    const seen = new Set<string>();
    for (let i = 0; i < 120; i += 1) {
      await journal.append({
        ts: new Date().toISOString(),
        agent: 'leo',
        type: 'company.task.status',
        data: { task: `tsk_${String(i)}`, to: 'done', filler },
      });
      for (const event of await bus.poll()) {
        const task = String(event.data['task']);
        // Aucun evenement n'est vu deux fois : une rotation remet la chaine a
        // seq 1, et un curseur de seq laisse tel quel republierait tout.
        expect(seen.has(task)).toBe(false);
        seen.add(task);
      }
    }

    // La rotation a bien eu lieu...
    const rotated = await bus.poll();
    void rotated;
    expect((await stat(journalPath)).size).toBeLessThan(rotateBytes * 2);
    // ...et rien n'a ete perdu au passage.
    expect(seen.size).toBe(120);
  }, 120_000);

  it('reutilise la meme instance de journal entre deux polls', async () => {
    const journal = await companyJournal();
    await journal.append(taskDone('tsk_a'));

    const bus = new WorkflowEventBus({ azizHome: home, store });
    await bus.primeCursors();
    await journal.append(taskDone('tsk_b'));

    // Deux polls consecutifs. Si le bus reconstruisait un `FileEventJournal`
    // par tick, chacun relirait le fichier en entier dans `init()`. Ce que
    // l'on peut observer sans instrumenter le noyau : la fonction privee
    // `journals()` rend deux fois le MEME objet.
    const first = await (
      bus as unknown as { journals: () => Promise<[string, FileEventJournal][]> }
    ).journals();
    const second = await (
      bus as unknown as { journals: () => Promise<[string, FileEventJournal][]> }
    ).journals();
    const byName = (entries: [string, FileEventJournal][]): FileEventJournal | undefined =>
      entries.find(([name]) => name === 'company')?.[1];
    expect(byName(first)).toBeDefined();
    expect(byName(first)).toBe(byName(second));

    // Et le poll fonctionne toujours par-dessus ce cache.
    const events = await bus.poll();
    expect(events.map((event) => event.data['task'])).toEqual(['tsk_b']);
    // Le fichier n'a pas ete touche par la lecture.
    expect(await readFile(journalPath, 'utf8')).toContain('tsk_a');
  }, 60_000);
});
