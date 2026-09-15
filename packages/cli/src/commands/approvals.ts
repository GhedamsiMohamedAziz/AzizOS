/**
 * `aziz approvals list|approve|deny` -- CLI-driven approval surface (phase 3,
 * plan revision 2 §6: "Surface d'approbation sans Slack").
 *
 * The frame kinds this command sends (`approvals_list` / `approvals_resolve`,
 * with `{ approvalId, approved, by }`) are `@aziz/agent-host`'s
 * `protocol.ts` contract (lot D). Fully wiring a running host to answer them
 * (host-server.ts / runtime.ts) is lot D/G's job, and this package must not
 * touch `packages/agent-host` (out of scope for lot F) -- so this command
 * talks to the socket with its OWN hand-rolled NDJSON exchange
 * ({@link SendHostFrame}, injectable for tests) rather than importing
 * agent-host's internal socket client, and degrades cleanly whichever stage
 * the host is at:
 *
 * - no socket file at all        -> "hote non demarre"
 * - host doesn't recognize the
 *   frame kind ("invalid frame")  -> "hote trop ancien, redeployez l'agent"
 * - socket present, nobody listening
 *   (host killed, stale socket)  -> HostStoppedError (errno + chemin), prefixed
 * - any other transport failure  -> the raw error, prefixed
 *
 * The token is read from `$AZIZ_HOME/agents/<name>/state/operator.token` (see
 * {@link AgentPaths.operatorToken}), NOT from `host.token`: since lot
 * « Sécurité 2 » (threat model C2) the host holds two tokens, and only the
 * operator one opens `approvals_*`. A host that predates the split writes no
 * `operator.token` at all, which this command reports as "hote non
 * initialise" with the redeploy instruction rather than as a protocol error.
 */

import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';

import { HOST_FRAME_TIMEOUT_MS, sendHostFrame } from '@aziz/fleet';
import type { Command } from 'commander';

import { agentPaths, pathExists, resolveAzizHome } from '../home.js';

/**
 * The principal a decision taken from a terminal is attributed to.
 *
 * `cli:` is the channel, and the OS account is the identity — the only one
 * this surface has: whoever runs `aziz approvals` already holds the operator
 * token, so the account name is not a claim being trusted, it is a label on a
 * privilege the caller demonstrably has. The host refuses a `by` that is not
 * shaped like this, so the sanitisation below is load-bearing rather than
 * cosmetic: an exotic `$USER` must not turn a legitimate approval into an
 * "invalid frame".
 */
export function cliPrincipal(): string {
  const user = (process.env['USER'] ?? '').replace(/[^A-Za-z0-9._@+-]/g, '');
  return `cli:${user.slice(0, 64) === '' ? 'operator' : user.slice(0, 64)}`;
}

