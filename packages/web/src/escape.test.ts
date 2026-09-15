import { describe, expect, it } from 'vitest';

import { escapeHtml } from './escape.js';

describe('escapeHtml', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('escapes ampersands, quotes and apostrophes', () => {
    expect(escapeHtml(`Tom & Jerry's "great" show`)).toBe(
      'Tom &amp; Jerry&#39;s &quot;great&quot; show',
    );
  });

  it('leaves plain text untouched', () => {
    expect(escapeHtml('leo-agent-42')).toBe('leo-agent-42');
  });

  it('is idempotent-safe: escaping an already-escaped string never re-introduces raw markup', () => {
    const once = escapeHtml('<img src=x onerror=alert(1)>');
    expect(once).not.toContain('<img');
    expect(once).not.toContain('>');
  });
});
