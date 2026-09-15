/**
 * Bounded "read the last N lines of a file" helper, shared by `aziz logs
 * --tail` and `aziz journal tail`.
 *
 * The implementation moved to `@aziz/core` (lot « Console temps réel »): the
 * dashboard's agent console tails the same `state/host.log` over SSE, and
 * `packages/web` cannot import `@aziz/cli` -- the dependency arrow points the
 * other way (`aziz dashboard` depends on `@aziz/web`). This re-export keeps
 * every existing CLI call site and its tests unchanged.
 */

export { readTailLines } from '@aziz/core';
