import { describe, expect, it } from 'vitest';

import {
  buildSlackManifest,
  DishonestManifestError,
  REQUIRED_BIO_DISCLOSURE,
  SLACK_BOT_EVENTS,
  SLACK_BOT_SCOPES,
  type SlackAgentIdentity,
} from './manifest.js';

const HONEST_IDENTITY: SlackAgentIdentity = {
  displayName: 'Leo',
  handle: 'leo',
  bio: `Leo, votre assistant support niveau 1. ${REQUIRED_BIO_DISCLOSURE}.`,
};

describe('buildSlackManifest', () => {
  it('enables Socket Mode and interactivity', () => {
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    expect(manifest.settings.interactivity.is_enabled).toBe(true);
    expect(manifest.settings.org_deploy_enabled).toBe(false);
    expect(manifest.settings.token_rotation_enabled).toBe(false);
  });

  it('requests exactly the minimal bot scopes', () => {
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    expect(manifest.oauth_config.scopes.bot).toEqual([
      'app_mentions:read',
      'chat:write',
      'reactions:read',
      'reactions:write',
      'im:history',
      'im:read',
      'im:write',
      'channels:history',
      'users.profile:write',
      'users:read',
    ]);
    expect(new Set(manifest.oauth_config.scopes.bot).size).toBe(
      manifest.oauth_config.scopes.bot.length,
    );
  });

  it('subscribes to exactly the events translateSlackEvent understands', () => {
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    expect(manifest.settings.event_subscriptions.bot_events).toEqual([
      'app_mention',
      'message.im',
      'message.channels',
    ]);
  });

  it('carries the display name and handle through', () => {
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    expect(manifest.display_information.name).toBe('Leo');
    expect(manifest.features.bot_user.display_name).toBe('leo');
  });

  it('propagates the bio as the app description', () => {
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    expect(manifest.display_information.description).toBe(HONEST_IDENTITY.bio);
  });

  it('never mutates the exported scope/event constant arrays', () => {
    const before = { scopes: [...SLACK_BOT_SCOPES], events: [...SLACK_BOT_EVENTS] };
    const manifest = buildSlackManifest(HONEST_IDENTITY);
    manifest.oauth_config.scopes.bot.push('admin');
    manifest.settings.event_subscriptions.bot_events.push('message.groups');
    expect([...SLACK_BOT_SCOPES]).toEqual(before.scopes);
    expect([...SLACK_BOT_EVENTS]).toEqual(before.events);
  });

  describe('honesty (phase-1 spec §7)', () => {
    it('rejects a bio with no AI disclosure at all', () => {
      expect(() =>
        buildSlackManifest({ ...HONEST_IDENTITY, bio: 'Leo, your friendly colleague.' }),
      ).toThrow(DishonestManifestError);
    });

    it('rejects a bio that claims to be human', () => {
      expect(() =>
        buildSlackManifest({
          ...HONEST_IDENTITY,
          bio: 'Leo, a real human teammate, definitely not a bot.',
        }),
      ).toThrow(DishonestManifestError);
    });

    it('rejects an empty bio', () => {
      expect(() => buildSlackManifest({ ...HONEST_IDENTITY, bio: '' })).toThrow(
        DishonestManifestError,
      );
    });

    it('rejects a near-miss paraphrase that drops the required exact disclosure', () => {
      expect(() =>
        buildSlackManifest({
          ...HONEST_IDENTITY,
          bio: 'An AI agent built on top of Claude models.',
        }),
      ).toThrow(DishonestManifestError);
    });

    it('accepts the disclosure appearing anywhere in a longer bio', () => {
      const manifest = buildSlackManifest({
        ...HONEST_IDENTITY,
        bio: `Support niveau 1. ${REQUIRED_BIO_DISCLOSURE}. Basé à Paris.`,
      });
      expect(manifest.display_information.description).toContain(REQUIRED_BIO_DISCLOSURE);
    });

    it('reports the offending bio on the thrown error', () => {
      try {
        buildSlackManifest({ ...HONEST_IDENTITY, bio: 'nope' });
        expect.unreachable('expected DishonestManifestError');
      } catch (error) {
        expect(error).toBeInstanceOf(DishonestManifestError);
        expect((error as DishonestManifestError).message).toContain('nope');
        expect((error as DishonestManifestError).name).toBe('DishonestManifestError');
      }
    });
  });
});
