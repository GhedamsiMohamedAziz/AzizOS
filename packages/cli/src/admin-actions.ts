/**
 * Real implementations of `@aziz/web`'s `AdminActions`, one file per domain
 * under `admin-actions/` (ADR-0019, plan M4). Re-exported here so `aziz
 * dashboard`, `main.ts`, the public entry and every test keep this path.
 */

export * from './admin-actions/index.js';
