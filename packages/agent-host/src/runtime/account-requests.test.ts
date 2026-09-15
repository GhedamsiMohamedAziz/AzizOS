import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AccountRequestWindow,
  ACCOUNT_REQUEST_MAX_PER_WINDOW,
  ACCOUNT_REQUEST_WINDOW_MS,
} from './account-requests.js';

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'aziz-account-requests-'));
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

describe('AccountRequestWindow', () => {
  it('admits up to the maximum inside one window, then refuses with the time to wait', async () => {
    const window = new AccountRequestWindow(stateDir);
    const t0 = 1_000_000;
    for (let i = 0; i < ACCOUNT_REQUEST_MAX_PER_WINDOW; i += 1) {
      expect(await window.admit(t0 + i)).toEqual({ ok: true });
    }
    const refused = await window.admit(t0 + 10_000);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.recent).toBe(ACCOUNT_REQUEST_MAX_PER_WINDOW);
      expect(refused.retryInMs).toBe(ACCOUNT_REQUEST_WINDOW_MS - 10_000);
    }
  });

  it('forgets requests older than the window', async () => {
    const window = new AccountRequestWindow(stateDir);
    const t0 = 1_000_000;
    for (let i = 0; i < ACCOUNT_REQUEST_MAX_PER_WINDOW; i += 1) {
      await window.admit(t0 + i);
    }
    expect(await window.admit(t0 + ACCOUNT_REQUEST_WINDOW_MS + 1)).toEqual({ ok: true });
  });

  it('persists the window at 0600 so a restart cannot reset it', async () => {
    const t0 = 1_000_000;
    const first = new AccountRequestWindow(stateDir);
    for (let i = 0; i < ACCOUNT_REQUEST_MAX_PER_WINDOW; i += 1) {
      await first.admit(t0 + i);
    }
    const stored = JSON.parse(await readFile(join(stateDir, 'account-requests.json'), 'utf8')) as {
      times: number[];
    };
    expect(stored.times).toHaveLength(ACCOUNT_REQUEST_MAX_PER_WINDOW);

    const restarted = new AccountRequestWindow(stateDir);
    expect((await restarted.admit(t0 + 5)).ok).toBe(false);
  });

  it('treats an unreadable file as an empty window', async () => {
    await writeFile(join(stateDir, 'account-requests.json'), 'not json');
    expect(await new AccountRequestWindow(stateDir).read()).toEqual([]);
  });
});
