/**
 * Which agents exist under `$AZIZ_HOME/agents/`, and where one lives.
 *
 * Both functions validate the name before it becomes a path: `../other`
 * must never resolve to a colleague's directory (`assertAgentName`), and a
 * directory whose name is not a valid agent name was not created by
 * `aziz agent create`, cannot be addressed by anything, and is not listed.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { assertAgentName, isValidAgentName } from '@aziz/core';

/**
 * `$AZIZ_HOME/agents/<name>`, validating `name` (path traversal guard).
 *
 * @throws {InvalidAgentNameError} when `name` is not `^[a-z][a-z0-9-]{0,31}$`.
 */
export function agentRoot(azizHome: string, name: string): string {
  return join(azizHome, 'agents', assertAgentName(name));
}

/** Agent names present under `$AZIZ_HOME/agents/`, sorted. Empty when the directory does not exist yet. */
export async function listAgentNames(azizHome: string): Promise<string[]> {
  try {
    const entries = await readdir(join(azizHome, 'agents'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && isValidAgentName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
