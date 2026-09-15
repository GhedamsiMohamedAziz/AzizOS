/**
 * Client side of the host socket protocol (protocol.ts).
 *
 * Runs inside the MCP stdio server process (server-main.ts), which is spawned
 * by the `claude` CLI. Connects to the host's Unix domain socket
 * (`$AZIZ_HOST_SOCKET`) and exchanges newline-delimited JSON frames,
 * correlating {@link HostResponse} replies to {@link HostRequest} calls by
 * `id`. Every frame carries `token` (the session token from `$AZIZ_HOST_TOKEN`)
 * so the host can authenticate the MCP server process.
 *
 * Connection failure or a per-request timeout REJECTS the call -- this is
 * load-bearing: the `approve` tool (server-main.ts) depends on rejection to
 * fail closed (deny) when the host is unreachable.
 */

import { randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';

import type { HostRequest, HostResponse } from '../protocol.js';

/** {@link HostRequest} minus `id` (assigned by the client), preserving the discriminated union per `kind`. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K & keyof T> : never;
export type HostRequestInput = DistributiveOmit<HostRequest, 'id'>;

export interface HostClientOptions {
  /** Path to the host's Unix domain socket ($AZIZ_HOST_SOCKET). */
  socketPath: string;
  /** Session token ($AZIZ_HOST_TOKEN), sent in every frame. */
  token: string;
  /** Timeout for `kind: 'approve'` requests. Default 35 minutes. */
  approveTimeoutMs?: number;
  /** Timeout for `kind: 'slack_reply'` requests. Default 3 minutes. */
  slackReplyTimeoutMs?: number;
  /** Timeout for every other request kind. Default 15 seconds. */
  defaultTimeoutMs?: number;
}

const DEFAULT_APPROVE_TIMEOUT_MS = 35 * 60 * 1000;
/**
 * `slack_reply` is not a fire-and-forget relay: the host runs the voice lint
 * on the text and, in channel mode, may spend up to two `fast`-tier
 * reformulation passes on it (each one a real `claude` session) before the
 * message is posted and the frame is answered. 15 s covers none of that, so
 * the tool would report a transport timeout while the reply was in fact on
 * its way — and the model would retry, posting twice. Three minutes covers
 * two reformulation passes with room to spare.
 */
const DEFAULT_SLACK_REPLY_TIMEOUT_MS = 180_000;
/** Everything else is a straight relay to the channel: seconds, not minutes. */
const DEFAULT_TIMEOUT_MS = 15_000;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class HostClient {
  private readonly socketPath: string;
  private readonly token: string;
  private readonly approveTimeoutMs: number;
  private readonly slackReplyTimeoutMs: number;
  private readonly defaultTimeoutMs: number;

  private socket: Socket | undefined;
  private connecting: Promise<Socket> | undefined;
  private buffer = '';
  private readonly pending = new Map<string, Pending>();

  constructor(opts: HostClientOptions) {
    this.socketPath = opts.socketPath;
    this.token = opts.token;
    this.approveTimeoutMs = opts.approveTimeoutMs ?? DEFAULT_APPROVE_TIMEOUT_MS;
    this.slackReplyTimeoutMs = opts.slackReplyTimeoutMs ?? DEFAULT_SLACK_REPLY_TIMEOUT_MS;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Per-kind timeout: how long the host may legitimately take to answer. */
  private timeoutFor(kind: HostRequest['kind']): number {
    switch (kind) {
      // `skill_acquire` shares the approval clock: it clones a repository,
      // scans it and — in every case but a curated, pinned, green entry under
      // `mode: 'auto'` — waits on a human. The 15 s of a straight relay would
      // report a transport failure while the host was still installing.
      // `mail_send` shares it too (phase 9): under `send_policy: ask` — the
      // default — the host holds the frame open until a human approves the
      // mail. A 15 s relay timeout would tell the model the send failed while
      // the approval was still on someone's screen, and the model would try
      // again, mailing the recipient twice.
      case 'approve':
      case 'skill_acquire':
      case 'mail_send':
        return this.approveTimeoutMs;
      case 'slack_reply':
        return this.slackReplyTimeoutMs;
      default:
        return this.defaultTimeoutMs;
    }
  }

  /** Sends one request frame and resolves with the host's `result` (or rejects on `ok:false`, timeout, or socket failure). */
  async send(request: HostRequestInput): Promise<unknown> {
    const id = randomUUID();
    const frame = { ...request, id, token: this.token } as HostRequest & { token: string };
    const timeoutMs = this.timeoutFor(request.kind);

    const socket = await this.connectSocket();

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`host request '${request.kind}' (${id}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });

      socket.write(`${JSON.stringify(frame)}\n`, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  /** Closes the socket, if open. Any in-flight requests are rejected. */
  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
  }

  private async connectSocket(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) {
      return this.socket;
    }
    if (this.connecting) {
      return this.connecting;
    }

    const connectPromise = new Promise<Socket>((resolve, reject) => {
      const socket = connect(this.socketPath);

      const onError = (err: Error): void => {
        socket.off('connect', onConnect);
        reject(err);
      };
      const onConnect = (): void => {
        socket.off('error', onError);
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          this.onData(chunk);
        });
        socket.once('close', () => {
          this.onClose();
        });
        socket.on('error', (err: Error) => {
          this.rejectAllPending(err);
        });
        this.socket = socket;
        resolve(socket);
      };

      socket.once('error', onError);
      socket.once('connect', onConnect);
    });

    this.connecting = connectPromise;
    try {
      return await connectPromise;
    } finally {
      this.connecting = undefined;
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.trim().length > 0) {
        this.handleLine(line);
      }
      idx = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let response: HostResponse;
    try {
      response = JSON.parse(line) as HostResponse;
    } catch {
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) {
      pending.resolve(response.result);
    } else {
      pending.reject(new Error(response.error));
    }
  }

  private onClose(): void {
    this.socket = undefined;
    this.buffer = '';
    this.rejectAllPending(new Error('host socket closed'));
  }

  private rejectAllPending(err: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this.pending.delete(id);
    }
  }
}
