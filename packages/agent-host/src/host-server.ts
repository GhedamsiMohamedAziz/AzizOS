/**
 * Host-side Unix domain socket server (phase 1, lot C).
 *
 * The MCP stdio server spawned by the `claude` CLI is the only client. It
 * speaks NDJSON: one {@link HostRequest} per line, one {@link HostResponse}
 * per line back, correlated by `id`.
 *
 * Hardening (phase 1 rev. 2, §5):
 * - the socket lives in the agent's own 0700 state directory, never in a
 *   shared /tmp;
 * - the socket file itself is chmod 0600;
 * - every inbound frame must carry a token, compared in constant time.
 *   Anything else — wrong token, missing token, broken JSON, unknown kind,
 *   oversized line — gets a single `{ ok: false }` frame and the connection
 *   is closed. There is no second chance on a connection.
 *
 * TWO TOKENS, NOT ONE (threat model C2, lot « Sécurité 2 »). Until now a
 * single secret authorized the WHOLE protocol, and that secret was handed to
 * the `claude` child's MCP servers. An agent able to run code read it and then
 * spoke the operator half of the protocol: resolving its own approvals,
 * unblocking workflow approval steps, and signing the audit trail with any
 * name it liked. So the capability is split in two:
 *
 * - the MODEL token (`state/host.token`) authorizes only what a model is
 *   entitled to emit — {@link MODEL_FRAME_KINDS};
 * - the OPERATOR token (`state/operator.token`) authorizes the governance
 *   half — {@link OPERATOR_FRAME_KINDS} — and is NEVER written into the
 *   child's environment, nor into its MCP config.
 *
 * A frame presented on the wrong token is refused with `forbidden` and
 * reported through {@link HostSocketServerOptions.onForbidden}, which the
 * runtime journals as `socket.forbidden`.
 *
 * LIMIT, stated rather than hidden. The audit's suggested `getpeereid` has no
 * Node equivalent: `net.Socket` exposes no peer credentials for a Unix domain
 * socket, and there is no core API for `SO_PEERCRED`/`LOCAL_PEERCRED`. Peer
 * identity therefore rests on two things only: the socket is 0600 inside a
 * 0700 directory (so the peer runs under the host's own uid, or as root), and
 * the token decides WHICH HALF of the protocol that peer may speak. Splitting
 * the token is what actually buys separation here, because model and operator
 * share a uid by construction — a uid check would authorize both.
 */

import { timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { dirname } from 'node:path';

import type { HostRequest, HostResponse, MemoryScopeFrame } from './protocol.js';

/** Inbound frames are {@link HostRequest} plus the session token. */
export type AuthenticatedHostRequest = HostRequest & { token: string };

type RequestOfKind<K extends HostRequest['kind']> = Extract<HostRequest, { kind: K }>;

export interface HostSocketHandlers {
  onSlackReply: (request: RequestOfKind<'slack_reply'>) => Promise<unknown>;
  onSlackReact: (request: RequestOfKind<'slack_react'>) => Promise<unknown>;
  onSlackStatus: (request: RequestOfKind<'slack_status'>) => Promise<unknown>;
  onMailSend: (request: RequestOfKind<'mail_send'>) => Promise<unknown>;
  onApprove: (request: RequestOfKind<'approve'>) => Promise<unknown>;
  onMemoryNote: (request: RequestOfKind<'memory_note'>) => Promise<unknown>;
  onMemoryRecall: (request: RequestOfKind<'memory_recall'>) => Promise<unknown>;
  onMemoryForget: (request: RequestOfKind<'memory_forget'>) => Promise<unknown>;
  onTaskUpdate: (request: RequestOfKind<'task_update'>) => Promise<unknown>;
  onTaskNote: (request: RequestOfKind<'task_note'>) => Promise<unknown>;
  onSkillAcquire: (request: RequestOfKind<'skill_acquire'>) => Promise<unknown>;
  onAccountRequest: (request: RequestOfKind<'account_request'>) => Promise<unknown>;
  onWorkflowAsk: (request: RequestOfKind<'workflow_ask'>) => Promise<unknown>;
  onWorkflowReply: (request: RequestOfKind<'workflow_reply'>) => Promise<unknown>;
  onWorkflowApproval: (request: RequestOfKind<'workflow_approval'>) => Promise<unknown>;
  onApprovalsList: (request: RequestOfKind<'approvals_list'>) => Promise<unknown>;
  onApprovalsResolve: (request: RequestOfKind<'approvals_resolve'>) => Promise<unknown>;
  onAuditNote: (request: RequestOfKind<'audit_note'>) => Promise<unknown>;
}

/**
 * The frames a MODEL is entitled to emit. Everything the `aziz`, `azizco` and
 * `azizsk` MCP servers expose, and nothing else: speaking on a channel it
 * owns, writing its own notes, asking for an approval, answering a workflow
 * question. None of them decides anything on the model's behalf.
 */
export const MODEL_FRAME_KINDS = [
  'approve',
  'slack_reply',
  'slack_react',
  'slack_status',
  'mail_send',
  'memory_note',
  'memory_recall',
  'memory_forget',
  'task_update',
  'task_note',
  'skill_acquire',
  'account_request',
  'workflow_reply',
] as const satisfies readonly HostRequest['kind'][];

/**
 * The frames only an OPERATOR may emit: the governance half. `approvals_*` IS
 * the decision the rest of the protocol waits on, and `workflow_ask` /
 * `workflow_approval` come from the supervisor's engine, never from a model
 * (`protocol.ts` already said so; now the transport enforces it).
 *
 * `audit_note` y est parce qu'elle écrit dans la piste d'audit de l'agent. Un
 * modèle qui pourrait l'émettre pourrait y inscrire ce qu'il veut — dire qu'un
 * credential a été refusé alors qu'il a été servi, par exemple — et la seule
 * trace de ses actes deviendrait sa propre narration.
 */
export const OPERATOR_FRAME_KINDS = [
  'approvals_list',
  'approvals_resolve',
  'workflow_ask',
  'workflow_approval',
  'audit_note',
] as const satisfies readonly HostRequest['kind'][];

const MODEL_KINDS = new Set<string>(MODEL_FRAME_KINDS);
const OPERATOR_KINDS = new Set<string>(OPERATOR_FRAME_KINDS);

/** Which half of the protocol a presented token opens. */
export type SocketPrincipal = 'model' | 'operator';

/**
 * Who a decision is attributed to, as it must appear on the wire.
 *
 * `by` used to be a free string chosen by whoever sent the frame — which,
 * before the token split, meant the model could sign the audit trail with any
 * name. It is now a PRINCIPAL: a channel prefix the host recognises plus an
 * identifier from that channel's own namespace (`dashboard:<user id>`,
 * `cli:<uid>`, `slack:<Uxxx>`). The host cannot verify that identity — it does
 * not read `users.json` — but it can and does require that only an operator
 * -token holder asserts one, and that the assertion names its source.
 */
const PRINCIPAL_PATTERN = /^(?:dashboard|cli|slack|system):[A-Za-z0-9._@+-]{1,64}$/;

export function isApprovalPrincipal(value: unknown): value is string {
  return typeof value === 'string' && PRINCIPAL_PATTERN.test(value);
}

export interface HostSocketServerOptions {
  socketPath: string;
  /**
   * Random per-run token written to `state/host.token` and handed to the MCP
   * servers of the `claude` child through their env. Opens
   * {@link MODEL_FRAME_KINDS} only.
   */
  modelToken: string;
  /**
   * Random per-run token written to `state/operator.token` (0600) and NEVER
   * given to the child. Opens {@link OPERATOR_FRAME_KINDS} only — the CLI,
   * the dashboard and the supervisor read the file because they already have
   * read access to the agent's private state, which IS the local operator's
   * privilege level.
   */
  operatorToken: string;
  handlers: HostSocketHandlers;
  /**
   * Called when a valid token is presented for the OTHER half's frame. The
   * runtime turns it into a `socket.forbidden` journal line; the transport
   * itself owns no journal.
   */
  onForbidden?: (info: { kind: string; principal: SocketPrincipal }) => void;
}

/** Refuse absurd lines rather than buffering an unbounded frame in memory. */
const MAX_FRAME_BYTES = 1024 * 1024;

/** Valid memory scopes on the wire; mirrors {@link MemoryScopeFrame}. */
const MEMORY_SCOPES = [
  'people',
  'projects',
  'tasks',
  'lessons',
  'team',
] as const satisfies readonly MemoryScopeFrame[];

/** Longest `memory_recall` query accepted; a search string, never a document. */
const MAX_RECALL_QUERY_LENGTH = 200;
/** Most entries one `memory_recall` may return, whatever the model asks for. */
const MAX_RECALL_LIMIT = 10;

/**
 * Longest correlation / approval id accepted. A run id, a step id and an
 * attempt number fit in a fraction of it; anything longer is not a
 * correlation key, it is someone testing what this socket does with a
 * megabyte of path.
 */
const MAX_CORRELATION_ID_LENGTH = 128;

/** Longest `workflow_ask` prompt: a question, never a corpus. */
const MAX_WORKFLOW_TEXT_LENGTH = 32 * 1024;

/**
 * A workflow correlation id, restricted to what is safe as a FILE NAME:
 * letters, digits, `.`, `_`, `-`. No `/`, no `\`, no `..`, nothing that can
 * leave `state/workflow-replies/`.
 */
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID_PATTERN.test(value) && !value.includes('..');
}

