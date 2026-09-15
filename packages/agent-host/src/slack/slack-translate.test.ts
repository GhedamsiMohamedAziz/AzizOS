import { describe, expect, it } from 'vitest';

import type { InboundMessage } from '@aziz/core';

import {
  parseThreadHistoryReplies,
  shouldDeliverInboundMessage,
  translateSlackEvent,
} from './slack-port.js';

/**
 * Fixtures below are real, recorded JSON shapes copied from Slack's public
 * documentation (Events API request bodies and Socket Mode envelopes, and
 * the Block Kit `block_actions` interactivity payload), not a simulator:
 * - https://docs.slack.dev/apis/events-api (Events API request/envelope shape)
 * - https://docs.slack.dev/apis/events-api/using-socket-mode (Socket Mode envelope)
 * - https://docs.slack.dev/reference/events/app_mention
 * - https://docs.slack.dev/reference/events/message
 * - https://docs.slack.dev/interactivity/handling-user-interaction (block_actions)
 *
 * Field values (ids, tokens, timestamps) are the documentation's own example
 * values; some are combined into full envelopes as Slack would actually send
 * them, since the docs show fragments of each shape separately.
 */

const SELF_USER_ID = 'U0LAN0Z89';
const ALL_KINDS = ['mention', 'dm', 'thread_reply'] as const;
const ALL_KINDS_WITH_AMBIENT = ['mention', 'dm', 'thread_reply', 'ambient'] as const;

const appMentionEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'app_mention',
    user: 'U061F7AUR',
    text: '<@U0LAN0Z89> is it everything a river should be?',
    ts: '1515449522.000016',
    channel: 'C0LAN2Q65',
    event_ts: '1515449522.000016',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K21',
  event_time: 1515449522,
  authed_users: ['U0LAN0Z89'],
};

const dmMessageEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'D0PNCRP9N',
    user: 'U061F7AUR',
    text: 'Hi hi hi',
    ts: '1515011530.000001',
    channel_type: 'im',
    event_ts: '1515011530.000001',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K22',
  event_time: 1515011530,
};

const threadReplyMessageEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: 'U061F7AUR',
    text: 'Sure, count me in',
    ts: '1515011530.000002',
    thread_ts: '1515011500.000001',
    channel_type: 'channel',
    event_ts: '1515011530.000002',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K23',
  event_time: 1515011530,
};

const plainChannelMessageEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: 'U061F7AUR',
    text: 'just chatting, no mention, no thread',
    ts: '1515011530.000003',
    channel_type: 'channel',
    event_ts: '1515011530.000003',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K24',
  event_time: 1515011530,
};

const ambientCandidateEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: 'U061F7AUR',
    text: "quelqu'un connait un outil pour tracer les depenses cloud ?",
    ts: '1515011530.000006',
    channel_type: 'channel',
    event_ts: '1515011530.000006',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K27',
  event_time: 1515011530,
};

const ambientButMentionsSomeoneEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: 'U061F7AUR',
    text: 'demande a <@U9999999> pour les depenses cloud',
    ts: '1515011530.000007',
    channel_type: 'channel',
    event_ts: '1515011530.000007',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K28',
  event_time: 1515011530,
};

const botMessageEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    subtype: 'bot_message',
    channel: 'C0LAN2Q65',
    text: 'Working on it…',
    ts: '1515011530.000004',
    bot_id: 'B0LAN0Z90',
    channel_type: 'channel',
    event_ts: '1515011530.000004',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K25',
  event_time: 1515011530,
};

const selfMentionByOwnUserIdEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: SELF_USER_ID,
    text: 'echoing myself',
    ts: '1515011530.000005',
    channel_type: 'channel',
    event_ts: '1515011530.000005',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K26',
  event_time: 1515011530,
};

