/**
 * Live Slack delivery for the alert bus: gated by real tokens exactly like
 * `slack/slack-translate.test.ts` ("jamais simulées, jamais désactivé pour
 * passer" -- a real environment gate, not a stub). Proves the full chain
 * `emitAlert` -> agent vault -> `conversations.open` -> `chat.postMessage`
 * actually delivers a DM, the same path `aziz alerts test` exercises.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgeFileVault } from '@aziz/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { emitAlert } from './alerts.js';
import { agentDirLayout } from './host-config.js';

const hasSlackTokens = Boolean(process.env.SLACK_BOT_TOKEN) && Boolean(process.env.SLACK_APP_TOKEN);
const hasApprover = Boolean(process.env.SLACK_APPROVER_USER_ID);

if (!hasSlackTokens || !hasApprover) {
  console.warn(
    '[alerts.slack.test] SKIPPING live Slack delivery: SLACK_BOT_TOKEN/SLACK_APP_TOKEN/' +
      'SLACK_APPROVER_USER_ID not set in env.',
  );
}

let azizHome: string;

beforeEach(async () => {
  azizHome = await mkdtemp(join(tmpdir(), 'aziz-alerts-slack-'));
});

afterEach(async () => {
  await rm(azizHome, { recursive: true, force: true });
});

describe.runIf(hasSlackTokens && hasApprover)(
  'emitAlert Slack delivery (gated by SLACK_BOT_TOKEN/SLACK_APP_TOKEN/SLACK_APPROVER_USER_ID)',
  () => {
    it('sends a real DM through the configured agent bot token', async () => {
      const agentName = 'aziz-alerts-test-agent';
      const layout = agentDirLayout(join(azizHome, 'agents', agentName));
      await mkdir(join(layout.stateDir), { recursive: true });
      await mkdir(join(azizHome, 'agents', agentName, 'identity'), { recursive: true });

      const { identity } = await AgeFileVault.generateIdentity();
      await writeFile(layout.ageKey, `${identity}\n`, { mode: 0o600 });
      const vault = AgeFileVault.create({ filePath: layout.secretsAge, identity });
      await vault.set('SLACK_BOT_TOKEN', process.env.SLACK_BOT_TOKEN ?? '');

      await writeFile(
        join(azizHome, 'config.json'),
        JSON.stringify({
          version: 1,
          alerts: {
            slack_user: process.env.SLACK_APPROVER_USER_ID,
            agent: agentName,
            min_severity: 'info',
          },
        }),
      );

      const result = await emitAlert({
        azizHome,
        severity: 'info',
        kind: 'alerts.test',
        title: 'Test operateur (suite reelle)',
        detail: 'Emis par alerts.slack.test.ts -- aucune action requise.',
        dedupeKey: `alerts.test:${String(Date.now())}`,
      });

      expect(result.journaled).toBe(true);
      expect(result.deduped).toBe(false);
      expect(result.delivered).toBe(true);
    });
  },
);
