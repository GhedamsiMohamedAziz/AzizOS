/**
 * The designated-responder rule and its helpers (phase 5, volet CTO §§1-4).
 *
 * Everything here is a pure function over ids and text, so these are real
 * tests of the real decision — the same code path `AgentRuntime.handleInbound`
 * runs, with no session, no channel and no database in the way. The
 * integration side (the same rules driving a real inbox from real Slack
 * frames) lives in `runtime-peers.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import {
  decideResponder,
  firstHumanApprover,
  isPeerUser,
  legacyPeerAllowUsers,
  peerByUserId,
  peerThreadKey,
  type PeerAgent,
} from './peers.js';

const SELF = 'U0LEO';
const PEER = 'U0ABED';
const OTHER_PEER = 'U0MARIE';
const HUMAN = 'U0AZIZ';

const PEERS: PeerAgent[] = [
  { name: 'abedaziz', user_id: PEER },
  { name: 'marie', user_id: OTHER_PEER },
];

describe('decideResponder — no arbitration needed', () => {
  it('answers everything when no peer is declared', () => {
    expect(
      decideResponder({
        kind: 'mention',
        mentions: [SELF],
        rootMentions: null,
        peerUserIds: [],
        selfUserId: SELF,
        threadWasAddressed: false,
      }),
    ).toEqual({ respond: true, reason: 'not_arbitrated' });
  });

  it('never arbitrates a DM, an ambient message or an action', () => {
    for (const kind of ['dm', 'ambient', 'action'] as const) {
      expect(
        decideResponder({
          kind,
          mentions: [PEER],
          rootMentions: [PEER],
          peerUserIds: [PEER],
          selfUserId: SELF,
          threadWasAddressed: false,
        }).reason,
      ).toBe('not_arbitrated');
    }
  });
});

describe('decideResponder — a named subset answers, and only it', () => {
  it('answers when this agent is among the mentioned agents', () => {
    expect(
      decideResponder({
        kind: 'mention',
        mentions: [SELF, PEER],
        rootMentions: null,
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: false,
      }),
    ).toEqual({ respond: true, reason: 'mentioned' });
  });

  it('stays quiet when only a peer was named, even in a thread it owns', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [PEER],
        rootMentions: [SELF],
        peerUserIds: [PEER, OTHER_PEER],
        selfUserId: SELF,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: false, reason: 'not_mentioned' });
  });

  it('ignores mentions of humans: naming a human is not naming an agent', () => {
    // `@aziz peux-tu regarder ?` in a thread whose root asked THIS agent: the
    // human mention must not be read as "a subset was named", or the thread
    // owner would go silent because someone said a colleague's name.
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [HUMAN],
        rootMentions: [SELF],
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: true, reason: 'primary', primary: SELF });
  });
});

describe('decideResponder — the root message designates the primary', () => {
  it('answers when it is the FIRST agent mentioned in the root', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: [SELF, PEER],
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: true, reason: 'primary', primary: SELF });
  });

  it('defers when a peer was mentioned first in the root', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: [PEER, SELF],
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: false, reason: 'not_primary', primary: PEER });
  });

  it('skips human mentions when looking for the root primary', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: [HUMAN, PEER, SELF],
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: false,
      }),
    ).toEqual({ respond: false, reason: 'not_primary', primary: PEER });
  });
});

describe('decideResponder — documented fallbacks', () => {
  it('answers as the thread owner when the root is unknown', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: null,
        peerUserIds: [PEER],
        selfUserId: SELF,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: true, reason: 'fallback_owner' });
  });

  it('answers in degraded mode when nothing at all is computable', () => {
    // Silence would read as a broken bot; two answers is only a nuisance.
    expect(
      decideResponder({
        kind: 'mention',
        mentions: undefined,
        rootMentions: [HUMAN],
        peerUserIds: [PEER],
        selfUserId: undefined,
        threadWasAddressed: false,
      }).respond,
    ).toBe(true);
  });
});

describe('decideResponder — without a known self id', () => {
  it("reads kind 'mention' as 'I was mentioned' (Slack only delivers app_mention to the named bot)", () => {
    expect(
      decideResponder({
        kind: 'mention',
        mentions: [SELF, PEER],
        rootMentions: null,
        peerUserIds: [PEER],
        selfUserId: undefined,
        threadWasAddressed: false,
      }),
    ).toEqual({ respond: true, reason: 'mentioned' });
  });

  it('defers a bare reply whose root named a peer, in a thread it never owned', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: [PEER],
        peerUserIds: [PEER],
        selfUserId: undefined,
        threadWasAddressed: false,
      }),
    ).toEqual({ respond: false, reason: 'not_primary', primary: PEER });
  });

  it('keeps a thread it owns even when the root also named a peer', () => {
    expect(
      decideResponder({
        kind: 'thread_reply',
        mentions: [],
        rootMentions: [PEER],
        peerUserIds: [PEER],
        selfUserId: undefined,
        threadWasAddressed: true,
      }),
    ).toEqual({ respond: true, reason: 'fallback_owner', primary: PEER });
  });
});

describe('peerThreadKey', () => {
  it('is the thread when there is one, the message itself otherwise', () => {
    expect(peerThreadKey('1515011500.000001', '1515011530.000002')).toBe('1515011500.000001');
    expect(peerThreadKey(null, '1515011530.000002')).toBe('1515011530.000002');
    expect(peerThreadKey(undefined, '1515011530.000002')).toBe('1515011530.000002');
  });
});

describe('peer helpers', () => {
  it('recognizes a declared peer and names it', () => {
    expect(isPeerUser(PEER, PEERS)).toBe(true);
    expect(isPeerUser(HUMAN, PEERS)).toBe(false);
    expect(peerByUserId(PEER, PEERS)?.name).toBe('abedaziz');
    expect(peerByUserId(HUMAN, PEERS)).toBeUndefined();
  });

  it('picks the first NON-peer allow_users id as the approver', () => {
    expect(firstHumanApprover([PEER, HUMAN], PEERS)).toBe(HUMAN);
    expect(firstHumanApprover([HUMAN, PEER], PEERS)).toBe(HUMAN);
  });

  it('has no approver when allow_users is empty or holds only peers', () => {
    expect(firstHumanApprover([], PEERS)).toBeUndefined();
    expect(firstHumanApprover([PEER, OTHER_PEER], PEERS)).toBeUndefined();
  });

  it('reports peer ids still listed in allow_users, without removing them', () => {
    const allowUsers = [HUMAN, PEER];
    expect(legacyPeerAllowUsers(allowUsers, PEERS)).toEqual([PEER]);
    // The input is untouched: the host warns, the operator decides.
    expect(allowUsers).toEqual([HUMAN, PEER]);
  });
});
