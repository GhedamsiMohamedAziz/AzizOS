/**
 * The draft state machine, exercised on the sequences that actually cost an
 * operator their text.
 *
 * These run in plain Node: the module under test is deliberately free of React
 * so the decisions ("does this refetch overwrite what I typed?") can be tested
 * without a DOM. The React wiring on top of it is exercised for real by the
 * Playwright suite.
 */
import { describe, expect, it } from 'vitest';

import {
  acceptServer,
  currentValue,
  edit,
  isDirty,
  keepDraft,
  receive,
  reset,
  saved,
  type DraftState,
} from './server-draft';

interface Persona {
  persona: string;
  voiceMd: string;
}

const same = (a: Persona, b: Persona): boolean =>
  a.persona === b.persona && a.voiceMd === b.voiceMd;

const server = (persona: string, voiceMd = 'voix'): Persona => ({ persona, voiceMd });

/** The state an editor is in right after its first load. */
function loaded(key = 'agent-1', value = server('persona par défaut')): DraftState<Persona> {
  return receive(null, key, value, same);
}

describe('receive', () => {
  it('seeds from the server on the first load', () => {
    const state = loaded();
    expect(state).toEqual({
      key: 'agent-1',
      base: server('persona par défaut'),
      draft: null,
      incoming: null,
    });
    expect(currentValue(state)).toEqual(server('persona par défaut'));
    expect(isDirty(state, same)).toBe(false);
  });

  it('is a no-op, BY IDENTITY, when a refetch brings the same text back', () => {
    const state = loaded();
    // A fresh object with equal content: exactly what a refetch produces when
    // structural sharing does not kick in.
    const next = receive(state, 'agent-1', server('persona par défaut'), same);
    // Identity matters: `useServerDraft` folds during render and would loop
    // forever if an unchanged echo produced a new object.
    expect(next).toBe(state);
  });

  it('NEVER overwrites a draft when an identical refetch lands', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    // The window-focus refetch: same server text, a brand new object.
    const next = receive(state, 'agent-1', server('persona par défaut'), same);
    expect(next).toBe(state);
    expect(currentValue(next)).toEqual(server('ce que je tape'));
    expect(isDirty(next, same)).toBe(true);
  });

  it('NEVER overwrites a draft when the server text genuinely changed', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    const next = receive(state, 'agent-1', server('restaurée ailleurs'), same);
    // The typed text is still what the editor shows.
    expect(currentValue(next)).toEqual(server('ce que je tape'));
    // ...and the divergence is parked for the operator to arbitrate.
    expect(next.incoming).toEqual(server('restaurée ailleurs'));
    expect(next.base).toEqual(server('persona par défaut'));
  });

  it('follows the server when the editor is untouched (a restore shows up)', () => {
    const state = loaded();
    const next = receive(state, 'agent-1', server('restaurée ailleurs'), same);
    expect(currentValue(next)).toEqual(server('restaurée ailleurs'));
    expect(next.incoming).toBeNull();
  });

  it('adopts silently when the server catches up with what was typed', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    // The operator's own save landed and the refetch reflects it.
    const next = receive(state, 'agent-1', server('ce que je tape'), same);
    expect(next.base).toEqual(server('ce que je tape'));
    expect(next.draft).toBeNull();
    expect(next.incoming).toBeNull();
    expect(isDirty(next, same)).toBe(false);
  });

  it('drops the draft when the operator switches record', () => {
    let state = loaded('agent-1');
    state = edit(state, server('brouillon agent-1'));
    const next = receive(state, 'agent-2', server('persona agent-2'), same);
    expect(next.key).toBe('agent-2');
    expect(next.draft).toBeNull();
    expect(currentValue(next)).toEqual(server('persona agent-2'));
  });

  it('clears a parked conflict when the server moves back to the base', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    state = receive(state, 'agent-1', server('restaurée ailleurs'), same);
    expect(state.incoming).not.toBeNull();
    const next = receive(state, 'agent-1', server('persona par défaut'), same);
    expect(next.incoming).toBeNull();
    expect(currentValue(next)).toEqual(server('ce que je tape'));
  });

  it('does not churn while the same conflict is re-delivered', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    state = receive(state, 'agent-1', server('restaurée ailleurs'), same);
    const next = receive(state, 'agent-1', server('restaurée ailleurs'), same);
    expect(next).toBe(state);
  });
});

