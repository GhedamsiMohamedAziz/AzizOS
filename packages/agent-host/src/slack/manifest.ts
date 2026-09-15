/**
 * Slack App manifest generator (phase 1, lot E / lot F wiring point).
 *
 * `aziz agent create` writes the object returned here out as
 * `slack-manifest.yaml` (phase-1 spec, decision 8). Kept minimal and
 * Socket-Mode-only: no HTTP request URL, no OAuth redirect, since the agent
 * never runs an inbound webhook.
 */

/** Bio MUST disclose the agent is an AI, per phase-1 spec Révision 2, §7 (honesty). */
export const REQUIRED_BIO_DISCLOSURE = 'Agent IA · powered by Claude';

/** Minimal bot scopes needed to satisfy `SlackChannelPort` end to end. */
export const SLACK_BOT_SCOPES: readonly string[] = [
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
];

/** Events the app subscribes to; matches what `translateSlackEvent` understands. */
export const SLACK_BOT_EVENTS: readonly string[] = [
  'app_mention',
  'message.im',
  'message.channels',
];

export interface SlackAgentIdentity {
  /** Human-facing display name, e.g. "Leo". */
  displayName: string;
  /** Slack handle/username, e.g. "leo". */
  handle: string;
  /** App description/bio. MUST contain {@link REQUIRED_BIO_DISCLOSURE}. */
  bio: string;
}

/** Shape of a Slack App manifest (subset used by AZIZ; YAML-serializable). */
export interface SlackAppManifest {
  display_information: {
    name: string;
    description: string;
  };
  features: {
    bot_user: {
      display_name: string;
      always_online: boolean;
    };
  };
  oauth_config: {
    scopes: {
      bot: string[];
    };
  };
  settings: {
    event_subscriptions: {
      bot_events: string[];
    };
    interactivity: {
      is_enabled: boolean;
    };
    org_deploy_enabled: boolean;
    socket_mode_enabled: boolean;
    token_rotation_enabled: boolean;
  };
}

/** Thrown when the requested identity would produce a dishonest manifest. */
export class DishonestManifestError extends Error {
  constructor(bio: string) {
    super(
      `Slack app bio must disclose it is an AI agent (contain "${REQUIRED_BIO_DISCLOSURE}"), got: ${JSON.stringify(bio)}`,
    );
    this.name = 'DishonestManifestError';
  }
}

/**
 * Builds a Slack App manifest object for the given agent identity.
 *
 * Socket Mode is always enabled, scopes are fixed to
 * {@link SLACK_BOT_SCOPES} (least privilege for `SlackChannelPort`), and the
 * bio is required to disclose the agent is AI-driven (phase-1 spec §7).
 */
export function buildSlackManifest(identity: SlackAgentIdentity): SlackAppManifest {
  if (!identity.bio.includes(REQUIRED_BIO_DISCLOSURE)) {
    throw new DishonestManifestError(identity.bio);
  }

  return {
    display_information: {
      name: identity.displayName,
      description: identity.bio,
    },
    features: {
      bot_user: {
        display_name: identity.handle,
        always_online: true,
      },
    },
    oauth_config: {
      scopes: {
        bot: [...SLACK_BOT_SCOPES],
      },
    },
    settings: {
      event_subscriptions: {
        bot_events: [...SLACK_BOT_EVENTS],
      },
      interactivity: {
        is_enabled: true,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}
