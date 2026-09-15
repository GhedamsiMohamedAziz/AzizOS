/**
 * The persisted daily outbound cap, against a real file on a real tmpdir.
 *
 * The property that matters is not "it counts": it is that the count SURVIVES
 * the process. A runaway loop that sends fifty mails and is then restarted
 * must find its counter where it left it — a cap kept in memory would be reset
 * by the exact failure mode it exists to contain.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAIL_DAILY_SEND_LIMIT } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MailSendQuota } from './send-quota.js';

describe('MailSendQuota', () => {
  let dir = '';
  let path = '';

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'aziz-mail-quota-'));
    path = join(dir, 'mail-quota.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('allows exactly 50 sends a day, then refuses', async () => {
    const quota = new MailSendQuota(path);
    expect(quota.dailyLimit).toBe(MAIL_DAILY_SEND_LIMIT);
    for (let i = 0; i < MAIL_DAILY_SEND_LIMIT; i += 1) {
      expect(await quota.consume()).toBe(true);
    }
    expect(await quota.used()).toBe(MAIL_DAILY_SEND_LIMIT);
    expect(await quota.consume()).toBe(false);
    // A refused send consumes nothing: the counter must not drift past the cap.
    expect(await quota.used()).toBe(MAIL_DAILY_SEND_LIMIT);
  });

  it('survives a restart (a second instance reads the same file)', async () => {
    await new MailSendQuota(path, 2).consume();
    const afterRestart = new MailSendQuota(path, 2);
    expect(await afterRestart.used()).toBe(1);
    expect(await afterRestart.consume()).toBe(true);
    expect(await afterRestart.consume()).toBe(false);
  });

  it('starts a fresh budget when the UTC day changes', async () => {
    await writeFile(path, JSON.stringify({ day: '2020-01-01', count: 999 }), 'utf8');
    const quota = new MailSendQuota(path, 2);
    expect(await quota.used()).toBe(0);
    expect(await quota.consume()).toBe(true);
  });

  it('treats a corrupt counter as a fresh day, never as an unbounded one', async () => {
    await writeFile(path, 'pas du json', 'utf8');
    const quota = new MailSendQuota(path, 1);
    expect(await quota.used()).toBe(0);
    expect(await quota.consume()).toBe(true);
    expect(await quota.consume()).toBe(false);
  });
});