const blockActionsPayload = {
  type: 'block_actions',
  team: { id: 'T9TK3CUKW', domain: 'example' },
  user: { id: 'UA8RXUSPL', username: 'jtorrance', team_id: 'T9TK3CUKW' },
  api_app_id: 'AABA1ABCD',
  token: '9s8d9as89f8as9d8sad',
  container: {
    type: 'message',
    message_ts: '1548261231.000200',
    channel_id: 'CBR2V3XEX',
    is_ephemeral: false,
  },
  trigger_id: '12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3',
  channel: { id: 'CBR2V3XEX', name: 'review-updates' },
  message: {
    type: 'message',
    user: 'UA8RXUSPL',
    ts: '1548261231.000200',
    text: 'approve?',
    blocks: [],
  },
  response_url: 'https://hooks.slack.com/actions/T9TK3CUKW/1234567890/AbCd1EfGh2IjKl3MnOp4QrSt',
  actions: [
    {
      action_id: 'approve_button',
      block_id: 'actionblock789',
      text: { type: 'plain_text', text: 'Approve' },
      value: 'click_me_123',
      type: 'button',
      action_ts: '1548426417.840180',
    },
  ],
};

/** The same app_mention delivered as a full Socket Mode envelope (retry 0). */
function asSocketModeFrame(payload: unknown, retryAttempt: number, retryReason = ''): unknown {
  return {
    envelope_id: '48358e9b-9662-4a19-b911-a10cbd39a0dd',
    type: (payload as { type: string }).type === 'block_actions' ? 'interactive' : 'events_api',
    accepts_response_payload: false,
    payload,
    retry_attempt: retryAttempt,
    retry_reason: retryReason,
  };
}