/** One NDJSON round-trip to a host socket: write `frame`, resolve its first response line's `result`. */
export type SendHostFrame = (
  socketPath: string,
  frame: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Real implementation of {@link SendHostFrame}: `@aziz/fleet`'s
 * `sendHostFrame`, the one socket client the CLI, the supervisor and the
 * dashboard share (ADR-0019 §2). A stopped host (`ENOENT`, `ECONNREFUSED`)
 * surfaces as `HostStoppedError`, whose message carries the errno and the
 * socket path and whose `cause` is the raw error; every other failure is the
 * raw error itself.
 */
export async function defaultSendHostFrame(
  socketPath: string,
  frame: Record<string, unknown>,
  timeoutMs = HOST_FRAME_TIMEOUT_MS,
): Promise<unknown> {
  return sendHostFrame(socketPath, frame, { timeoutMs });
}

interface ApprovalsOptions {
  sendFrame?: SendHostFrame;
}

/**
 * Why a host frame could not be delivered. Machine-readable ON PURPOSE: the
 * CLI turns each reason into its own French explanation for the operator,
 * while the dashboard's `admin.resolveApproval` turns it into a short `error`
 * string in a JSON response. Neither wording belongs in the transport itself.
 */
export type HostFrameFailureReason =
  /** `state/host.sock` absent: the host was never started (or is stopped). */
  | 'no_socket'
  /**
   * `state/operator.token` absent. Either the host never got as far as
   * writing it, or it predates the model/operator split (threat model C2) and
   * only wrote `state/host.token` — which no longer opens this half of the
   * protocol. Both mean the same thing to the operator: redeploy.
   */
  | 'no_token'
  /** `state/operator.token` present but empty. */
  | 'empty_token'
  /** The host answered "invalid frame": it predates this frame kind. */
  | 'unsupported'
  /** Any other transport failure (refused connection, timeout, unreadable answer). */
  | 'transport';

/** One host round-trip's outcome, with never a `console.log` and never a throw. */
export type HostFrameResult =
  { ok: true; value: unknown } | { ok: false; reason: HostFrameFailureReason; error: string };

/**
 * Send one frame to `agent`'s host socket, reporting every way this can fail
 * as a value rather than an exception or a printed message -- the whole point
 * of this path, until lot D/G wire the real host side, is to degrade cleanly
 * rather than crash. Shared by the `aziz approvals` command (which prints)
 * and by the dashboard's `admin.resolveApproval` (which answers JSON), so the
 * socket dance exists exactly once.
 */
async function callHostFrame(
  azizHome: string,
  agent: string,
  frame: Record<string, unknown>,
  sendFrame: SendHostFrame,
): Promise<HostFrameResult> {
  const paths = agentPaths(azizHome, agent);

  if (!(await pathExists(paths.socket))) {
    return { ok: false, reason: 'no_socket', error: `${paths.socket} absent` };
  }

  // The OPERATOR token, never the model's (threat model C2): every frame this
  // module sends — `approvals_list`, `approvals_resolve`, and the supervisor's
  // `workflow_ask`/`workflow_approval` through `host-client.ts` — belongs to
  // the governance half of the protocol, which `state/host.token` no longer
  // opens.
  //
  // No token, no call. Sending `token: ''` asks the host to compare an empty
  // string: it will refuse, but the refusal reaches the operator as an opaque
  // protocol error, and every such call is a failed authentication in the
  // host's journal for a mistake that is entirely local. The file is written
  // by the host at startup, so its absence has exactly one meaning, and it is
  // worth saying plainly.
  if (!(await pathExists(paths.operatorToken))) {
    return { ok: false, reason: 'no_token', error: `${paths.operatorToken} absent` };
  }
  const token = (await readFile(paths.operatorToken, 'utf8')).trim();
  if (token.length === 0) {
    return { ok: false, reason: 'empty_token', error: `${paths.operatorToken} vide` };
  }

  try {
    const value = await sendFrame(paths.socket, { ...frame, token });
    return { ok: true, value };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: message.includes('invalid frame') ? 'unsupported' : 'transport',
      error: message,
    };
  }
}

/**
 * Resolve one pending approval on `agent`'s live host, without printing
 * anything. The single shared entry point for the `approvals_resolve` frame:
 * `aziz approvals approve|deny` calls it and then prints the outcome itself
 * ({@link logHostFailure}), and `packages/cli/src/admin-actions.ts` calls it
 * for the dashboard's `POST /api/admin/approvals`.
 */
export async function resolveApprovalViaHost(
  azizHome: string,
  agent: string,
  id: string,
  approved: boolean,
  by: string,
  sendFrame: SendHostFrame = defaultSendHostFrame,
): Promise<HostFrameResult> {
  return callHostFrame(
    azizHome,
    agent,
    { kind: 'approvals_resolve', approvalId: id, approved, by },
    sendFrame,
  );
}

/**
 * This command's operator-facing messages: one explanation per failure
 * reason, printed here and nowhere else (the transport itself never logs).
 */
