/**
 * `aziz server status|agents|audit <name> [--verify]` -- talks to `azizd`'s
 * admin API over its unix socket (`http.request({ socketPath })`), never a
 * TCP port. `--socket <path>` (default `$AZIZ_HOME/azizd.sock`) is an option
 * on the `server` command, inherited by every subcommand.
 */

import { request } from 'node:http';

import type {
  AgentSummary,
  ApiError,
  DaemonHealth,
  LifecycleRequest,
  LifecycleResponse,
} from '@aziz/azizd';
import type { AuditEvent } from '@aziz/core';
import type { Command } from 'commander';

import { resolveAzizHome } from '../home.js';

/** Thrown when azizd responds with a non-2xx status; carries its `ApiError.error` message. */
export class ServerRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ServerRequestError';
    this.status = status;
  }
}

function resolveSocketPath(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit;
  return `${resolveAzizHome()}/azizd.sock`;
}

/** Issue an HTTP request over the azizd unix socket and return the raw response body + status. */
async function rawRequest(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  const payload = body !== undefined ? JSON.stringify(body) : undefined;
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path,
        method,
        headers: payload !== undefined ? { 'content-type': 'application/json' } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(
          new Error(
            `impossible de joindre azizd sur ${socketPath} (socket absent) : le demon est-il demarre ?`,
          ),
        );
        return;
      }
      reject(err);
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function requestJson<T>(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const { status, text } = await rawRequest(socketPath, method, path, body);
  if (status < 200 || status >= 300) {
    const parsed =
      text.trim() !== '' ? (JSON.parse(text) as ApiError) : { error: 'erreur inconnue' };
    throw new ServerRequestError(status, parsed.error);
  }
  return JSON.parse(text) as T;
}

async function requestText(socketPath: string, path: string): Promise<string> {
  const { status, text } = await rawRequest(socketPath, 'GET', path);
  if (status < 200 || status >= 300) {
    const parsed =
      text.trim() !== '' ? (JSON.parse(text) as ApiError) : { error: 'erreur inconnue' };
    throw new ServerRequestError(status, parsed.error);
  }
  return text;
}

function formatAgentSummary(agent: AgentSummary): string {
  const container = agent.containerId !== null ? ` (conteneur ${agent.containerId})` : '';
  return `${agent.name}\n  etat      : ${agent.state}${container}\n  demarre   : ${agent.startedAt ?? '-'}\n  redemarr. : ${String(agent.restarts)}`;
}

/** Read the `--socket` option, walking up to the `server` command that owns it. */
function socketOption(command: Command): string | undefined {
  const opts: { socket?: string } = command.optsWithGlobals();
  return opts.socket;
}

/** Register `aziz server status|agents|audit <name> [--verify]`. */
export function registerServerCommand(program: Command): void {
  const server = program
    .command('server')
    .description('Parler au demon azizd via son socket unix')
    .option('--socket <path>', 'chemin du socket azizd (defaut $AZIZ_HOME/azizd.sock)');

  server
    .command('status')
    .description('Sante du demon (docker, nb agents, uptime)')
    .action(async function (this: Command) {
      const socketPath = resolveSocketPath(socketOption(this));
      const health = await requestJson<DaemonHealth>(socketPath, 'GET', '/health');
      console.log(`azizd v${health.version} -- ${health.ok ? 'OK' : 'DEGRADE'}`);
      const dockerVersion =
        health.docker.version !== undefined ? ` (v${health.docker.version})` : '';
      const dockerError = health.docker.error !== undefined ? ` -- ${health.docker.error}` : '';
      console.log(`  docker : ${health.docker.ok ? 'OK' : 'KO'}${dockerVersion}${dockerError}`);
      console.log(`  agents : ${String(health.agents)}`);
      console.log(`  uptime : ${String(health.uptimeSeconds)}s`);
    });

  server
    .command('agents')
    .description('Lister les agents connus du demon')
    .action(async function (this: Command) {
      const socketPath = resolveSocketPath(socketOption(this));
      const agents = await requestJson<AgentSummary[]>(socketPath, 'GET', '/agents');
      if (agents.length === 0) {
        console.log('Aucun agent connu du demon.');
        return;
      }
      for (const agent of agents) {
        console.log(formatAgentSummary(agent));
      }
    });

  server
    .command('lifecycle')
    .description("Piloter le cycle de vie d'un agent via le demon")
    .argument('<name>', "nom de l'agent")
    .argument('<action>', 'start | stop | restart | freeze | thaw')
    .action(async function (this: Command, name: string, action: string) {
      const socketPath = resolveSocketPath(socketOption(this));
      const body: LifecycleRequest = { action: action as LifecycleRequest['action'] };
      const result = await requestJson<LifecycleResponse>(
        socketPath,
        'POST',
        `/agents/${encodeURIComponent(name)}/lifecycle`,
        body,
      );
      console.log(`${result.name} : ${result.state}`);
    });

  server
    .command('logs')
    .description("Afficher les derniers logs d'un agent via le demon")
    .argument('<name>', "nom de l'agent")
    .option('--tail <n>', 'nombre de lignes', '200')
    .action(async function (this: Command, name: string, options: { tail: string }) {
      const socketPath = resolveSocketPath(socketOption(this));
      const text = await requestText(
        socketPath,
        `/agents/${encodeURIComponent(name)}/logs?tail=${encodeURIComponent(options.tail)}`,
      );
      console.log(text);
    });

  server
    .command('audit')
    .description("Lire (ou verifier) le journal d'audit d'un agent via le demon")
    .argument('<name>', "nom de l'agent")
    .option('--verify', "verifier l'integrite de la chaine plutot que la lire")
    .option('--from-seq <n>', 'ne renvoyer que les evenements a partir de ce seq')
    .option('--limit <n>', "limiter le nombre d'evenements renvoyes")
    .option('--type <type>', "filtrer par type d'evenement")
    .action(async function (
      this: Command,
      name: string,
      options: { verify?: boolean; fromSeq?: string; limit?: string; type?: string },
    ) {
      const socketPath = resolveSocketPath(socketOption(this));

      if (options.verify === true) {
        const result = await requestJson<{ firstBrokenSeq: number | null }>(
          socketPath,
          'GET',
          `/agents/${encodeURIComponent(name)}/audit/verify`,
        );
        if (result.firstBrokenSeq === null) {
          console.log(`${name} : journal intact.`);
        } else {
          console.log(
            `${name} : journal CORROMPU a partir du seq ${String(result.firstBrokenSeq)}.`,
          );
        }
        return;
      }

      const params = new URLSearchParams();
      if (options.fromSeq !== undefined) params.set('fromSeq', options.fromSeq);
      if (options.limit !== undefined) params.set('limit', options.limit);
      if (options.type !== undefined) params.set('type', options.type);
      const query = params.toString();
      const path = `/agents/${encodeURIComponent(name)}/audit${query !== '' ? `?${query}` : ''}`;
      const events = await requestJson<AuditEvent[]>(socketPath, 'GET', path);
      if (events.length === 0) {
        console.log(`${name} : aucun evenement.`);
        return;
      }
      for (const event of events) {
        console.log(
          `[${String(event.seq)}] ${event.ts} ${event.type} ${JSON.stringify(event.data)}`,
        );
      }
    });
}