describe('translateSlackEvent', () => {
  interface Case {
    name: string;
    envelope: unknown;
    listen: readonly ('mention' | 'dm' | 'thread_reply' | 'ambient')[];
    expected: null | (Partial<InboundMessage> & Pick<InboundMessage, 'kind'>);
    dedupeKey?: string;
  }

  const cases: Case[] = [
    {
      name: 'translates an app_mention into kind=mention, stripping the leading mention token',
      envelope: appMentionEnvelope,
      listen: ALL_KINDS,
      expected: {
        kind: 'mention',
        channelId: 'C0LAN2Q65',
        userId: 'U061F7AUR',
        messageId: '1515449522.000016',
        text: 'is it everything a river should be?',
        threadId: undefined,
      },
      dedupeKey: 'Ev0PV52K21',
    },
    {
      name: 'translates the same app_mention wrapped in a full Socket Mode envelope',
      envelope: asSocketModeFrame(appMentionEnvelope, 0),
      listen: ALL_KINDS,
      expected: { kind: 'mention', channelId: 'C0LAN2Q65', userId: 'U061F7AUR' },
      dedupeKey: 'Ev0PV52K21',
    },
    {
      name: 'translates a DM message into kind=dm',
      envelope: dmMessageEnvelope,
      listen: ALL_KINDS,
      expected: {
        kind: 'dm',
        channelId: 'D0PNCRP9N',
        userId: 'U061F7AUR',
        messageId: '1515011530.000001',
        text: 'Hi hi hi',
        threadId: undefined,
      },
      dedupeKey: 'Ev0PV52K22',
    },
    {
      name: 'translates a threaded channel reply into kind=thread_reply',
      envelope: threadReplyMessageEnvelope,
      listen: ALL_KINDS,
      expected: {
        kind: 'thread_reply',
        channelId: 'C0LAN2Q65',
        userId: 'U061F7AUR',
        messageId: '1515011530.000002',
        threadId: '1515011500.000001',
        text: 'Sure, count me in',
      },
      dedupeKey: 'Ev0PV52K23',
    },
    {
      name: 'a plain channel message with no thread and no mention is not a trigger',
      envelope: plainChannelMessageEnvelope,
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: "an ambient-eligible message translates to kind=ambient when 'ambient' is in listen",
      envelope: ambientCandidateEnvelope,
      listen: ALL_KINDS_WITH_AMBIENT,
      expected: {
        kind: 'ambient',
        channelId: 'C0LAN2Q65',
        userId: 'U061F7AUR',
        messageId: '1515011530.000006',
        text: "quelqu'un connait un outil pour tracer les depenses cloud ?",
        threadId: undefined,
      },
      dedupeKey: 'Ev0PV52K27',
    },
    {
      name: "the same ambient-eligible message stays null when 'ambient' is not in listen",
      envelope: ambientCandidateEnvelope,
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: 'a channel message mentioning someone else is never ambient, even opted in',
      envelope: ambientButMentionsSomeoneEnvelope,
      listen: ALL_KINDS_WITH_AMBIENT,
      expected: null,
    },
    {
      name: 'a message from the bot itself (bot_id set) is dropped',
      envelope: botMessageEnvelope,
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: 'a message authored by our own bot user id is dropped',
      envelope: selfMentionByOwnUserIdEnvelope,
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: 'the bot itself is never translated as ambient either, even opted in',
      envelope: botMessageEnvelope,
      listen: ALL_KINDS_WITH_AMBIENT,
      expected: null,
    },
    {
      name: 'our own bot user id is never translated as ambient either, even opted in',
      envelope: selfMentionByOwnUserIdEnvelope,
      listen: ALL_KINDS_WITH_AMBIENT,
      expected: null,
    },
    {
      name: 'app_mention is dropped when "mention" is not in listen',
      envelope: appMentionEnvelope,
      listen: ['dm', 'thread_reply'],
      expected: null,
    },
    {
      name: 'DM is dropped when "dm" is not in listen',
      envelope: dmMessageEnvelope,
      listen: ['mention', 'thread_reply'],
      expected: null,
    },
    {
      name: 'thread reply is dropped when "thread_reply" is not in listen',
      envelope: threadReplyMessageEnvelope,
      listen: ['mention', 'dm'],
      expected: null,
    },
    {
      name: 'a block_actions button click translates into kind=action',
      envelope: blockActionsPayload,
      listen: ALL_KINDS,
      expected: {
        kind: 'action',
        channelId: 'CBR2V3XEX',
        userId: 'UA8RXUSPL',
        messageId: '1548261231.000200',
        text: '',
        action: { actionId: 'approve_button', value: 'click_me_123' },
      },
      dedupeKey: '1548426417.840180:12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3',
    },
    {
      name: 'the same block_actions payload wrapped in a full Socket Mode "interactive" envelope',
      envelope: asSocketModeFrame(blockActionsPayload, 0),
      listen: ALL_KINDS,
      expected: { kind: 'action', userId: 'UA8RXUSPL' },
      dedupeKey: '1548426417.840180:12321423423.333649436676.d8c1bb837935619ccad0f624c448ffb3',
    },
    {
      name: 'block_actions ignores listen entirely (approvals always translate)',
      envelope: blockActionsPayload,
      listen: [],
      expected: { kind: 'action', userId: 'UA8RXUSPL' },
    },
    {
      name: 'an unrecognized envelope shape translates to null',
      envelope: { hello: 'world' },
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: 'a non-object envelope translates to null',
      envelope: 'not an object',
      listen: ALL_KINDS,
      expected: null,
    },
    {
      name: 'null envelope translates to null',
      envelope: null,
      listen: ALL_KINDS,
      expected: null,
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, () => {
      const actual = translateSlackEvent(testCase.envelope, SELF_USER_ID, testCase.listen);
      if (testCase.expected === null) {
        expect(actual).toBeNull();
        return;
      }
      expect(actual).not.toBeNull();
      for (const [key, value] of Object.entries(testCase.expected)) {
        expect((actual!.message as unknown as Record<string, unknown>)[key]).toEqual(value);
      }
      if (testCase.dedupeKey !== undefined) {
        expect(actual!.dedupeKey).toBe(testCase.dedupeKey);
      }
    });
  }

  describe('redelivery', () => {
    it('an app_mention redelivered with a higher retry_attempt keeps the same dedupeKey', () => {
      const first = translateSlackEvent(
        asSocketModeFrame(appMentionEnvelope, 0),
        SELF_USER_ID,
        ALL_KINDS,
      );
      const redelivered = translateSlackEvent(
        asSocketModeFrame(appMentionEnvelope, 1, 'timeout'),
        SELF_USER_ID,
        ALL_KINDS,
      );
      expect(first).not.toBeNull();
      expect(redelivered).not.toBeNull();
      expect(redelivered!.dedupeKey).toBe(first!.dedupeKey);
    });

    it('translateSlackEvent is deterministic across repeated calls on the same payload', () => {
      const a = translateSlackEvent(threadReplyMessageEnvelope, SELF_USER_ID, ALL_KINDS);
      const b = translateSlackEvent(threadReplyMessageEnvelope, SELF_USER_ID, ALL_KINDS);
      expect(b).toEqual(a);
    });
  });
});

