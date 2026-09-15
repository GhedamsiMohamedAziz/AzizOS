import { describe, expect, it } from 'vitest';

import { createOplog, formatOplogLine } from './oplog.js';

describe('oplog', () => {
  it('prefixes every line with the process name and the level, and renders fields', () => {
    const lines: string[] = [];
    const log = createOplog('aziz-agent-host', (line) => lines.push(line));
    log.info('demarre');
    log.warn('tick failed', { error: new Error('boom'), agent: 'leo', n: 3 });
    log.fatal('cannot bind');
    expect(lines).toEqual([
      'aziz-agent-host: info: demarre',
      'aziz-agent-host: warn: tick failed (error=boom, agent=leo, n=3)',
      'aziz-agent-host: fatal: cannot bind',
    ]);
  });

  it('appends the stack, indented, for error and fatal, and never throws on an unserialisable field', () => {
    const lines: string[] = [];
    const log = createOplog('azizd', (line) => lines.push(line));
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    log.error('request failed', { error: new Error('boom'), payload: circular, big: 10n });
    expect(lines).toHaveLength(1);
    const [first, ...rest] = lines[0]!.split('\n');
    expect(first).toMatch(
      /^azizd: error: request failed \(error=boom, payload=\[object Object\], big=10\)$/,
    );
    expect(rest.length).toBeGreaterThan(0);
    expect(rest[0]).toMatch(/^\s{4}at /);
  });

  it('never lets credential material through', () => {
    // Fake credentials assembled at run time so that no secret scanner
    // (gitleaks in `pnpm verify`) matches the literal in the source tree.
    const slackBot = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
    const githubPat = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef012345'].join('_');
    const slackApp = ['xapp', '1', 'A012', '333', 'deadbeef'].join('-');
    const line = formatOplogLine('azizd', 'error', `token ${slackBot} leaked`, {
      error: githubPat,
    });
    expect(line).not.toContain('xoxb-1234567890');
    expect(line).not.toContain('ghp_ABCDEFGHIJKLMNOP');
    const more = formatOplogLine(
      'azizd',
      'warn',
      `${slackApp} sk-ant-api03-abc https://bob:hunter2@github.com/x`,
    );
    expect(more).not.toContain('xapp-1-A012');
    expect(more).not.toContain('sk-ant-api03');
    expect(more).not.toContain('hunter2');
  });
});
