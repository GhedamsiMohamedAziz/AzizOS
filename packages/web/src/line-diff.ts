/**
 * A line-by-line diff, computed server-side, with NO dependency.
 *
 * WHY IT LIVES HERE AND NOT IN A LIBRARY: the only consumer is the system
 * prompt's version history (`GET /api/admin/persona/history/diff`), which
 * compares two short texts an operator wrote. A diff library would add a
 * runtime dependency -- and its transitive tree -- to a package whose whole
 * point is to have almost none, for roughly forty lines of standard dynamic
 * programming. It is a pure function over two strings, so it is also the one
 * piece of the feature that can be tested exhaustively without a server.
 *
 * ALGORITHM: the classic longest-common-subsequence table, walked backwards
 * to emit `keep` / `remove` / `add` operations in reading order. The table is
 * `O(n*m)` in both time and memory, which is why {@link diffLines} refuses
 * inputs beyond {@link DIFF_MAX_LINES}: a persona or a voice guide is a page
 * of prose, and a caller that hands this a megabyte of text has a bug, not a
 * diff to display.
 */

/** Above this many lines on either side, {@link diffLines} refuses rather than allocating an `O(n*m)` table. */
export const DIFF_MAX_LINES = 4000;

/** One line of the rendered diff. `oldLine`/`newLine` are 1-based, and `null` where the line does not exist on that side. */
export interface DiffLine {
  kind: 'keep' | 'add' | 'remove';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffResult {
  lines: DiffLine[];
  added: number;
  removed: number;
  /** `true` when one side exceeded {@link DIFF_MAX_LINES}: `lines` is then empty. */
  tooLarge: boolean;
}

/**
 * Split like a text editor does: `\r\n` and `\r` normalize to `\n`, and a
 * trailing newline does NOT produce a phantom empty last line (otherwise
 * every "added a final newline" edit would read as an added blank line).
 */
function toLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized === '') return [];
  const parts = normalized.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/**
 * Diff `before` against `after`, line by line.
 *
 * The result is stable and deterministic: for equal-cost choices the table
 * walk always prefers a `remove` before an `add`, so the same pair of texts
 * always renders the same way.
 */
export function diffLines(before: string, after: string): DiffResult {
  const a = toLines(before);
  const b = toLines(after);

  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) {
    return { lines: [], added: 0, removed: 0, tooLarge: true };
  }

  // lcs[i][j] = length of the longest common subsequence of a[i:] and b[j:].
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      // Non-null assertions: both indices are inside the table allocated above.
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push({ kind: 'keep', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      lines.push({ kind: 'remove', text: a[i]!, oldLine: i + 1, newLine: null });
      removed += 1;
      i += 1;
    } else {
      lines.push({ kind: 'add', text: b[j]!, oldLine: null, newLine: j + 1 });
      added += 1;
      j += 1;
    }
  }
  for (; i < a.length; i += 1) {
    lines.push({ kind: 'remove', text: a[i]!, oldLine: i + 1, newLine: null });
    removed += 1;
  }
  for (; j < b.length; j += 1) {
    lines.push({ kind: 'add', text: b[j]!, oldLine: null, newLine: j + 1 });
    added += 1;
  }

  return { lines, added, removed, tooLarge: false };
}