function logHostFailure(
  azizHome: string,
  agent: string,
  failure: Extract<HostFrameResult, { ok: false }>,
): void {
  const paths = agentPaths(azizHome, agent);
  switch (failure.reason) {
    case 'no_socket':
      console.log(
        `Hote non demarre pour "${agent}" (${paths.socket} absent). ` +
          `Lancez "aziz deploy --local ${agent}" puis reessayez.`,
      );
      break;
    case 'no_token':
      console.log(
        `Hote non initialise pour "${agent}" : le jeton operateur (${paths.operatorToken}) est absent. ` +
          `L'hote l'ecrit au demarrage ; un hote anterieur a la separation des jetons n'ecrit que ` +
          `host.token. Relancez "aziz deploy --local ${agent}" et reessayez.`,
      );
      break;
    case 'empty_token':
      console.log(
        `Hote non initialise pour "${agent}" : le jeton operateur (${paths.operatorToken}) est vide. ` +
          `Relancez "aziz deploy --local ${agent}" et reessayez.`,
      );
      break;
    case 'unsupported':
      console.log(
        `Hote trop ancien pour "${agent}" : il ne supporte pas encore les approbations via CLI. ` +
          `Redeployez l'agent (aziz deploy --local ${agent}) une fois la version a jour.`,
      );
      break;
    case 'transport':
      console.log(`Echec de la communication avec l'hote de "${agent}" : ${failure.error}`);
      break;
  }
}

/** {@link callHostFrame} plus {@link logHostFailure} -- what `approvals list` needs. */
async function callHost(
  azizHome: string,
  agent: string,
  frame: Record<string, unknown>,
  sendFrame: SendHostFrame,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const result = await callHostFrame(azizHome, agent, frame, sendFrame);
  if (result.ok) return result;
  logHostFailure(azizHome, agent, result);
  return { ok: false };
}

/** Shape of one `approvals_list` entry, as answered by the live host (see `@aziz/core`'s `ApprovalRequest`). */
interface PendingApproval {
  id: string;
  tool: string;
  input: Record<string, unknown>;
  reason: string;
  requestedAt: string;
  timeoutMs: number;
}

/** A short argument the human typed at the CLI, purely numeric and at most 3 digits, is a 1-based index. */
const INDEX_REF_PATTERN = /^\d{1,3}$/;

function isIndexRef(ref: string): boolean {
  return INDEX_REF_PATTERN.test(ref);
}

/** Display cap for a combined reason/input summary (CLI and dashboard agree on the same 160 chars). */
const APPROVAL_DISPLAY_MAX_CHARS = 160;