function isMemoryScope(value: unknown): value is MemoryScopeFrame {
  return typeof value === 'string' && MEMORY_SCOPES.includes(value as MemoryScopeFrame);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

/**
 * Shape-check an authenticated frame. The MCP server is our own code, but it
 * runs in a process the agent can influence, so frames are validated like any
 * other untrusted input rather than cast.
 */
function parseRequest(record: Record<string, unknown>, id: string): HostRequest | null {
  switch (record['kind']) {
    case 'slack_reply':
      if (typeof record['channelId'] !== 'string' || typeof record['text'] !== 'string') {
        return null;
      }
      if (!optionalString(record['threadId'])) {
        return null;
      }
      return {
        id,
        kind: 'slack_reply',
        channelId: record['channelId'],
        threadId: record['threadId'] as string | undefined,
        text: record['text'],
      };
    case 'slack_react':
      if (
        typeof record['channelId'] !== 'string' ||
        typeof record['messageId'] !== 'string' ||
        typeof record['emoji'] !== 'string'
      ) {
        return null;
      }
      return {
        id,
        kind: 'slack_react',
        channelId: record['channelId'],
        messageId: record['messageId'],
        emoji: record['emoji'],
      };
    case 'slack_status':
      if (typeof record['text'] !== 'string' || !optionalString(record['emoji'])) {
        return null;
      }
      return {
        id,
        kind: 'slack_status',
        text: record['text'],
        emoji: record['emoji'] as string | undefined,
      };
    case 'mail_send':
      if (
        typeof record['to'] !== 'string' ||
        typeof record['subject'] !== 'string' ||
        typeof record['body'] !== 'string' ||
        !optionalString(record['inReplyTo'])
      ) {
        return null;
      }
      return {
        id,
        kind: 'mail_send',
        to: record['to'],
        subject: record['subject'],
        body: record['body'],
        inReplyTo: record['inReplyTo'] as string | undefined,
      };
    case 'approve':
      if (
        typeof record['tool'] !== 'string' ||
        typeof record['reason'] !== 'string' ||
        !isRecord(record['input'])
      ) {
        return null;
      }
      return {
        id,
        kind: 'approve',
        tool: record['tool'],
        input: record['input'],
        reason: record['reason'],
      };
    case 'memory_note': {
      const scope = record['scope'];
      if (
        !isMemoryScope(scope) ||
        typeof record['key'] !== 'string' ||
        typeof record['content'] !== 'string'
      ) {
        return null;
      }
      return {
        id,
        kind: 'memory_note',
        scope,
        key: record['key'],
        content: record['content'],
      };
    }
    case 'memory_recall': {
      const query = record['query'];
      // The query is bounded HERE, on the transport, and not only in the MCP
      // server's schema: a frame reaching this socket has not necessarily come
      // through our zod schema, and an unbounded `MATCH` argument is a cheap
      // way to make the host chew on a megabyte of FTS syntax.
      if (
        typeof query !== 'string' ||
        query.trim().length === 0 ||
        query.length > MAX_RECALL_QUERY_LENGTH
      ) {
        return null;
      }
      const scope = record['scope'];
      if (scope !== undefined && !isMemoryScope(scope)) {
        return null;
      }
      const rawLimit = record['limit'];
      if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit))) {
        return null;
      }
      const limit =
        rawLimit === undefined
          ? undefined
          : Math.min(MAX_RECALL_LIMIT, Math.max(1, Math.floor(rawLimit)));
      return {
        id,
        kind: 'memory_recall',
        query,
        scope,
        limit,
      };
    }
    case 'memory_forget': {
      const scope = record['scope'];
      if (!isMemoryScope(scope) || typeof record['key'] !== 'string') {
        return null;
      }
      return { id, kind: 'memory_forget', scope, key: record['key'] };
    }
    case 'task_update':
      if (typeof record['taskId'] !== 'string' || typeof record['status'] !== 'string') {
        return null;
      }
      if (!optionalString(record['note'])) {
        return null;
      }
      return {
        id,
        kind: 'task_update',
        taskId: record['taskId'],
        status: record['status'],
        note: record['note'] as string | undefined,
      };
    case 'task_note':
      if (typeof record['taskId'] !== 'string' || typeof record['note'] !== 'string') {
        return null;
      }
      return { id, kind: 'task_note', taskId: record['taskId'], note: record['note'] };
    case 'skill_acquire':
      if (typeof record['need'] !== 'string' || !optionalString(record['source'])) {
        return null;
      }
      return {
        id,
        kind: 'skill_acquire',
        need: record['need'],
        source: record['source'] as string | undefined,
      };
    case 'account_request':
      if (typeof record['app'] !== 'string') {
        return null;
      }
      // Only the TYPE is checked here, as everywhere in this function; the
      // app name's SHAPE is the runtime's business, because it is the runtime
      // that turns it into a vault key and into human-facing instructions.
      return { id, kind: 'account_request', app: record['app'] };
    case 'workflow_ask':
      if (
        !isCorrelationId(record['correlationId']) ||
        typeof record['prompt'] !== 'string' ||
        record['prompt'].length === 0 ||
        record['prompt'].length > MAX_WORKFLOW_TEXT_LENGTH
      ) {
        return null;
      }
      return {
        id,
        kind: 'workflow_ask',
        correlationId: record['correlationId'],
        prompt: record['prompt'],
      };
    case 'workflow_reply':
      // The correlation id becomes a FILE NAME in the agent's state
      // directory, so its shape is enforced on the transport rather than
      // trusted from a model-facing tool: no separator, no dot-dot, no
      // unbounded length can reach `join()`.
      if (!isCorrelationId(record['correlationId']) || !isRecord(record['response'])) {
        return null;
      }
      return {
        id,
        kind: 'workflow_reply',
        correlationId: record['correlationId'],
        response: record['response'],
      };
    case 'workflow_approval': {
      if (
        typeof record['approvalId'] !== 'string' ||
        record['approvalId'].length === 0 ||
        record['approvalId'].length > MAX_CORRELATION_ID_LENGTH ||
        typeof record['summary'] !== 'string' ||
        typeof record['body'] !== 'string'
      ) {
        return null;
      }
      const timeout = record['timeoutMs'];
      if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout))) {
        return null;
      }
      return {
        id,
        kind: 'workflow_approval',
        approvalId: record['approvalId'],
        summary: record['summary'],
        body: record['body'],
        timeoutMs: timeout,
      };
    }
    case 'approvals_list':
      return { id, kind: 'approvals_list' };
    case 'audit_note': {
      // Le `type` est valide ICI, sur le transport, comme le `by` d'une
      // resolution d'approbation plus bas : c'est lui qui atterrit dans la
      // chaine, et une chaine ou n'importe quelle chaine de caracteres peut
      // servir de type n'est plus indexable par personne.
      const noteData = record['data'];
      if (
        typeof record['type'] !== 'string' ||
        !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(record['type']) ||
        noteData === null ||
        typeof noteData !== 'object' ||
        Array.isArray(noteData)
      ) {
        return null;
      }
      return {
        id,
        kind: 'audit_note',
        type: record['type'],
        data: noteData as Record<string, unknown>,
      };
    }
    case 'approvals_resolve':
      // `by` is validated HERE, on the transport, because it is the name that
      // ends up in the audit trail: a free string would let whoever holds the
      // operator token attribute a decision to nobody in particular. It must
      // be a principal — `dashboard:<id>`, `cli:<uid>`, `slack:<Uxxx>` — so
      // the journal always says which channel asserted it.
      if (
        typeof record['approvalId'] !== 'string' ||
        typeof record['approved'] !== 'boolean' ||
        !isApprovalPrincipal(record['by'])
      ) {
        return null;
      }
      return {
        id,
        kind: 'approvals_resolve',
        approvalId: record['approvalId'],
        approved: record['approved'],
        by: record['by'],
      };
    default:
      return null;
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

