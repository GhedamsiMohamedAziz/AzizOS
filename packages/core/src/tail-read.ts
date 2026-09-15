/**
 * Bounded "read the last N lines of a file" helper.
 *
 * Reads backward from the end of the file in fixed-size chunks until at
 * least `n` complete lines have been accumulated (or the start of the file
 * is reached) -- never the whole file, which matters for a long-lived
 * agent's `state/host.log` or a busy `state/audit.ndjson` that could be many
 * megabytes.
 *
 * It lives in `@aziz/core` rather than in the CLI because THREE packages now
 * need it and only one of them may depend on `@aziz/cli`: `aziz logs --tail`
 * and `aziz journal tail` (the original callers), and the dashboard's agent
 * console, which tails the same `host.log` over SSE. `packages/web` cannot
 * import the CLI -- the CLI's `aziz dashboard` command depends on `@aziz/web`,
 * so the arrow only points one way (see `packages/web/src/agents.ts`, which
 * re-derives the agent layout for exactly the same reason).
 */

import { open, stat } from 'node:fs/promises';

const DEFAULT_CHUNK_SIZE = 64 * 1024;

/**
 * Return the last `n` non-empty lines of `filePath`, oldest first (the same
 * order `tail -n` prints them in). Empty array when the file is empty, `n`
 * is `<= 0`, or the file has fewer than `n` lines (whatever it holds).
 *
 * @throws Whatever `stat`/`open` throw -- a missing file included. Callers
 *   that treat "no file yet" as "no lines yet" catch `ENOENT` themselves.
 */
export async function readTailLines(
  filePath: string,
  n: number,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<string[]> {
  if (n <= 0) return [];

  const { size } = await stat(filePath);
  if (size === 0) return [];

  const handle = await open(filePath, 'r');
  try {
    let position = size;
    // Raw byte chunks, oldest-read-so-far first (each new backward read is
    // unshifted onto the front). Decoding to UTF-8 happens exactly ONCE,
    // below, on the fully concatenated bytes -- never per chunk: a
    // multi-byte UTF-8 character can straddle the boundary between two
    // backward reads, and decoding each chunk separately turns that split
    // character into U+FFFD replacement characters that no amount of later
    // string concatenation can undo. Concatenating BYTES first, and decoding
    // only the assembled result, means every internal chunk boundary is
    // invisible to the decoder.
    const chunks: Buffer[] = [];

    for (;;) {
      const readSize = Math.min(chunkSize, position);
      position -= readSize;
      const buffer = Buffer.alloc(readSize);
      const { bytesRead } = await handle.read(buffer, 0, readSize, position);
      chunks.unshift(buffer.subarray(0, bytesRead));

      const collected = Buffer.concat(chunks).toString('utf8');
      const lineCount = collected.split('\n').filter((line) => line.length > 0).length;
      // `lineCount > n` guarantees at least one full line sits before the
      // last `n` -- so the leading fragment before the window's first '\n'
      // (which, at a non-zero `position`, may itself be a torn multi-byte
      // character) is always dropped by the `slice` below, never part of
      // the answer.
      if (lineCount > n || position === 0) {
        const lines = collected.split('\n').filter((line) => line.length > 0);
        return lines.slice(Math.max(0, lines.length - n));
      }
    }
  } finally {
    await handle.close();
  }
}