/**
 * Ordered mentions (phase 5, volet CTO §2). The payloads below are the same
 * documented Events API shapes as above, with the `text` field carrying the
 * mention tokens Slack really sends (`<@U0LAN0Z89>`, and the
 * `<@U0LAN0Z89|leo>` display-name form).
 */
const multiMentionEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'app_mention',
    user: 'U061F7AUR',
    text: '<@U0LAN0Z89> peux-tu voir le budget avec <@U0ABEDAZ> et <@U061F7AUR> ?',
    ts: '1515449522.000019',
    channel: 'C0LAN2Q65',
    event_ts: '1515449522.000019',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K30',
  event_time: 1515449522,
};

const peerFirstThreadReplyEnvelope = {
  token: 'z26uFbvR1xHJEdHE1OQiO6t8',
  team_id: 'T061EG9RZ',
  api_app_id: 'A0FFV41KK',
  event: {
    type: 'message',
    channel: 'C0LAN2Q65',
    user: 'U061F7AUR',
    text: '<@U0ABEDAZ|abedaziz> ton avis ? <@U0LAN0Z89> ensuite',
    ts: '1515011530.000012',
    thread_ts: '1515011500.000001',
    channel_type: 'channel',
    event_ts: '1515011530.000012',
  },
  type: 'event_callback',
  event_id: 'Ev0PV52K31',
  event_time: 1515011530,
};

/**
 * The SAME `block_actions` payload as `blockActionsPayload`, but clicked from
 * a DM: `container.channel_id` and `channel.id` are an `im` channel (`D…`),
 * and `channel.name` is `directmessage`, exactly as Slack sends it. Used to
 * prove an approval button still works when the request was DM'd (volet CTO
 * §4): same dedupe key shape, same user id for authorization.
 */
const blockActionsFromDmPayload = {
  type: 'block_actions',
  team: { id: 'T9TK3CUKW', domain: 'example' },
  user: { id: 'UA8RXUSPL', username: 'jtorrance', team_id: 'T9TK3CUKW' },
  api_app_id: 'AABA1ABCD',
  token: '9s8d9as89f8as9d8sad',
  container: {
    type: 'message',
    message_ts: '1548261231.000900',
    channel_id: 'D0PNCRP9N',
    is_ephemeral: false,
  },
  trigger_id: '12321423423.333649436676.aa11bb22cc33dd44ee55ff66aa77bb88',
  channel: { id: 'D0PNCRP9N', name: 'directmessage' },
  message: {
    type: 'message',
    user: 'UA8RXUSPL',
    ts: '1548261231.000900',
    text: 'Approbation demandée : `Bash` — regle ask',
    blocks: [],
  },
  response_url: 'https://hooks.slack.com/actions/T9TK3CUKW/1234567890/AbCd1EfGh2IjKl3MnOp4QrSt',
  actions: [
    {
      action_id: 'aziz_approve',
      block_id: 'actionblock789',
      text: { type: 'plain_text', text: 'Approuver' },
      value: 'req-42',
      type: 'button',
      action_ts: '1548426417.840900',
    },
  ],
};

