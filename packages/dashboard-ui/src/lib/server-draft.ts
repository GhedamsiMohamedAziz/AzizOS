/**
 * The state machine behind `useServerDraft` — "an editor whose content belongs
 * to the operator, and whose server value is only ever a base of comparison".
 *
 * WHY THIS IS NOT AN EFFECT. The pattern it replaces seeded a textarea from a
 * React Query result inside a `useEffect`. Two things go wrong with that, and
 * both cost the operator their text:
 *
 *  1. An effect runs AFTER the commit that rendered the textarea. Between the
 *     render where `data` first arrives and the effect that copies it into
 *     local state, the textarea is on screen, focusable and EMPTY. Anything
 *     typed into that window is overwritten a moment later by the seed, and
 *     the editor then believes the server text is what the operator wrote.
 *  2. Guarding the seed with a `dirty` flag read from the render only narrows
 *     the window; it does not close it, and it silently swallows the case the
 *     guard was supposed to protect — a version genuinely restored elsewhere
 *     never reaches the screen at all.
 *
 * So the value is DERIVED, never seeded: `value` is the draft when there is
 * one and the server value otherwise, computed during render. There is no
 * moment at which the editor shows something the operator did not put there.
 *
 * A REFETCH THAT CHANGES NOTHING IS A NO-OP. `receive` returns the very same
 * state object when it has nothing to say, which is what makes it safe to call
 * during render: the caller can compare by identity and skip the update.
 *
 * A REFETCH THAT CHANGES SOMETHING NEVER OVERWRITES. If the server value moved
 * while a draft was live, it is parked in `incoming` and the UI offers the
 * choice (recharger / garder mon brouillon). The draft stays on screen until
 * the operator decides.
 */

/**
 * A draft attached to one record.
 *
 * `key` identifies the record being edited (an agent name, a workflow id).
 * Switching key is not a conflict — it is a different editor — so the draft is
 * dropped rather than carried across.
 */
export interface DraftState<T> {
  /** The record this draft belongs to. */
  readonly key: string;
  /** The server value the draft is compared against — the base of the diff. */
  readonly base: T;
  /** What the operator typed, or `null` while the editor is untouched. */
  readonly draft: T | null;
  /**
   * A server value that arrived, differs from `base`, and could not be adopted
   * because a draft was in progress. `null` when there is nothing to arbitrate.
   */
  readonly incoming: T | null;
}

/** Compares two server values for "the server said the same thing again". */
export type Equals<T> = (a: T, b: T) => boolean;

/**
 * Fold a server value into the draft state.
 *
 * Returns `previous` UNCHANGED (by identity) when the value carries no news,
 * so callers may run this during render without looping.
 */
export function receive<T>(
  previous: DraftState<T> | null,
  key: string,
  server: T,
  equals: Equals<T>,
): DraftState<T> {
  // First load, or the operator moved to another record: a fresh editor.
  if (previous === null || previous.key !== key) {
    return { key, base: server, draft: null, incoming: null };
  }

  if (equals(server, previous.base)) {
    // The same text again. The only thing this can resolve is a conflict that
    // has gone away (the server moved back to what we were based on).
    return previous.incoming === null ? previous : { ...previous, incoming: null };
  }

  // The server value moved.
  if (previous.draft === null) {
    // Nothing to lose: follow the server.
    return { key, base: server, draft: null, incoming: null };
  }

  if (equals(server, previous.draft)) {
    // The server caught up with what the operator typed (their own save landed,
    // or someone applied the same edit). Adopt it: there is nothing to arbitrate.
    return { key, base: server, draft: null, incoming: null };
  }

  // A real divergence. Park it; the draft stays on screen.
  if (previous.incoming !== null && equals(server, previous.incoming)) return previous;
  return { ...previous, incoming: server };
}

/** Record an edit. The draft is kept verbatim; "dirty" is derived, never latched. */
export function edit<T>(previous: DraftState<T>, value: T): DraftState<T> {
  return { ...previous, draft: value };
}

/** Drop the draft and go back to the server text (« Réinitialiser »). */
export function reset<T>(previous: DraftState<T>): DraftState<T> {
  return previous.draft === null ? previous : { ...previous, draft: null };
}

/** Take the server's version, discarding the draft (« Recharger »). */
export function acceptServer<T>(previous: DraftState<T>): DraftState<T> {
  if (previous.incoming === null) return reset(previous);
  return { key: previous.key, base: previous.incoming, draft: null, incoming: null };
}

/**
 * Keep the draft, rebasing it onto the server's version
 * (« Garder mon brouillon »).
 *
 * The text on screen does not move; what changes is what it will be compared
 * against, so the editor stops reporting a conflict it has already arbitrated
 * and « Enregistrer » now means "overwrite the server's version with mine".
 */
export function keepDraft<T>(previous: DraftState<T>): DraftState<T> {
  if (previous.incoming === null) return previous;
  return {
    key: previous.key,
    base: previous.incoming,
    draft: previous.draft ?? previous.base,
    incoming: null,
  };
}

/**
 * A save succeeded: `value` IS the server state now, so the base moves with it
 * and the editor goes clean without waiting for the refetch to land.
 *
 * `value` is what was SENT, captured when the button was clicked — and the
 * operator keeps typing while the request is in flight. So the draft is only
 * cleared when it still matches what was saved; if it has moved on since, it
 * is kept and simply re-based, because those keystrokes are real unsaved work.
 * Clearing unconditionally would throw them away and, worse, leave the editor
 * claiming to be clean while showing text the server has never seen.
 */
export function saved<T>(previous: DraftState<T>, value: T, equals: Equals<T>): DraftState<T> {
  const stillTyping = previous.draft !== null && !equals(previous.draft, value);
  return {
    key: previous.key,
    base: value,
    draft: stillTyping ? previous.draft : null,
    incoming: null,
  };
}

/** What the editor shows: the draft when there is one, the server value otherwise. */
export function currentValue<T>(state: DraftState<T>): T {
  return state.draft ?? state.base;
}

/** Whether the editor holds something the server does not have. */
export function isDirty<T>(state: DraftState<T>, equals: Equals<T>): boolean {
  return state.draft !== null && !equals(state.draft, state.base);
}