export class HostSocketServer {
  private readonly socketPath: string;
  private readonly modelToken: string;
  private readonly operatorToken: string;
  private readonly handlers: HostSocketHandlers;
  private readonly onForbidden:
    ((info: { kind: string; principal: SocketPrincipal }) => void) | undefined;
  private server: net.Server | undefined;
  private readonly connections = new Set<net.Socket>();

  constructor(options: HostSocketServerOptions) {
    this.socketPath = options.socketPath;
    this.modelToken = options.modelToken;
    this.operatorToken = options.operatorToken;
    this.handlers = options.handlers;
    this.onForbidden = options.onForbidden;
    if (this.modelToken === '' || this.operatorToken === '') {
      throw new Error('host socket: model and operator tokens are both required');
    }
    if (this.modelToken === this.operatorToken) {
      // The split is the control. Two equal tokens would silently restore the
      // single capability this class exists to break apart.
      throw new Error('host socket: model and operator tokens must differ');
    }
  }

  async start(): Promise<void> {
    const parent = dirname(this.socketPath);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    // mkdir's mode is masked by umask, and the directory may pre-exist.
    await chmod(parent, 0o700);
    // A leftover socket from a crashed run would make listen() fail.
    if (await this.socketPathExists()) {
      await rm(this.socketPath, { force: true });
    }

    const server = net.createServer((socket) => this.handleConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });

