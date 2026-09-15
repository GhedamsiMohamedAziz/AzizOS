/**
 * The shared list vocabulary: paging, the time window, and the two export
 * encodings. Pure functions over real `URLSearchParams` — nothing here needs a
 * server, and everything here is what four routes agree on.
 */

import { describe, expect, it } from 'vitest';

import {
  exportContentType,
  parseExportFormat,
  parseListQuery,
  renderCsv,
  renderNdjson,
  stringParam,
  withinRange,
} from './list-query.js';

const DEFAULTS = { limit: 50, maxLimit: 1000 };

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

describe('parseListQuery', () => {
  it('applies the defaults on an empty query', () => {
    expect(parseListQuery(params(''), DEFAULTS)).toEqual({ offset: 0, limit: 50 });
  });

  it('clamps limit to maxLimit and refuses a non-positive one', () => {
    expect(parseListQuery(params('limit=100000'), DEFAULTS).limit).toBe(1000);
    expect(parseListQuery(params('limit=0'), DEFAULTS).limit).toBe(50);
    expect(parseListQuery(params('limit=abc'), DEFAULTS).limit).toBe(50);
  });

  it('accepts offset=0 but refuses a negative offset', () => {
    expect(parseListQuery(params('offset=0'), DEFAULTS).offset).toBe(0);
    expect(parseListQuery(params('offset=25'), DEFAULTS).offset).toBe(25);
    expect(parseListQuery(params('offset=-5'), DEFAULTS).offset).toBe(0);
  });

  it('DROPS a bound that does not parse as a date', () => {
    // A typo must not become a lexical bound that silently filters everything
    // away — which reads to an operator as "there is no data".
    expect(parseListQuery(params('since=hier'), DEFAULTS).since).toBeUndefined();
    expect(parseListQuery(params('since=2026-09-01T00:00:00Z'), DEFAULTS).since).toBe(
      '2026-09-01T00:00:00Z',
    );
  });
});

describe('withinRange', () => {
  const ts = '2026-09-08T12:00:00.000Z';

  it('is inclusive on both bounds', () => {
    expect(withinRange(ts, { since: ts, until: ts })).toBe(true);
  });

  it('excludes outside either bound', () => {
    expect(withinRange(ts, { since: '2026-09-09T00:00:00.000Z' })).toBe(false);
    expect(withinRange(ts, { until: '2026-09-07T00:00:00.000Z' })).toBe(false);
  });

  it('accepts everything with no bound at all', () => {
    expect(withinRange(ts, {})).toBe(true);
  });
});

describe('stringParam / parseExportFormat', () => {
  it('treats a blank string as absent', () => {
    expect(stringParam(params('type=%20%20'), 'type')).toBeUndefined();
    expect(stringParam(params('type=%20note%20'), 'type')).toBe('note');
  });

  it('only recognises the two supported formats', () => {
    expect(parseExportFormat(params('format=csv'))).toBe('csv');
    expect(parseExportFormat(params('format=ndjson'))).toBe('ndjson');
    expect(parseExportFormat(params('format=xlsx'))).toBeUndefined();
    expect(parseExportFormat(params(''))).toBeUndefined();
  });
});

describe('renderNdjson', () => {
  it('is one JSON document per line, with no trailing newline', () => {
    expect(renderNdjson([{ a: 1 }, { a: 2 }])).toBe('{"a":1}\n{"a":2}');
  });
});

describe('renderCsv', () => {
  it('quotes every field and doubles embedded quotes', () => {
    expect(renderCsv(['a'], [{ a: 'say "hi"' }])).toBe('"a"\n"say ""hi"""');
  });

  it('survives commas and newlines inside a value', () => {
    const csv = renderCsv(['a', 'b'], [{ a: 'x,y', b: 'l1\nl2' }]);
    expect(csv).toBe('"a","b"\n"x,y","l1\nl2"');
  });

  it('neutralises a spreadsheet formula', () => {
    // A journal is full of attacker-influenced text; `=cmd|...` in a cell is a
    // real code-execution path in Excel.
    expect(renderCsv(['a'], [{ a: '=1+1' }])).toContain('"\'=1+1"');
    expect(renderCsv(['a'], [{ a: '@SUM(A1)' }])).toContain('"\'@SUM(A1)"');
  });

  it('follows the COLUMN list, not the row shape', () => {
    // A row that grew an extra key must not shift every later column by one.
    const csv = renderCsv(['b', 'a'], [{ a: 1, b: 2, surprise: 3 }]);
    expect(csv).toBe('"b","a"\n"2","1"');
  });

  it('renders a missing field as an empty cell and an object as JSON', () => {
    expect(renderCsv(['a', 'b'], [{ b: { k: 1 } }])).toBe('"a","b"\n"","{""k"":1}"');
  });
});

describe('exportContentType', () => {
  it('matches what the renderers produce', () => {
    expect(exportContentType('ndjson')).toContain('application/x-ndjson');
    expect(exportContentType('csv')).toContain('text/csv');
  });
});