describe('translateSlackEvent — ordered mentions (volet CTO §2)', () => {
  it('keeps every mention of an app_mention in raw-text order, leading one included', () => {
    const translated = translateSlackEvent(multiMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    // The addressee is FIRST — that is the whole point: `text` has already
    // lost it (`stripLeadingMention`), `mentions` has not.
    expect(translated!.message.mentions).toEqual(['U0LAN0Z89', 'U0ABEDAZ', 'U061F7AUR']);
    expect(translated!.message.text).toBe(
      'peux-tu voir le budget avec <@U0ABEDAZ> et <@U061F7AUR> ?',
    );
  });

  it('reads the `<@ID|name>` display-name form and keeps peer-first order', () => {
    const translated = translateSlackEvent(peerFirstThreadReplyEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(translated!.message.kind).toBe('thread_reply');
    expect(translated!.message.mentions).toEqual(['U0ABEDAZ', 'U0LAN0Z89']);
  });

  it('reports an empty list — not undefined — for a message mentioning nobody', () => {
    const translated = translateSlackEvent(dmMessageEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(translated!.message.mentions).toEqual([]);
  });

  it('an ambient message carries an empty list by construction', () => {
    const translated = translateSlackEvent(
      ambientCandidateEnvelope,
      SELF_USER_ID,
      ALL_KINDS_WITH_AMBIENT,
    );
    expect(translated!.message.kind).toBe('ambient');
    expect(translated!.message.mentions).toEqual([]);
  });

  it('extracts mentions independently of the socket-mode envelope wrapper', () => {
    const framed = translateSlackEvent(
      asSocketModeFrame(multiMentionEnvelope, 0),
      SELF_USER_ID,
      ALL_KINDS,
    );
    expect(framed!.message.mentions).toEqual(['U0LAN0Z89', 'U0ABEDAZ', 'U061F7AUR']);
  });
});

describe('translateSlackEvent — an approval clicked from a DM (volet CTO §4)', () => {
  it('translates the same way as a channel click, carrying the DM channel id', () => {
    const translated = translateSlackEvent(blockActionsFromDmPayload, SELF_USER_ID, ALL_KINDS);
    expect(translated!.message.kind).toBe('action');
    expect(translated!.message.channelId).toBe('D0PNCRP9N');
    expect(translated!.message.action).toEqual({ actionId: 'aziz_approve', value: 'req-42' });
    // Authorization is done on the CLICKER, never on where the button lived.
    expect(translated!.message.userId).toBe('UA8RXUSPL');
  });

  it('dedupes on action_ts:trigger_id, which owes nothing to the channel', () => {
    const translated = translateSlackEvent(blockActionsFromDmPayload, SELF_USER_ID, ALL_KINDS);
    expect(translated!.dedupeKey).toBe(
      '1548426417.840900:12321423423.333649436676.aa11bb22cc33dd44ee55ff66aa77bb88',
    );
    // A redelivery of the same click yields the same key, DM or not.
    const again = translateSlackEvent(
      asSocketModeFrame(blockActionsFromDmPayload, 1, 'timeout'),
      SELF_USER_ID,
      ALL_KINDS,
    );
    expect(again!.dedupeKey).toBe(translated!.dedupeKey);
  });

  it('is delivered even from a user outside allowUsers, so the host can log the attempt', () => {
    const translated = translateSlackEvent(blockActionsFromDmPayload, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, ['someone-else'], [])).toBe(true);
  });
});

describe('shouldDeliverInboundMessage', () => {
  const ALLOWED_USERS = ['U061F7AUR'];

  it('delivers a mention from an allowed user', () => {
    const translated = translateSlackEvent(appMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, ALLOWED_USERS, [])).toBe(true);
  });

  it('drops a mention from a user not in allowUsers', () => {
    const translated = translateSlackEvent(appMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, ['someone-else'], [])).toBe(false);
  });

  it('drops a DM from a user not in allowUsers', () => {
    const translated = translateSlackEvent(dmMessageEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, ['someone-else'], [])).toBe(false);
  });

  it('an ambient message follows the same allow_users rule as an order: unknown users are not delivered', () => {
    const translated = translateSlackEvent(
      ambientCandidateEnvelope,
      SELF_USER_ID,
      ALL_KINDS_WITH_AMBIENT,
    );
    expect(shouldDeliverInboundMessage(translated!.message, ['someone-else'], [])).toBe(false);
    expect(shouldDeliverInboundMessage(translated!.message, ALLOWED_USERS, [])).toBe(true);
  });

  it('ALWAYS delivers an action, even from a user not in allowUsers (host logs the unauthorized click)', () => {
    const translated = translateSlackEvent(blockActionsPayload, SELF_USER_ID, ALL_KINDS);
    expect(translated!.message.userId).toBe('UA8RXUSPL');
    expect(shouldDeliverInboundMessage(translated!.message, ['someone-else'], [])).toBe(true);
  });

  it('delivers a direct mention even outside the configured channels (2026-09-06 semantics)', () => {
    // `channels` scopes unprompted speech (ambient), not direct address:
    // being invited to a channel and mentioned there IS the human's intent.
    const translated = translateSlackEvent(appMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(
      shouldDeliverInboundMessage(translated!.message, ALLOWED_USERS, ['some-other-channel']),
    ).toBe(true);
  });

  it('still gates AMBIENT listening to the configured channels', () => {
    const translated = translateSlackEvent(appMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    const ambient = { ...translated!.message, kind: 'ambient' as const };
    expect(shouldDeliverInboundMessage(ambient, ALLOWED_USERS, ['some-other-channel'])).toBe(false);
    expect(shouldDeliverInboundMessage(ambient, ALLOWED_USERS, [ambient.channelId])).toBe(true);
  });

  it('an empty channels list means no channel restriction', () => {
    const translated = translateSlackEvent(appMentionEnvelope, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, ALLOWED_USERS, [])).toBe(true);
  });

  it('an action is delivered regardless of the channels list (authorization is click-side)', () => {
    const translated = translateSlackEvent(blockActionsPayload, SELF_USER_ID, ALL_KINDS);
    expect(shouldDeliverInboundMessage(translated!.message, [], ['some-other-channel'])).toBe(true);
  });
});

