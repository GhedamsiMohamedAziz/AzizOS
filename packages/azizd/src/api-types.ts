/**
 * Admin API contracts for azizd (phase 2). Frozen before fan-out.
 *
 * The API listens on a UNIX SOCKET ($AZIZ_HOME/azizd.sock, mode 0600) — no
 * TCP port, ever (plan phase-2 rev. 2). Access control is the socket file's
 * permissions. Remote use goes through an SSH tunnel onto the socket.
 */

export interface AgentSummary {
  name: string;
  containerId: string | null;
  state: 'running' | 'stopped' | 'frozen' | 'restarting' | 'unhealthy' | 'unknown';
  startedAt: string | null;
  restarts: number;
}

export interface DaemonHealth {
  ok: boolean;
  version: string;
  docker: { ok: boolean; version?: string | undefined; error?: string | undefined };
  agents: number;
  uptimeSeconds: number;
}

/** POST /agents/:name/lifecycle body. */
export interface LifecycleRequest {
  action: 'start' | 'stop' | 'restart' | 'freeze' | 'thaw';
}

export interface LifecycleResponse {
  name: string;
  state: AgentSummary['state'];
}

export interface AuditQuery {
  fromSeq?: number | undefined;
  limit?: number | undefined;
  type?: string | undefined;
}

export interface ApiError {
  error: string;
}

/**
 * Routes (HTTP over the unix socket; no auth header — the socket mode is the gate):
 * - GET  /health            -> DaemonHealth
 * - GET  /agents            -> AgentSummary[]
 * - POST /agents/:name/lifecycle -> LifecycleResponse
 * - GET  /agents/:name/logs?tail=n  -> text/plain (last n lines)
 * - GET  /agents/:name/audit -> AuditEvent[] (AuditQuery as query params)
 * - GET  /agents/:name/audit/verify -> { firstBrokenSeq: number | null }
 */
export const API_VERSION = 1;
