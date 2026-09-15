/**
 * `@aziz/fleet` -- `$AZIZ_HOME` as a model, shared by every surface that
 * operates the fleet without being an agent: the CLI, the dashboard and the
 * daemon (ADR-0019 §2).
 *
 * Nothing here knows a command or a route. Everything here used to exist two
 * or three times, once per consumer, copied because
 * the package that held it (`@aziz/cli`) sat above the packages that needed
 * it. This is the package that was missing.
 */

export * from './agents.js';
export * from './company-store.js';
export * from './home.js';
export * from './host-health.js';
export * from './host-socket.js';
export * from './journal-threads.js';
export * from './journal-verify.js';
