/**
 * `useServerDraft` — the one way this dashboard puts server data into an editor.
 *
 * THE SERVER VALUE IS A BASE OF COMPARISON, NEVER A WRITE. The editor shows the
 * operator's draft when there is one and the server value otherwise, and that
 * choice is made DURING RENDER (see `server-draft.ts` for why an effect loses
 * text). A refetch that changes nothing is a no-op; a refetch that changes
 * something parks the new value in `incoming` and lets the operator arbitrate.
 *
 * Folding during render is what makes the guarantee airtight rather than
 * merely likely: there is no commit in which the editor is on screen holding a
 * value the operator did not put there. `receive` returns its argument
 * unchanged when it has no news, so the render-phase `setState` below settles
 * after exactly one extra pass instead of looping.
 */
import { useCallback, useState } from 'react';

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
  type Equals,
} from '@/lib/server-draft';

export interface ServerDraft<T> {
  /** The server value has arrived; the editor may render. */
  readonly ready: boolean;
  /** What the editor must display: the draft, or the server value. */
  readonly value: T | undefined;
  /** The server value the draft is compared against. */
  readonly base: T | undefined;
  /** The editor holds something the server does not have. */
  readonly dirty: boolean;
  /**
   * A newer, DIFFERENT server value is waiting because a draft is in progress.
   * Show the "modifiée sur le serveur" banner when this is set.
   */
  readonly incoming: T | undefined;
  /** Record an edit. */
  readonly setValue: (value: T) => void;
  /** « Réinitialiser » — drop the draft, show the server value again. */
  readonly discard: () => void;
  /** « Recharger » — take the newer server value, dropping the draft. */
  readonly reload: () => void;
  /** « Garder mon brouillon » — keep the text, rebase onto the newer value. */
  readonly keep: () => void;
  /** A save succeeded: this value IS the server state now. */
  readonly markSaved: (value: T) => void;
}

/**
 * @param key   Identifies the record being edited (agent name, workflow name).
 *              Changing it starts a new editor rather than reporting a conflict.
 * @param server The latest server value, `undefined` while it is still loading.
 * @param equals How to tell "the server said the same thing again".
 */
export function useServerDraft<T>(
  key: string,
  server: T | undefined,
  equals: Equals<T>,
): ServerDraft<T> {
  const [state, setState] = useState<DraftState<T> | null>(null);

  // Fold the server value in DURING RENDER. React re-renders immediately when
  // a component sets its own state here, so the value below is already the
  // folded one -- the editor never paints a stale or empty box.
  let current = state;
  if (server !== undefined) {
    const next = receive(state, key, server, equals);
    if (next !== state) {
      setState(next);
      current = next;
    }
  }

  const setValue = useCallback((value: T) => {
    setState((previous) => (previous === null ? previous : edit(previous, value)));
  }, []);
  const discard = useCallback(() => {
    setState((previous) => (previous === null ? previous : reset(previous)));
  }, []);
  const reload = useCallback(() => {
    setState((previous) => (previous === null ? previous : acceptServer(previous)));
  }, []);
  const keep = useCallback(() => {
    setState((previous) => (previous === null ? previous : keepDraft(previous)));
  }, []);
  const markSaved = useCallback(
    (value: T) => {
      setState((previous) => (previous === null ? previous : saved(previous, value, equals)));
    },
    [equals],
  );

  return {
    ready: current !== null,
    value: current === null ? undefined : currentValue(current),
    base: current === null ? undefined : current.base,
    dirty: current !== null && isDirty(current, equals),
    incoming: current?.incoming ?? undefined,
    setValue,
    discard,
    reload,
    keep,
    markSaved,
  };
}
