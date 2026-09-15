/**
 * Incident 2026-09-07, #5 — `aziz watch` kept redeploying hosts for 3 hours
 * while its own `watch-audit.ndjson` recorded nothing: an append had started
 * failing and every failure since then vanished with no trace on stderr,
 * only a process restart brought the journal back to a healthy state.
 *
 * `shouldSelfRestart` is proven as a pure decision function first (no
 * `process.exit` anywhere near it), then `journalWatchEvent`'s real failure
 * path is proven against a REAL journal file made genuinely unwritable
 * (`chmod`), asserting the error reaches stderr and that `maybeSelfRestart`
 * (the real, tracked-state integration point) then reports true.
 */

import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  journalWatchStarted,
  lastSuccessfulAppendAgeMs,
  maybeSelfRestart,
  SELF_RESTART_STALE_MS,
  shouldSelfRestart,
  watchJournalPath,
  type WatchJournalHealth,
} from './watch.js';

describe('shouldSelfRestart (pure decision)', () => {
  it('restarts the instant an append just failed', () => {
    const health: WatchJournalHealth = {
      lastSuccessAt: Date.now(),
      lastAppendFailed: true,
      attemptsSinceLastSuccess: 1,
    };
    expect(shouldSelfRestart(health, Date.now())).toBe(true);
  });

  it('never restarts before any append has ever been attempted', () => {
    const health: WatchJournalHealth = {
      lastSuccessAt: null,
      lastAppendFailed: false,
      attemptsSinceLastSuccess: 0,
    };
    expect(shouldSelfRestart(health, Date.now())).toBe(false);
  });

  it('does NOT restart on staleness alone when no attempts were made (a quiet agent, not a broken journal)', () => {
    const now = Date.now();
    const health: WatchJournalHealth = {
      lastSuccessAt: now - SELF_RESTART_STALE_MS - 60_000,
      lastAppendFailed: false,
      attemptsSinceLastSuccess: 0,
    };
    expect(shouldSelfRestart(health, now)).toBe(false);
  });

  it('restarts once no append has succeeded in over 30min WHILE attempts were made', () => {
    const now = Date.now();
    const health: WatchJournalHealth = {
      lastSuccessAt: now - SELF_RESTART_STALE_MS - 60_000,
      lastAppendFailed: false,
      attemptsSinceLastSuccess: 3,
    };
    expect(shouldSelfRestart(health, now)).toBe(true);
  });

  it('does not restart when the last success is recent, even with attempts pending', () => {
    const now = Date.now();
    const health: WatchJournalHealth = {
      lastSuccessAt: now - 60_000,
      lastAppendFailed: false,
      attemptsSinceLastSuccess: 2,
    };
    expect(shouldSelfRestart(health, now)).toBe(false);
  });
});

describe('journalWatchEvent failure path (real, unwritable journal file)', () => {
  let azizHome: string;

  beforeEach(async () => {
    azizHome = await mkdtemp(join(tmpdir(), 'aziz-watch-selfrestart-'));
  });

  afterEach(async () => {
    // Restore write access before cleanup -- rm can otherwise fail to
    // recurse into a directory whose file lost its writable bit.
    await chmod(watchJournalPath(azizHome), 0o600).catch(() => undefined);
    await rm(azizHome, { recursive: true, force: true });
  });

  it('an append failure against a genuinely unwritable journal file is logged to stderr with its cause', async () => {
    // A real journal file that already went through one successful append
    // (a fresh, never-yet-written file gets self-healed/recreated by
    // FileEventJournal's own init logic, which would mask the permission
    // error entirely -- the realistic reproduction is a journal that WAS
    // healthy and only then lost write access, exactly the incident).
    await journalWatchStarted(azizHome, 10_000);
    await chmod(watchJournalPath(azizHome), 0o444);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // `journalWatchEvent` deliberately never rethrows an append failure (it
    // logs and continues, see its own doc comment), so no try/finally is
    // needed around this await.
    await journalWatchStarted(azizHome, 15_000);
    // Captured BEFORE mockRestore(): restoring a vitest spy also clears its
    // recorded `.mock.calls` (same contract as `mockReset`), so the history
    // must be read out first.
    const calls = errorSpy.mock.calls;
    errorSpy.mockRestore();

    expect(calls.length).toBeGreaterThan(0);
    const logged = calls.map((call) => call.join(' ')).join('\n');
    expect(logged).toContain('echec append watch-audit.ndjson');
    expect(logged).toContain('EACCES');
  });

  it('maybeSelfRestart reports true once an append has failed, and false once one succeeds again', async () => {
    await journalWatchStarted(azizHome, 10_000);
    await chmod(watchJournalPath(azizHome), 0o444);

    // The append fails (real EACCES); this suite does not re-assert the
    // stderr content here -- see the previous test -- only the resulting
    // decision, which is what `aziz watch`'s tick loop actually acts on.
    await journalWatchStarted(azizHome, 15_000);
    expect(await maybeSelfRestart(azizHome)).toBe(true);

    // Restore write access: the NEXT append succeeds, and the decision
    // flips back to "no restart needed" -- a transient failure recovers on
    // its own without ever reaching self-restart, exactly as intended.
    await chmod(watchJournalPath(azizHome), 0o600);
    await journalWatchStarted(azizHome, 16_000);
    expect(await maybeSelfRestart(azizHome)).toBe(false);

    const ageMs = await lastSuccessfulAppendAgeMs(azizHome);
    expect(ageMs).not.toBeNull();
    expect(ageMs ?? Infinity).toBeLessThan(5_000);
  });
});