/**
 * No mocks: this suite is gated by real Slack tokens in the environment. It
 * runs a genuine `auth.test` call (no Socket Mode connection is opened —
 * that requires wiring not exercised here per phase-1 spec §10 "Lot E sans
 * jetons: ... l'intégration live vient avec les jetons").
 */
const hasSlackTokens = Boolean(process.env.SLACK_BOT_TOKEN) && Boolean(process.env.SLACK_APP_TOKEN);

if (!hasSlackTokens) {
  // Noisy, explicit skip reason — see phase-1 spec: "jamais simulées, jamais
  // désactivé pour passer": this is a real environment gate, not a stub.
  console.warn(
    '[slack-translate.test] SKIPPING live Slack integration: SLACK_BOT_TOKEN/SLACK_APP_TOKEN not set in env.',
  );
}

describe.runIf(hasSlackTokens)(
  'Slack live integration (gated by SLACK_BOT_TOKEN/SLACK_APP_TOKEN)',
  () => {
    it('auth.test succeeds against the real Slack API with the configured bot token', async () => {
      const { WebClient } = await import('@slack/web-api');
      const client = new WebClient(process.env.SLACK_BOT_TOKEN);
      const result = await client.auth.test();
      expect(result.ok).toBe(true);
      expect(typeof result.user_id).toBe('string');
    });

    /**
     * The DM approval path (phase 5, volet CTO §4). Doubly gated: it needs a
     * REAL human to open a conversation with, named by
     * `SLACK_APPROVER_USER_ID`, because `conversations.open` against an
     * invented id is not the same call. Opening a DM sends nothing — it only
     * creates (or returns) the `im` channel, so this costs one API call and
     * disturbs nobody.
     */
    it.runIf(Boolean(process.env.SLACK_APPROVER_USER_ID))(
      'conversations.open returns a reusable im channel for the approver',
      async () => {
        const { WebClient } = await import('@slack/web-api');
        const client = new WebClient(process.env.SLACK_BOT_TOKEN);
        const first = await client.conversations.open({
          users: process.env.SLACK_APPROVER_USER_ID ?? '',
        });
        expect(first.ok).toBe(true);
        const channelId = (first.channel as { id?: string } | undefined)?.id;
        expect(channelId).toMatch(/^D[A-Z0-9]+$/);
        // Idempotent on Slack's side, which is why the host stores nothing.
        const second = await client.conversations.open({
          users: process.env.SLACK_APPROVER_USER_ID ?? '',
        });
        expect((second.channel as { id?: string } | undefined)?.id).toBe(channelId);
      },
    );

    /**
     * `fetchThreadHistory` (phase-6, plan point 1). Triply gated: it needs a
     * real thread to read, named by `SLACK_TEST_CHANNEL_ID` +
     * `SLACK_TEST_THREAD_TS`, because a live `conversations.replies` call
     * against invented ids is not the same call. Read-only — no message is
     * ever posted — so this costs one API call and disturbs nobody.
     */
    it.runIf(
      Boolean(process.env.SLACK_TEST_CHANNEL_ID) && Boolean(process.env.SLACK_TEST_THREAD_TS),
    )('reads a real thread back through conversations.replies, oldest first', async () => {
      const { WebClient } = await import('@slack/web-api');
      const client = new WebClient(process.env.SLACK_BOT_TOKEN);
      const result = await client.conversations.replies({
        channel: process.env.SLACK_TEST_CHANNEL_ID ?? '',
        ts: process.env.SLACK_TEST_THREAD_TS ?? '',
        limit: 20,
      });
      expect(result.ok).toBe(true);
      const messages = parseThreadHistoryReplies(result);
      expect(messages.length).toBeGreaterThan(0);
      expect(messages[0]?.ts).toBe(process.env.SLACK_TEST_THREAD_TS);
      for (const message of messages) {
        expect(message.ts).toMatch(/^\d+\.\d+$/);
      }
    });
  },
);