    await chmod(this.socketPath, 0o600);
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.connections) {
      socket.destroy();
    }
    this.connections.clear();
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await rm(this.socketPath, { force: true });
  }

  private async socketPathExists(): Promise<boolean> {
    try {
      await stat(this.socketPath);
      return true;
    } catch {
      return false;
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.connections.add(socket);
    socket.setEncoding('utf8');

    let buffer = '';
    let closed = false;

    const reject = (id: string, error: string): void => {
      if (closed) {
        return;
      }
      closed = true;
      socket.write(`${JSON.stringify({ id, ok: false, error } satisfies HostResponse)}\n`);
      socket.end();
    };

    socket.on('data', (chunk: string) => {
      if (closed) {
        return;
      }
      buffer += chunk;
      if (buffer.length > MAX_FRAME_BYTES) {
        reject('', 'frame too large');
        return;
      }
      let newline = buffer.indexOf('\n');
      while (newline !== -1 && !closed) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim() !== '') {
          this.dispatchLine(line, socket, reject);
        }
        newline = buffer.indexOf('\n');
      }
    });

    socket.on('error', () => {
      closed = true;
    });
    socket.on('close', () => {
      closed = true;
      this.connections.delete(socket);
    });
  }

  private dispatchLine(
    line: string,
    socket: net.Socket,
    reject: (id: string, error: string) => void,
  ): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      reject('', 'invalid json');
      return;
    }
    if (!isRecord(parsed)) {
      reject('', 'invalid frame');
      return;
    }
    const id = typeof parsed['id'] === 'string' ? parsed['id'] : '';
    const token = parsed['token'];
    // Both comparisons always run, and in the same order, so the answer's
    // timing says nothing about which token was closer to being right.
    const isModel = typeof token === 'string' && constantTimeEquals(token, this.modelToken);
    const isOperator = typeof token === 'string' && constantTimeEquals(token, this.operatorToken);
    if (!isModel && !isOperator) {
      reject(id, 'unauthorized');
      return;
    }
    if (id === '') {
      reject('', 'invalid frame');
      return;
    }
    const kind = parsed['kind'];
    if (typeof kind !== 'string' || (!MODEL_KINDS.has(kind) && !OPERATOR_KINDS.has(kind))) {
      reject(id, 'invalid frame');
      return;
    }
    // The capability check comes BEFORE the shape check: a model probing the
    // operator half must learn only that it is forbidden, never whether its
    // frame was well-formed.
    const principal: SocketPrincipal = isModel ? 'model' : 'operator';
    const allowed = isModel ? MODEL_KINDS.has(kind) : OPERATOR_KINDS.has(kind);
    if (!allowed) {
      this.onForbidden?.({ kind, principal });
      reject(id, `frame '${kind}' interdite sur ce jeton (${principal})`);
      return;
    }
    const request = parseRequest(parsed, id);
    if (request === null) {
      reject(id, 'invalid frame');
      return;
    }

    void this.runHandler(request)
      .then((result) => {
        const response: HostResponse =
          result === undefined ? { id, ok: true } : { id, ok: true, result };
        if (socket.writable) {
          socket.write(`${JSON.stringify(response)}\n`);
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (socket.writable) {
          socket.write(
            `${JSON.stringify({ id, ok: false, error: message } satisfies HostResponse)}\n`,
          );
        }
      });
  }

  private runHandler(request: HostRequest): Promise<unknown> {
    switch (request.kind) {
      case 'slack_reply':
        return this.handlers.onSlackReply(request);
      case 'slack_react':
        return this.handlers.onSlackReact(request);
      case 'slack_status':
        return this.handlers.onSlackStatus(request);
      case 'mail_send':
        return this.handlers.onMailSend(request);
      case 'approve':
        return this.handlers.onApprove(request);
      case 'memory_note':
        return this.handlers.onMemoryNote(request);
      case 'memory_recall':
        return this.handlers.onMemoryRecall(request);
      case 'memory_forget':
        return this.handlers.onMemoryForget(request);
      case 'task_update':
        return this.handlers.onTaskUpdate(request);
      case 'task_note':
        return this.handlers.onTaskNote(request);
      case 'skill_acquire':
        return this.handlers.onSkillAcquire(request);
      case 'account_request':
        return this.handlers.onAccountRequest(request);
      case 'workflow_ask':
        return this.handlers.onWorkflowAsk(request);
      case 'workflow_reply':
        return this.handlers.onWorkflowReply(request);
      case 'workflow_approval':
        return this.handlers.onWorkflowApproval(request);
      case 'approvals_list':
        return this.handlers.onApprovalsList(request);
      case 'approvals_resolve':
        return this.handlers.onApprovalsResolve(request);
      case 'audit_note':
        return this.handlers.onAuditNote(request);
    }
  }
}
