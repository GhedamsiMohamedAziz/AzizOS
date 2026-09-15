/**
 * `inputPreview` — the ONE function standing between an agent's tool arguments
 * and an append-only journal.
 *
 * It is worth proving on its own (rather than only through a full approval
 * round-trip) precisely because its failure mode is silent: a preview that
 * leaks a token does not throw, it just writes the token into a file nobody
 * re-reads until an incident.
 */

import { describe, expect, it } from 'vitest';

import { INPUT_PREVIEW_MAX_CHARS, inputPreview } from './approval-gate.js';

describe('inputPreview', () => {
  it('renders a plain command in full', () => {
    expect(inputPreview({ command: 'git push origin main' })).toBe('command=git push origin main');
  });

  it('sorts keys, so the same input always produces the same line', () => {
    expect(inputPreview({ b: '2', a: '1' })).toBe('a=1 b=2');
  });

  it('REDACTS a value under a secret-shaped key, case-insensitively', () => {
    const preview = inputPreview({
      command: 'curl api',
      GITHUB_TOKEN: 'ghp_realsecret',
      Password: 'hunter2',
      apiKey: 'sk-live-1234',
      authorization: 'Bearer abc',
      db_credential: 'x',
    });
    expect(preview).not.toContain('ghp_realsecret');
    expect(preview).not.toContain('hunter2');
    expect(preview).not.toContain('sk-live-1234');
    expect(preview).not.toContain('Bearer abc');
    expect(preview).toContain('GITHUB_TOKEN=***');
    expect(preview).toContain('Password=***');
    expect(preview).toContain('apiKey=***');
    expect(preview).toContain('authorization=***');
    expect(preview).toContain('db_credential=***');
    // The non-secret key still travels — redaction is per key, not per input.
    expect(preview).toContain('command=curl api');
  });

  it('serialises a non-string value rather than dropping it', () => {
    expect(inputPreview({ n: 3, flag: true, list: ['a', 'b'] })).toBe(
      'flag=true list=["a","b"] n=3',
    );
  });

  it('truncates past the cap, with an ellipsis', () => {
    const preview = inputPreview({ command: 'x'.repeat(INPUT_PREVIEW_MAX_CHARS * 2) });
    expect(preview.length).toBe(INPUT_PREVIEW_MAX_CHARS + 1);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('is empty for an empty input, never "{}"', () => {
    expect(inputPreview({})).toBe('');
  });
});
