/**
 * B7 (threat model) -- `startWatch`'s launchd branch handed `watchPlistPath()`
 * straight to `launchctl bootstrap` with no check that the path still named a
 * plain file. `launchctl bootstrap` opens the path itself, as `launchd`; a
 * symlink swapped in at that path between two calls would make `launchd` load
 * and run whatever plist the link's target names -- same class of bug as
 * `readOtelHeaders` in `@aziz/agent-host`'s `otel.ts`, and refused the same
 * way here: `lstat`, never `stat`, symlinks and anything but a regular file
 * refused outright.
 *
 * `assertRegularPlist` is exported specifically so this can be proven on a
 * REAL symlink and a REAL regular file, no mocks.
 */

import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertRegularPlist, InsecureWatchPlistError } from './watch-control.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-watch-control-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('assertRegularPlist', () => {
  it('laisse passer un vrai fichier plist regulier', async () => {
    const plist = join(dir, 'dev.aziz.watch.plist');
    await writeFile(plist, '<plist><dict/></plist>', { mode: 0o600 });
    await expect(assertRegularPlist(plist)).resolves.toBeUndefined();
  });

  it('refuse un symlink -- le mode de la cible ne prouve rien sur le lien', async () => {
    const target = join(dir, 'attacker-controlled.plist');
    await writeFile(target, '<plist><dict/></plist>', { mode: 0o600 });
    const link = join(dir, 'dev.aziz.watch.plist');
    await symlink(target, link);
    await expect(assertRegularPlist(link)).rejects.toThrow(InsecureWatchPlistError);
    await expect(assertRegularPlist(link)).rejects.toThrow(/symlinks are refused/);
  });

  it("ne bloque pas un plist absent -- c'est a launchctl de le signaler", async () => {
    await expect(assertRegularPlist(join(dir, 'nope.plist'))).resolves.toBeUndefined();
  });
});
