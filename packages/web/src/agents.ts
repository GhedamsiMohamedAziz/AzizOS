/**
 * On-disk agent discovery for the dashboard.
 *
 * Which agents exist, and where one lives, come from `@aziz/fleet` -- the
 * same functions the CLI and the daemon use (ADR-0019 §2). This module adds
 * only what the dashboard needs on top: the full per-agent layout.
 */

import { join } from 'node:path';

import { agentDirLayout, type AgentDirLayout } from '@aziz/agent-host';
import { agentRoot } from '@aziz/fleet';

export { agentRoot, listAgentNames } from '@aziz/fleet';

export interface WebAgentPaths extends AgentDirLayout {
  root: string;
  /** `state/host.sock` -- not part of `AgentDirLayout` (owned by `AgentRuntime`, `runtime.ts`); same relative path. */
  socket: string;
}

/** Full on-disk layout for agent `name` under `azizHome`. */
export function webAgentPaths(azizHome: string, name: string): WebAgentPaths {
  const root = agentRoot(azizHome, name);
  const layout = agentDirLayout(root);
  return { root, ...layout, socket: join(layout.stateDir, 'host.sock') };
}
