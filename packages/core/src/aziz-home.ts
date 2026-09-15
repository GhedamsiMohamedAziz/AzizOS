/**
 * Validation of `$AZIZ_HOME` — the root of trust of the whole system.
 *
 * The vaults, the age identities, the HMAC keys that sign every audit
 * journal, `users.json` (which *is* the dashboard's authorization database)
 * and every agent's policy all live under this one path. Until 2026-09-09 it
 * was taken verbatim from the environment: no `isAbsolute`, no `realpath`, no
 * `lstat`, no owner or mode check (threat model H7). Anyone who controlled the
 * environment of a launch — a `.zshrc`, a crontab, a systemd
 * `EnvironmentFile`, a wrapper earlier on the `PATH` — redirected the entire
 * state tree: journals forged and signed with their own HMAC key, a planted
 * `users.json` granting `admin`, a planted policy. A *relative* value
 * additionally made the root depend on the current working directory.
 *
 * This module lives in `@aziz/core` rather than in the CLI because `azizd`
 * resolves the same variable and must apply the same checks, and `@aziz/cli`
 * already depends on `@aziz/azizd` — the check cannot travel in that
 * direction.
 */

import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** Thrown when `$AZIZ_HOME` cannot be trusted as the root of the state tree. */
export class InsecureAzizHomeError extends Error {
  /** The path that was refused, verbatim, exactly as configured. */
  readonly path: string;

  constructor(path: string, detail: string) {
    super(`AZIZ_HOME refuse (${path}) : ${detail}`);
    this.name = 'InsecureAzizHomeError';
    this.path = path;
  }
}

/**
 * Validate a candidate `$AZIZ_HOME` and return its canonical path.
 *
 * The checks are the ones `agent-host`'s `otel.ts` already applies to a far
 * less sensitive asset (an OTLP headers file), spelled here for a directory:
 *
 * 1. **absolute** — a relative root is never intentional;
 * 2. **created `0700` when missing**, so an ordinary first run still works;
 * 3. **`lstat`, never `stat`** — a symlink is refused outright rather than
 *    resolved, because the mode of a target proves nothing about the link;
 * 4. **a directory, owned by `getuid()`, in mode `0700`**. A wider mode is
 *    refused with the `chmod` that fixes it, never silently corrected:
 *    tightening a directory somebody else set up is not this function's call.
 *
 * `realpathSync` is applied last so callers receive a canonical path. The
 * `deny` rules handed to the Claude CLI are built by string concatenation from
 * this value (threat model M9), and `/home/x/.aziz/`, `/home/x/./.aziz` and
 * `/home/x/.aziz` must not produce three different rule sets.
 *
 * @param path The configured `$AZIZ_HOME`.
 * @returns The canonical, verified path.
 * @throws {InsecureAzizHomeError}
 */
export function assertSecureAzizHome(path: string): string {
  if (!isAbsolute(path)) {
    throw new InsecureAzizHomeError(
      path,
      "un chemin relatif ferait dependre toute la racine d'etat du repertoire courant ; utilisez un chemin absolu.",
    );
  }

  let stats;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(path, { recursive: true, mode: 0o700 });
    stats = lstatSync(path);
  }

  if (stats.isSymbolicLink()) {
    throw new InsecureAzizHomeError(
      path,
      'les liens symboliques sont refuses (le mode de la cible ne prouve rien sur le lien).',
    );
  }
  if (!stats.isDirectory()) {
    throw new InsecureAzizHomeError(path, "ce n'est pas un repertoire.");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) {
    throw new InsecureAzizHomeError(
      path,
      `le repertoire appartient a l'uid ${String(stats.uid)}, pas au votre (${String(uid)}).`,
    );
  }
  const mode = stats.mode & 0o777;
  if (mode !== 0o700) {
    throw new InsecureAzizHomeError(
      path,
      `mode 0${mode.toString(8)} au lieu de 0700 : coffres, cles HMAC et journaux d'audit y seraient lisibles par d'autres comptes. Corrigez avec \`chmod 700 ${path}\`.`,
    );
  }
  return realpathSync(path);
}
