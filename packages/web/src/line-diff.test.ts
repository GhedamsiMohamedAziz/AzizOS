/**
 * `diffLines` is the whole "what would restoring this version change?" answer
 * shown next to the system prompt's history, and it is pure -- so it is worth
 * pinning down exactly, including the edges that make a diff read wrong
 * (trailing newlines, CRLF, a rename that is really a remove plus an add).
 */

import { describe, expect, it } from 'vitest';

import { diffLines, DIFF_MAX_LINES } from './line-diff.js';

/** Compact rendering of a diff, `'  keep'` / `'+ add'` / `'- remove'`. */
function render(before: string, after: string): string[] {
  return diffLines(before, after).lines.map(
    (line) => `${line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '} ${line.text}`,
  );
}

describe('diffLines', () => {
  it('reports no change between identical texts', () => {
    const result = diffLines('a\nb\nc', 'a\nb\nc');
    expect(result.added).toBe(0);
    expect(result.removed).toBe(0);
    expect(result.tooLarge).toBe(false);
    expect(result.lines.every((line) => line.kind === 'keep')).toBe(true);
  });

  it('keeps the common lines and marks only what actually moved', () => {
    expect(render('a\nb\nc', 'a\nB\nc')).toEqual(['  a', '- b', '+ B', '  c']);
  });

  it('counts insertions and deletions separately', () => {
    const result = diffLines('a\nb', 'a\nx\ny\nb');
    expect(result.added).toBe(2);
    expect(result.removed).toBe(0);
  });

  it('numbers lines on the side each one exists on', () => {
    const { lines } = diffLines('a\nb', 'a\nB');
    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ['keep', 1, 1],
      ['remove', 2, null],
      ['add', null, 2],
    ]);
  });

  it('treats an empty text as zero lines, not one blank line', () => {
    expect(diffLines('', '').lines).toEqual([]);
    const added = diffLines('', 'a');
    expect(added.added).toBe(1);
    expect(added.lines).toHaveLength(1);
  });

  it('does not report a phantom blank line for a trailing newline', () => {
    // Adding a final newline is not a content change, and rendering it as an
    // added empty line is how a diff starts lying about what happened.
    const result = diffLines('a\nb', 'a\nb\n');
    expect(result.added).toBe(0);
    expect(result.removed).toBe(0);
  });

  it('normalises CRLF and CR so a line-ending change is not a whole-file rewrite', () => {
    expect(diffLines('a\r\nb', 'a\nb').added).toBe(0);
    expect(diffLines('a\rb', 'a\nb').removed).toBe(0);
  });

  it('is deterministic: the same pair always renders the same way', () => {
    const before = 'un\ndeux\ntrois';
    const after = 'un\nDEUX\ntrois';
    expect(render(before, after)).toEqual(render(before, after));
  });

  it('prefers a remove before an add at equal cost, so a replacement reads in that order', () => {
    const kinds = diffLines('x', 'y').lines.map((line) => line.kind);
    expect(kinds).toEqual(['remove', 'add']);
  });

  it('handles a complete rewrite: everything removed, everything added', () => {
    const result = diffLines('a\nb\nc', 'x\ny');
    expect(result.removed).toBe(3);
    expect(result.added).toBe(2);
  });

  it('refuses inputs past DIFF_MAX_LINES instead of allocating an O(n*m) table', () => {
    const huge = Array.from({ length: DIFF_MAX_LINES + 1 }, (_, i) => String(i)).join('\n');
    const result = diffLines(huge, 'a');
    expect(result.tooLarge).toBe(true);
    expect(result.lines).toEqual([]);
    expect(result.added).toBe(0);
    expect(result.removed).toBe(0);
  });

  it('accepts inputs exactly at the cap', () => {
    const atCap = Array.from({ length: DIFF_MAX_LINES }, (_, i) => String(i)).join('\n');
    expect(diffLines(atCap, atCap).tooLarge).toBe(false);
  });
});
