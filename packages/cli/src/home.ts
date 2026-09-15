/**
 * `$AZIZ_HOME` resolution and on-disk layout.
 *
 * The implementation moved to `@aziz/fleet` (`home.ts`, ADR-0019 §2, plan M2
 * b): the dashboard and the daemon read the same tree, and the package that
 * held it sat above them. Every CLI call site and its tests keep this import
 * path.
 */

export {
  agentPaths,
  assertSecureAzizHome,
  ensureAgentLayout,
  ensureAzizHome,
  InsecureAzizHomeError,
  listAgentNames,
  readGlobalConfig,
  resolveAzizHome,
  writeGlobalConfig,
  type AgentPaths,
  type AzizGlobalConfig,
} from '@aziz/fleet';
export { pathExists } from '@aziz/core';
