/**
 * Real tests for {@link DirectVaultBroker}: a real {@link AgeFileVault} on a
 * real tmpdir, no mocks. Proves the interface contract phase 4 decision 3
 * asks for -- empty `authUrl`, `ACCOUNT_<APP>_TOKEN` presence as connection
 * status, `execute` always refusing, `listAccounts` reading the vault back --
 * and, since the phase 4 review, that ONLY the `ACCOUNT_` namespace counts as
 * a broker account.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgeFileVault } from './vault.js';
import {
  accountTokenKey,
  DirectVaultBroker,
  InvalidRequestIdError,
  NotSupportedError,
} from './direct-broker.js';

let dir: string;
let vault: AgeFileVault;
let broker: DirectVaultBroker;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'aziz-direct-broker-'));
  const { identity } = await AgeFileVault.generateIdentity();
  vault = AgeFileVault.create({ filePath: join(dir, 'secrets.age'), identity });
  broker = new DirectVaultBroker(vault);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('accountTokenKey', () => {
  it('namespaces a broker account under ACCOUNT_', () => {
    expect(accountTokenKey('notion')).toBe('ACCOUNT_NOTION_TOKEN');
    expect(accountTokenKey('linear')).toBe('ACCOUNT_LINEAR_TOKEN');
  });
});

describe('beginConnect', () => {
  it('never returns a real URL -- there is no automated OAuth flow', async () => {
    const { authUrl, requestId } = await broker.beginConnect('agent:leo', 'github');
    expect(authUrl).toBe('');
    expect(requestId.length).toBeGreaterThan(0);
  });
});

describe('checkConnect', () => {
  it('is pending before the token exists in the vault', async () => {
    const { requestId } = await broker.beginConnect('agent:leo', 'notion');
    const account = await broker.checkConnect(requestId);
    expect(account).toEqual({ app: 'notion', entity: 'agent:leo', status: 'pending' });
  });

  it('is connected once ACCOUNT_<APP>_TOKEN is stored -- the aziz connect account convention', async () => {
    const { requestId } = await broker.beginConnect('agent:leo', 'notion');
    await vault.set('ACCOUNT_NOTION_TOKEN', 'secret_realtoken');
    const account = await broker.checkConnect(requestId);
    expect(account).toEqual({ app: 'notion', entity: 'agent:leo', status: 'connected' });
  });

  it('stays pending for a bare <APP>_TOKEN: an infrastructure key is not a broker account', async () => {
    // `aziz connect github --pat` writes GITHUB_PAT, and older/other code
    // writes GITHUB_TOKEN-shaped keys. Neither is an account an operator
    // connected through the broker convention, and reporting one as such would
    // make `account_request` tell the model "github is already connected".
    const { requestId } = await broker.beginConnect('agent:leo', 'github');
    await vault.set('GITHUB_TOKEN', 'ghp_realtoken');
    expect((await broker.checkConnect(requestId)).status).toBe('pending');
  });

  it('round-trips an entity that itself contains a colon', async () => {
    const { requestId } = await broker.beginConnect('agent:leo', 'slack');
    const account = await broker.checkConnect(requestId);
    expect(account.entity).toBe('agent:leo');
    expect(account.app).toBe('slack');
  });

  it('rejects a requestId it did not issue', async () => {
    await expect(broker.checkConnect('not-a-real-id')).rejects.toThrow(InvalidRequestIdError);
  });
});

describe('listAccounts', () => {
  it('lists ONLY the ACCOUNT_ prefixed keys, and maps each back to its app', async () => {
    await vault.set('ACCOUNT_NOTION_TOKEN', 'secret_x');
    await vault.set('ACCOUNT_LINEAR_TOKEN', 'lin_x');
    // Everything below is the agent's own infrastructure, not a broker
    // account: its mouth, its git identity, its login, its journal key.
    await vault.set('SLACK_BOT_TOKEN', 'xoxb-x');
    await vault.set('SLACK_APP_TOKEN', 'xapp-x');
    await vault.set('GITHUB_TOKEN', 'ghp_x');
    await vault.set('CLAUDE_OAUTH_TOKEN', 'sk-ant-oat-x');
    await vault.set('JOURNAL_HMAC_KEY', 'deadbeef');

    const accounts = await broker.listAccounts('agent:leo');
    expect(accounts.map((a) => a.app).sort()).toEqual(['linear', 'notion']);
    expect(accounts.every((a) => a.status === 'connected' && a.entity === 'agent:leo')).toBe(true);
  });

  it('is empty for a vault holding nothing but infrastructure credentials', async () => {
    await vault.set('SLACK_BOT_TOKEN', 'xoxb-x');
    await vault.set('GITHUB_TOKEN', 'ghp_x');
    expect(await broker.listAccounts('agent:leo')).toEqual([]);
  });

  it('is empty for a vault with no tokens', async () => {
    expect(await broker.listAccounts('agent:leo')).toEqual([]);
  });
});

describe('revoke', () => {
  it('deletes the token, after which checkConnect reports pending again', async () => {
    await vault.set('ACCOUNT_NOTION_TOKEN', 'secret_x');
    await broker.revoke('agent:leo', 'notion');
    expect(await vault.has('ACCOUNT_NOTION_TOKEN')).toBe(false);

    const { requestId } = await broker.beginConnect('agent:leo', 'notion');
    expect((await broker.checkConnect(requestId)).status).toBe('pending');
  });

  it('never touches an infrastructure credential that merely shares the app name', async () => {
    await vault.set('GITHUB_TOKEN', 'ghp_x');
    await broker.revoke('agent:leo', 'github');
    expect(await vault.has('GITHUB_TOKEN')).toBe(true);
  });

  it('is a no-op, not an error, for an app that was never connected', async () => {
    await expect(broker.revoke('agent:leo', 'notion')).resolves.toBeUndefined();
  });
});

describe('execute', () => {
  it('always throws NotSupportedError -- no hosted broker in phase 4', async () => {
    await vault.set('ACCOUNT_NOTION_TOKEN', 'secret_x');
    await expect(
      broker.execute('agent:leo', 'notion', 'create_page', { title: 'x' }),
    ).rejects.toThrow(NotSupportedError);
    await expect(broker.execute('agent:leo', 'notion', 'create_page', {})).rejects.toThrow(
      /aziz connect account <agent> notion/,
    );
  });
});
