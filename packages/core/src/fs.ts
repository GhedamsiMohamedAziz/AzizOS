/**
 * The one `pathExists` (ARCHITECTURE.md [R-11]).
 *
 * Five packages had written their own copy of this seven-line helper, each
 * with the same `ENOENT` special case. It lives in `@aziz/core` because it is
 * needed by every layer above it, and a helper two layers share belongs in the
 * lowest package allowed to hold it.
 */

import { stat } from 'node:fs/promises';

/** True when `path` exists (any type); false on `ENOENT`. Any other error propagates. */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