describe('arbitration', () => {
  /** A draft in conflict with a newer server value. */
  function conflicted(): DraftState<Persona> {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    return receive(state, 'agent-1', server('restaurée ailleurs'), same);
  }

  it('« Recharger » takes the server version and drops the draft', () => {
    const next = acceptServer(conflicted());
    expect(currentValue(next)).toEqual(server('restaurée ailleurs'));
    expect(next.incoming).toBeNull();
    expect(isDirty(next, same)).toBe(false);
  });

  it('« Garder mon brouillon » keeps the text and rebases onto the server', () => {
    const next = keepDraft(conflicted());
    // The text on screen does not move...
    expect(currentValue(next)).toEqual(server('ce que je tape'));
    // ...the conflict is gone...
    expect(next.incoming).toBeNull();
    // ...and saving now means "overwrite the server's newer version".
    expect(next.base).toEqual(server('restaurée ailleurs'));
    expect(isDirty(next, same)).toBe(true);
  });

  it('a later identical refetch does not resurrect an arbitrated conflict', () => {
    const kept = keepDraft(conflicted());
    const next = receive(kept, 'agent-1', server('restaurée ailleurs'), same);
    expect(next).toBe(kept);
    expect(currentValue(next)).toEqual(server('ce que je tape'));
  });
});

describe('reset and saved', () => {
  it('« Réinitialiser » goes back to the server text', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    const next = reset(state);
    expect(currentValue(next)).toEqual(server('persona par défaut'));
    expect(isDirty(next, same)).toBe(false);
  });

  it('a save moves the base, so the editor goes clean without a refetch', () => {
    let state = loaded();
    state = edit(state, server('ce que je tape'));
    const next = saved(state, server('ce que je tape'), same);
    expect(isDirty(next, same)).toBe(false);
    expect(currentValue(next)).toEqual(server('ce que je tape'));
    // And the refetch that follows the save is then a pure no-op.
    expect(receive(next, 'agent-1', server('ce que je tape'), same)).toBe(next);
  });

  it('KEEPS what was typed while the save was in flight', () => {
    let state = loaded();
    // The operator types, clicks Enregistrer -- and keeps typing before the
    // response comes back. `saved` is called with what was SENT, captured at
    // click time, not with what is on screen now.
    state = edit(state, server('première version'));
    const sent = server('première version');
    state = edit(state, server('et une suite tapée pendant la requête'));

    const next = saved(state, sent, same);

    // Those keystrokes are real unsaved work: they stay on screen...
    expect(currentValue(next)).toEqual(server('et une suite tapée pendant la requête'));
    // ...the base moved to what the server now holds...
    expect(next.base).toEqual(sent);
    // ...and the editor still says there is something to save.
    expect(isDirty(next, same)).toBe(true);
  });

  it('does not report a conflict when the refetch of its own save lands afterwards', () => {
    let state = loaded();
    state = edit(state, server('première version'));
    const sent = server('première version');
    state = edit(state, server('et une suite'));
    state = saved(state, sent, same);
    // The invalidation refetch brings back exactly what was saved.
    const next = receive(state, 'agent-1', sent, same);
    expect(next).toBe(state);
    expect(currentValue(next)).toEqual(server('et une suite'));
  });
});

describe('isDirty', () => {
  it('is false when the draft was typed back to the server text', () => {
    let state = loaded();
    state = edit(state, server('autre chose'));
    state = edit(state, server('persona par défaut'));
    expect(isDirty(state, same)).toBe(false);
  });
});
