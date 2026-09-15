/**
 * `config.json`'s `watch` section, against a REAL file in a temporary
 * `$AZIZ_HOME`. No mocks: the whole point of this module is what lands on disk
 * and what a second reader (the CLI at boot, the dashboard at every poll)
 * makes of it.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  normalizeWatchInterval,
  plistAzizHome,
  readWatchConfig,
  watchLaunchdInstalled,
  WATCH_DEFAULT_INTERVAL_MS,
  WATCH_MAX_INTERVAL_MS,
  WATCH_MIN_INTERVAL_MS,
  writeWatchInterval,
} from './watch-config.js';

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-watch-config-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

describe('normalizeWatchInterval', () => {
  it('clamps into the allowed range', () => {
    expect(normalizeWatchInterval(1)).toBe(WATCH_MIN_INTERVAL_MS);
    expect(normalizeWatchInterval(30_000)).toBe(30_000);
    expect(normalizeWatchInterval(WATCH_MAX_INTERVAL_MS * 10)).toBe(WATCH_MAX_INTERVAL_MS);
  });

  it('REJECTS rather than clamps a value that is not a usable number', () => {
    // Zero and negatives are mistakes to report, not numbers to round up into
    // a plausible-looking setting.
    expect(normalizeWatchInterval(0)).toBeNull();
    expect(normalizeWatchInterval(-1)).toBeNull();
    expect(normalizeWatchInterval(Number.NaN)).toBeNull();
    expect(normalizeWatchInterval('30s')).toBeNull();
    expect(normalizeWatchInterval(undefined)).toBeNull();
  });
});

describe('readWatchConfig', () => {
  it('falls back to the default on a home with no config.json at all', async () => {
    expect(await readWatchConfig(azizHome)).toEqual({ intervalMs: WATCH_DEFAULT_INTERVAL_MS });
  });

  it('falls back to the default on a corrupt document, rather than throwing', async () => {
    await writeFile(join(azizHome, 'config.json'), '{ not json');
    expect((await readWatchConfig(azizHome)).intervalMs).toBe(WATCH_DEFAULT_INTERVAL_MS);
  });

  it('falls back to the default on an out-of-range or non-numeric value', async () => {
    await writeFile(join(azizHome, 'config.json'), JSON.stringify({ watch: { interval_ms: 0 } }));
    expect((await readWatchConfig(azizHome)).intervalMs).toBe(WATCH_DEFAULT_INTERVAL_MS);
    await writeFile(join(azizHome, 'config.json'), JSON.stringify({ watch: { interval_ms: 'x' } }));
    expect((await readWatchConfig(azizHome)).intervalMs).toBe(WATCH_DEFAULT_INTERVAL_MS);
  });

  it('reads a stored interval back', async () => {
    await writeWatchInterval(azizHome, 45_000);
    expect((await readWatchConfig(azizHome)).intervalMs).toBe(45_000);
  });
});

describe('writeWatchInterval', () => {
  it('MERGES into the existing document instead of replacing it', async () => {
    // `alerts` and `budgets` are written by other parts of the product; a
    // write that dropped them would silently disable Slack alerting.
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ version: 1, alerts: { slack_user: 'U1' }, budgets: { thresholds: [0.8] } }),
    );
    await writeWatchInterval(azizHome, 60_000);
    const parsed: unknown = JSON.parse(await readFile(join(azizHome, 'config.json'), 'utf8'));
    expect(parsed).toEqual({
      version: 1,
      alerts: { slack_user: 'U1' },
      budgets: { thresholds: [0.8] },
      watch: { interval_ms: 60_000 },
    });
  });

  it('keeps unrelated keys already inside the watch section', async () => {
    await writeFile(
      join(azizHome, 'config.json'),
      JSON.stringify({ watch: { interval_ms: 15_000, note: 'ne pas toucher' } }),
    );
    await writeWatchInterval(azizHome, 20_000);
    const parsed = JSON.parse(await readFile(join(azizHome, 'config.json'), 'utf8')) as {
      watch: Record<string, unknown>;
    };
    expect(parsed.watch).toEqual({ interval_ms: 20_000, note: 'ne pas toucher' });
  });

  it('clamps and returns what it actually stored', async () => {
    expect(await writeWatchInterval(azizHome, 1)).toBe(WATCH_MIN_INTERVAL_MS);
    expect((await readWatchConfig(azizHome)).intervalMs).toBe(WATCH_MIN_INTERVAL_MS);
  });

  it('throws on a value it cannot use, and writes nothing', async () => {
    await expect(writeWatchInterval(azizHome, 0)).rejects.toThrow(/intervalle invalide/);
    await expect(readFile(join(azizHome, 'config.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

describe('plistAzizHome', () => {
  const plist = (env: string): string =>
    `<?xml version="1.0"?><plist version="1.0"><dict>
      <key>Label</key><string>dev.aziz.watch</string>
      <key>EnvironmentVariables</key><dict>${env}</dict>
    </dict></plist>`;

  it('reads the AZIZ_HOME a plist pins its service to', () => {
    expect(plistAzizHome(plist('<key>AZIZ_HOME</key><string>/Users/x/.aziz</string>'))).toBe(
      '/Users/x/.aziz',
    );
  });

  it('tolerates whitespace and other keys around it', () => {
    expect(
      plistAzizHome(
        plist(
          '<key>USER</key><string>x</string>\n  <key> AZIZ_HOME </key>\n  <string> /srv/aziz </string>',
        ),
      ),
    ).toBe('/srv/aziz');
  });

  it('answers null when the plist pins none, or is not a plist at all', () => {
    expect(plistAzizHome(plist('<key>USER</key><string>x</string>'))).toBeNull();
    expect(plistAzizHome('<key>AZIZ_HOME</key><string></string>')).toBeNull();
    expect(plistAzizHome('not xml at all')).toBeNull();
  });
});

describe('watchLaunchdInstalled', () => {
  /**
   * The bug this guards: the plist is per-USER, not per-`$AZIZ_HOME`. A
   * dashboard launched on a throwaway home used to report "launchd", and its
   * buttons would have booted out the operator's REAL production supervisor.
   * Found by the Playwright suite, which really did report `launchd` for a
   * temporary home.
   */
  async function writePlist(fakeHome: string, body: string): Promise<void> {
    await mkdir(join(fakeHome, 'Library', 'LaunchAgents'), { recursive: true });
    await writeFile(join(fakeHome, 'Library', 'LaunchAgents', 'dev.aziz.watch.plist'), body);
  }

  it('is false when no plist exists at all', async () => {
    expect(await watchLaunchdInstalled(azizHome, azizHome)).toBe(false);
  });

  it('is true ONLY for the home the plist actually pins', async () => {
    if (process.platform !== 'darwin') return; // launchd is macOS-only, by design.
    const fakeHome = azizHome;
    const supervised = join(fakeHome, 'supervised-home');
    await writePlist(
      fakeHome,
      `<plist><dict><key>AZIZ_HOME</key><string>${supervised}</string></dict></plist>`,
    );
    expect(await watchLaunchdInstalled(supervised, fakeHome)).toBe(true);
    // A DIFFERENT fleet's dashboard must never be offered launchd controls.
    expect(await watchLaunchdInstalled(join(fakeHome, 'other-home'), fakeHome)).toBe(false);
  });

  it('falls back to ~/.aziz when the plist pins no AZIZ_HOME', async () => {
    if (process.platform !== 'darwin') return;
    const fakeHome = azizHome;
    await writePlist(fakeHome, '<plist><dict><key>USER</key><string>x</string></dict></plist>');
    expect(await watchLaunchdInstalled(join(fakeHome, '.aziz'), fakeHome)).toBe(true);
    expect(await watchLaunchdInstalled(join(fakeHome, 'elsewhere'), fakeHome)).toBe(false);
  });

  // B7 (threat model) -- the plist used to be recognised by a tolerant regex
  // over the raw XML. `watchLaunchdInstalled` now reads it through a REAL
  // parser (`plutil -convert json -o -`, the OS's own plist tool) first, and
  // only falls back to the regex when `plutil` cannot make sense of the
  // file. `plutil` ships with every macOS install, so the availability probe
  // is simply `process.platform === 'darwin'` -- never mocked.
  it('lit AZIZ_HOME via plutil, sous la structure reelle EnvironmentVariables > AZIZ_HOME', async () => {
    if (process.platform !== 'darwin') return;
    const fakeHome = azizHome;
    const supervised = join(fakeHome, 'supervised-home');
    // The real shape a launchd plist uses (see docs/RUNBOOK.md), not the
    // flattened `<key>AZIZ_HOME</key>` fixtures used above -- this is the
    // one the plutil/JSON path must actually parse.
    await writePlist(
      fakeHome,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.aziz.watch</string>
  <key>EnvironmentVariables</key><dict>
    <key>AZIZ_HOME</key><string>${supervised}</string>
  </dict>
</dict></plist>`,
    );
    expect(await watchLaunchdInstalled(supervised, fakeHome)).toBe(true);
    expect(await watchLaunchdInstalled(join(fakeHome, 'other-home'), fakeHome)).toBe(false);
  });

  it('retombe sur la regex tolerante quand plutil ne peut pas lire le fichier', async () => {
    if (process.platform !== 'darwin') return;
    const fakeHome = azizHome;
    const supervised = join(fakeHome, 'supervised-home');
    // Not valid plist XML at all -- `plutil -convert` fails on it, and the
    // regex fallback is what still finds the pinned home.
    await writePlist(
      fakeHome,
      `not xml at all\n<key>AZIZ_HOME</key><string>${supervised}</string>`,
    );
    expect(await watchLaunchdInstalled(supervised, fakeHome)).toBe(true);
  });
});