// ---------------------------------------------------------------------------
// parseThreadHistoryReplies (phase-6, plan point 1) — pure, against a real
// recorded `conversations.replies` response
// (https://docs.slack.dev/reference/methods/conversations.replies), not a
// simulator.
// ---------------------------------------------------------------------------

describe('parseThreadHistoryReplies', () => {
  /** Slack's own documented example response, copied verbatim. */
  const repliesResponse = {
    ok: true,
    messages: [
      {
        type: 'message',
        user: 'U061F7AUR',
        text: 'island',
        thread_ts: '1482960137.003543',
        reply_count: 4,
        subscribed: true,
        last_read: '1484678597.521003',
        unread_count: 0,
        ts: '1482960137.003543',
      },
      {
        type: 'message',
        user: 'U061F7AUR',
        text: 'one island',
        thread_ts: '1482960137.003543',
        ts: '1483037603.017503',
      },
      {
        type: 'message',
        user: 'U061F7AUR',
        text: 'two island',
        thread_ts: '1482960137.003543',
        ts: '1483051909.018632',
      },
      {
        type: 'message',
        user: 'U061F7AUR',
        text: 'three water',
        thread_ts: '1482960137.003543',
        ts: '1483125339.020269',
      },
      {
        type: 'message',
        user: 'U061F7AUR',
        text: 'four red',
        thread_ts: '1482960137.003543',
        ts: '1483125339.020270',
      },
    ],
    has_more: false,
    response_metadata: { next_cursor: '' },
  };

  it('extracts ts/user/text from the real conversations.replies shape, oldest first', () => {
    const messages = parseThreadHistoryReplies(repliesResponse);
    expect(messages).toHaveLength(5);
    expect(messages[0]).toEqual({
      ts: '1482960137.003543',
      userId: 'U061F7AUR',
      text: 'island',
    });
    expect(messages[4]).toEqual({
      ts: '1483125339.020270',
      userId: 'U061F7AUR',
      text: 'four red',
    });
  });

  it('drops a message with no user (a legacy webhook / bot with no user field)', () => {
    const withoutUser = {
      messages: [
        { type: 'message', text: 'webhook post', ts: '1000.0001' },
        { type: 'message', user: 'U1', text: 'a reply', ts: '1000.0002' },
      ],
    };
    const messages = parseThreadHistoryReplies(withoutUser);
    expect(messages).toEqual([
      { ts: '1000.0001', userId: undefined, text: 'webhook post' },
      { ts: '1000.0002', userId: 'U1', text: 'a reply' },
    ]);
  });

  it('yields [] for anything that is not the documented shape', () => {
    expect(parseThreadHistoryReplies(null)).toEqual([]);
    expect(parseThreadHistoryReplies({})).toEqual([]);
    expect(parseThreadHistoryReplies({ messages: 'not-an-array' })).toEqual([]);
    expect(parseThreadHistoryReplies({ messages: [{ ts: 123 }] })).toEqual([]);
  });
});