/** The tool's main argument (mirrors `@aziz/core`'s `policy.ts` `mainArgument`, display-only here). */
function summarizeInput(input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) return undefined;
  for (const key of ['command', 'file_path', 'notebook_path', 'path', 'url']) {
    const value = input[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * `reason` (why the policy asked) plus, when available, the tool's main
 * argument (e.g. the Bash command itself) -- truncated to
 * {@link APPROVAL_DISPLAY_MAX_CHARS}. Never journaled: this reads straight
 * off the live `approvals_list` answer, which the host never persists with
 * input values (only `inputKeys`, see `HostApprovalGate`'s `safeData`).
 */
function approvalDisplayText(p: PendingApproval): string {
  const reason =
    typeof p.reason === 'string' && p.reason.length > 0 ? p.reason : '(raison inconnue)';
  const summary = summarizeInput(p.input);
  const combined = summary !== undefined ? `${reason} -- ${summary}` : reason;
  return combined.length > APPROVAL_DISPLAY_MAX_CHARS
    ? `${combined.slice(0, APPROVAL_DISPLAY_MAX_CHARS)}…`
    : combined;
}

function formatTtl(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  return `${String(minutes)}min`;
}

/** Fetch the agent's live pending approvals, printing the failure (via {@link logHostFailure}) on error. */
async function fetchPending(
  azizHome: string,
  agent: string,
  sendFrame: SendHostFrame,
): Promise<{ ok: true; pending: PendingApproval[] } | { ok: false }> {
  const result = await callHostFrame(azizHome, agent, { kind: 'approvals_list' }, sendFrame);
  if (!result.ok) {
    logHostFailure(azizHome, agent, result);
    return { ok: false };
  }
  const pending = Array.isArray(result.value) ? (result.value as PendingApproval[]) : [];
  return { ok: true, pending };
}

/**
 * `--all`'s confirmation gate: the operator must retype the agent's name
 * verbatim (never just `y`/`yes` -- resolving every pending approval for the
 * wrong agent is exactly the mistake this guards against).
 */
async function confirmAgentName(agent: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = await rl.question(
      `Retapez le nom de l'agent ("${agent}") pour confirmer la resolution de TOUTES ses approbations en attente : `,
    );
  } finally {
    rl.close();
  }
  return answer.trim() === agent;
}

/** A plain yes/no readline prompt: only `o`/`oui`/`y`/`yes` (case-insensitive) count as yes. */
async function confirmYesNo(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = await rl.question(prompt);
  } finally {
    rl.close();
  }
  const normalized = answer.trim().toLowerCase();
  return normalized === 'o' || normalized === 'oui' || normalized === 'y' || normalized === 'yes';
}

interface ResolveOptions {
  all?: boolean;
  yes?: boolean;
  note?: string;
}

/** Shared body of `approvals approve` and `approvals deny`. */
async function runResolveCommand(
  sendFrame: SendHostFrame,
  agent: string,
  idOrIndex: string | undefined,
  approved: boolean,
  opts: ResolveOptions,
): Promise<void> {
  const azizHome = resolveAzizHome();
  const verb = approved ? 'approuvee' : 'refusee';

  if (opts.all === true) {
    if (idOrIndex !== undefined) {
      console.log("--all ne prend pas d'id ni d'index en argument.");
      return;
    }
    const fetched = await fetchPending(azizHome, agent, sendFrame);
    if (!fetched.ok) return;
    if (fetched.pending.length === 0) {
      console.log(`Aucune approbation en attente pour "${agent}".`);
      return;
    }
    if (opts.yes !== true) {
      const confirmed = await confirmAgentName(agent);
      if (!confirmed) {
        console.log('Annule : confirmation refusee.');
        return;
      }
    }
    let resolved = 0;
    for (const p of fetched.pending) {
      const result = await resolveApprovalViaHost(
        azizHome,
        agent,
        p.id,
        approved,
        cliPrincipal(),
        sendFrame,
      );
      if (result.ok) {
        resolved += 1;
        console.log(`Approbation ${p.id} ${verb} pour "${agent}".`);
      } else {
        logHostFailure(azizHome, agent, result);
      }
    }
    console.log(
      `${String(resolved)}/${String(fetched.pending.length)} approbation(s) ${verb}(s) pour "${agent}".`,
    );
    if (opts.note !== undefined) console.log(`  note : ${opts.note}`);
    return;
  }

  if (idOrIndex === undefined) {
    console.log('id, index ou --all requis.');
    return;
  }

  let id = idOrIndex;
  if (isIndexRef(idOrIndex)) {
    // TOCTOU guard (M4): the operator typically chose this index from an
    // EARLIER "approvals list" run. `fetchPending` re-fetches the list fresh
    // right here, but between that display and this call the pending set can
    // still have changed again (another approval arrived, expired, or was
    // resolved elsewhere) -- so the index is re-resolved to an id and that
    // resolution is ECHOED, right now, before anything is sent. Only the
    // resolved `item.id` is ever sent to the host -- never the index itself.
    const fetched = await fetchPending(azizHome, agent, sendFrame);
    if (!fetched.ok) return;
    const index = Number.parseInt(idOrIndex, 10);
    const item = fetched.pending[index - 1];
    if (item === undefined) {
      console.log(
        `index ${idOrIndex} hors limites (1..${String(fetched.pending.length)}) pour "${agent}".`,
      );
      return;
    }
    id = item.id;

    console.log(`index ${idOrIndex} -> ${item.id}  [${item.tool}]  ${approvalDisplayText(item)}`);
    if (opts.yes !== true) {
      const confirmed = await confirmYesNo('Confirmer la resolution de cette approbation ? [o/N] ');
      if (!confirmed) {
        console.log('Annule : confirmation refusee.');
        return;
      }
    }
  }

  const result = await resolveApprovalViaHost(
    azizHome,
    agent,
    id,
    approved,
    cliPrincipal(),
    sendFrame,
  );
  if (!result.ok) {
    logHostFailure(azizHome, agent, result);
    return;
  }
  console.log(`Approbation ${id} ${verb} pour "${agent}".`);
  if (opts.note !== undefined) console.log(`  note : ${opts.note}`);
}

/** Register `aziz approvals list|approve|deny`. */
export function registerApprovalsCommand(program: Command, options: ApprovalsOptions = {}): void {
  const sendFrame = options.sendFrame ?? defaultSendHostFrame;
  const approvals = program.command('approvals').description("Approbations en attente d'un agent");

  approvals
    .command('list')
    .description(
      "Lister les approbations en attente d'un agent (numerotees : utilisez l'index avec approve/deny)",
    )
    .argument('<agent>', "nom de l'agent")
    .option('--json', 'sortie JSON brute (tableau ApprovalRequest complet)')
    .action(async (agent: string, opts: { json?: boolean }) => {
      const result = await callHost(
        resolveAzizHome(),
        agent,
        { kind: 'approvals_list' },
        sendFrame,
      );
      if (!result.ok) return;
      const pending = (Array.isArray(result.value) ? result.value : []) as PendingApproval[];
      if (opts.json === true) {
        console.log(JSON.stringify(pending, null, 2));
        return;
      }
      if (pending.length === 0) {
        console.log(`Aucune approbation en attente pour "${agent}".`);
        return;
      }
      const now = Date.now();
      pending.forEach((p, i) => {
        const ttlMs = new Date(p.requestedAt).getTime() + p.timeoutMs - now;
        console.log(
          `${String(i + 1)}) ${p.id}  [${p.tool}]  ${approvalDisplayText(p)}  (expire dans ${formatTtl(ttlMs)})`,
        );
      });
    });

  approvals
    .command('approve')
    .description('Approuver une demande en attente (par id ou par index #, ou --all)')
    .argument('<agent>', "nom de l'agent")
    .argument(
      '[idOrIndex]',
      "id, ou index 1-based tel qu'affiche par 'approvals list' -- omis avec --all",
    )
    .option('--all', 'approuver toutes les approbations en attente')
    .option(
      '--yes',
      'ne pas demander de confirmation (avec --all, ou avec une resolution par index)',
    )
    .option(
      '--note <note>',
      'note locale (affichee, non transmise -- le protocole ne la porte pas)',
    )
    .action(async (agent: string, idOrIndex: string | undefined, opts: ResolveOptions) => {
      await runResolveCommand(sendFrame, agent, idOrIndex, true, opts);
    });

  approvals
    .command('deny')
    .description('Refuser une demande en attente (par id ou par index #, ou --all)')
    .argument('<agent>', "nom de l'agent")
    .argument(
      '[idOrIndex]',
      "id, ou index 1-based tel qu'affiche par 'approvals list' -- omis avec --all",
    )
    .option('--all', 'refuser toutes les approbations en attente')
    .option(
      '--yes',
      'ne pas demander de confirmation (avec --all, ou avec une resolution par index)',
    )
    .option(
      '--note <note>',
      'note locale (affichee, non transmise -- le protocole ne la porte pas)',
    )
    .action(async (agent: string, idOrIndex: string | undefined, opts: ResolveOptions) => {
      await runResolveCommand(sendFrame, agent, idOrIndex, false, opts);
    });
}
