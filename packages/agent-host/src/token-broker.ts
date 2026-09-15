/**
 * The Claude subscription token, handed to the `claude` child through an
 * inherited file descriptor instead of its environment block (plan
 * `docs/plans/token-broker.md`, lot A — closing the environment vector of
 * threat-model C1).
 *
 * ## Why there is no broker to call
 *
 * The obvious shape — a Unix socket the child asks for a credential — was
 * rejected in §2.1 of the plan and, before it, in ADR-0014: the helper would
 * run under the SAME uid as the model, Node exposes no `getpeereid`, and a
 * genealogy check that allows `claude` allows every `Bash` it spawns. **A
 * helper the model can call is a helper the model calls.**
 *
 * The descriptor inverts the problem: there is nothing to call. The secret is
 * handed over once, at the birth of the process, into a pipe the CLI drains
 * during its own bootstrap — before the model has a single tool.
 *
 * ## The mechanism, measured on CLI 2.1.261
 *
 * `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` is what Claude Code uses to pass
 * its own subscription to its own children (`claude plugin eval`). The
 * environment carries only the NUMBER of a descriptor; the CLI reads it
 * "until newline or end-of-stream", destructively when it is a pipe, then
 * `delete`s the variable from its own `process.env`.
 *
 * Reproduced here, on this machine, against the installed binary:
 *
 * ```
 * fresh CLAUDE_CONFIG_DIR + HOME, no login at all, prompt "ping"
 *   without the descriptor : "Not logged in · Please run /login"
 *   with the descriptor    : 401 authentication_failed, api_retry, OAuth path
 * ```
 *
 * The witness is what makes it decisive: with no descriptor the CLI has no
 * credential to try, with one it goes on the wire as an OAuth SUBSCRIPTION
 * token — not as an API key (`apiKeyHelper` answers "401 API key is invalid"
 * for the very same string, §1.4 of the plan; that path is billed to the API
 * and is forbidden here).
 *
 * ## Three constraints this module encodes
 *
 * 1. **A pipe, never a regular file.** Handed a file descriptor, the CLI takes
 *    its `/dev/fd/<n>` branch: the read is non-destructive and the variable is
 *    NOT deleted, so the secret stays readable for the whole session. Only
 *    {@link CLAUDE_TOKEN_STDIO} is ever used.
 * 2. **Newline-terminated, then closed.** The CLI reads until a newline or the
 *    end of the stream; closing immediately is what makes the read terminate
 *    without a round-trip.
 * 3. **Fail-closed.** If the token cannot be delivered (vault unreadable,
 *    EPIPE because the child died first), the session fails and says so.
 *    There is NO automatic fallback to `CLAUDE_CODE_OAUTH_TOKEN` — a fallback
 *    would be exactly the hole, available on request.
 */

import {
  spawn,
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  type StdioOptions,
} from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';

/**
 * The descriptor number, fixed at 3 — the first one after stdio, and the one
 * Claude Code hard-codes for itself (`var Pf = 3` in the 2.1.261 binary).
 */
export const CLAUDE_TOKEN_FD = 3;

/** Name of the variable carrying the descriptor NUMBER (never the secret). */
export const CLAUDE_TOKEN_FD_ENV = 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR';

/**
 * `stdio` for a child that gets the token: four pipes, so `child.stdio[3]` is
 * a writable pipe on the child's fd 3. `'pipe'` and not a file descriptor of
 * our own: see constraint 1 above.
 */
export const CLAUDE_TOKEN_STDIO: StdioOptions = ['pipe', 'pipe', 'pipe', 'pipe'];

/** Message key of the start-up refusal, used by the RUNBOOK and the tests. */
export const TOKEN_FD_UNSUPPORTED_KEY = 'claude.token_fd.unsupported';

/**
 * Narrow a child spawned with {@link CLAUDE_TOKEN_STDIO} back to the type that
 * says its three standard streams exist.
 *
 * Node's own typings only give `ChildProcessWithoutNullStreams` to the
 * three-element `['pipe','pipe','pipe']` overload; a four-element array falls
 * back to `ChildProcess`, whose `stdin`/`stdout`/`stderr` are nullable. They
 * are not null here — every one of the four entries is `'pipe'` — so this is
 * the one place that says so, once, with the reason, instead of scattering
 * non-null assertions over every stream handler.
 */
export function pipedChild(child: ChildProcess): ChildProcessWithoutNullStreams {
  return child as ChildProcessWithoutNullStreams;
}

/** Thrown when the token could not be handed to a spawned child. */
export class ClaudeTokenServeError extends Error {
  constructor(message: string) {
    super(`jeton Claude non remis au descripteur ${String(CLAUDE_TOKEN_FD)} : ${message}`);
    this.name = 'ClaudeTokenServeError';
  }
}

/** Thrown at host start-up when the installed CLI ignores the descriptor. */
export class ClaudeTokenFdUnsupportedError extends Error {
  constructor(detail: string) {
    super(
      `${TOKEN_FD_UNSUPPORTED_KEY} : le binaire claude installe n'honore plus ` +
        `${CLAUDE_TOKEN_FD_ENV}. Le jeton d'abonnement ne peut etre remis que par ` +
        `l'environnement, ce que ce projet refuse (modele de menaces C1). ${detail}`,
    );
    this.name = 'ClaudeTokenFdUnsupportedError';
  }
}

/** Reported to the caller so it can journal `token.served` / `token.serve_failed`. */
export interface ClaudeTokenServeResult {
  ok: boolean;
  /** Failure reason, never the secret. */
  error?: string;
}

/**
 * One spawn's token delivery: the secret, plus where to report the outcome.
 *
 * Deliberately a per-RUN value rather than a backend option: the vault is read
 * for each turn, so a rotated token takes effect on the next turn with no
 * redeploy (plan §2.3).
 */
export interface ClaudeTokenDelivery {
  token: string;
  /**
   * Called exactly once, with the outcome. NEVER receives the token.
   *
   * AWAITED by the caller, and deliberately so: the runtime journals the
   * outcome here, and a fire-and-forget `void this.append(...)` would put an
   * unobserved promise on the hot path of a spawn — a write whose failure
   * nobody would ever see, on the one artefact that exists to be trusted after
   * the fact. Awaiting also pins the ordering of the journal's hash chain to
   * the order the events actually happened in.
   */
  onServed?: (result: ClaudeTokenServeResult) => void | Promise<void>;
}

/**
 * The environment additions for a child that receives the token: the
 * descriptor NUMBER and nothing else.
 *
 * This is the whole point of the lot — `env`, `printenv`, `/proc/self/environ`,
 * `ps -E` and `docker inspect` now return the string `"3"`.
 */
export function claudeTokenFdEnv(): Record<string, string> {
  return { [CLAUDE_TOKEN_FD_ENV]: String(CLAUDE_TOKEN_FD) };
}

/**
 * Write the token on the child's fd 3, newline-terminated, then close it.
 *
 * @returns Resolves once the pipe has been flushed and closed.
 * @throws {ClaudeTokenServeError} when the descriptor is absent (the child was
 *   not spawned with {@link CLAUDE_TOKEN_STDIO}) or the write failed — an
 *   EPIPE because the child died before reading, most typically. The caller
 *   MUST treat this as a failed session: there is no fallback.
 */
export async function serveClaudeToken(child: ChildProcess, token: string): Promise<void> {
  const pipe = child.stdio[CLAUDE_TOKEN_FD] as Writable | null | undefined;
  if (pipe === null || pipe === undefined || typeof pipe.write !== 'function') {
    throw new ClaudeTokenServeError('le processus enfant n’expose pas ce descripteur en ecriture');
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(new ClaudeTokenServeError(error.message));
    };
    pipe.once('error', fail);
    // `end` flushes and closes; its callback fires after the last byte left
    // this process, which is the moment the secret is out of our hands.
    pipe.end(`${token}\n`, () => {
      if (settled) return;
      settled = true;
      resolve();
    });
  });
}

/**
 * Start-up proof that the installed CLI still honours the descriptor (plan
 * §5, test T1).
 *
 * The contract is real but UNDOCUMENTED (decision D1): it is present and
 * functional in 2.1.261 and Claude Code uses it for its own children, which is
 * a good sign of stability and not a guarantee. So the host proves it at every
 * boot rather than discovering a silent regression in production — where the
 * only visible symptom would be an agent answering "Not logged in", and the
 * only tempting fix would be putting the secret back in the environment.
 *
 * How it proves it, without spending quota and without a fallback path:
 *
 * - a throw-away `HOME` and `CLAUDE_CONFIG_DIR` are created, so the descriptor
 *   is the ONLY credential the child could possibly have;
 * - the real token is written on fd 3;
 * - the run is killed at the first line that settles the question.
 *
 * `"Not logged in · Please run /login"` is the ONLY refusal: it is the exact
 * answer of the witness run (no descriptor at all), and therefore the exact
 * signature of "the descriptor was ignored". Anything else — a real answer, an
 * `api_retry`, a 401, a network failure — means the credential WAS picked up
 * (or that the machine is offline, which must not stop a host from booting).
 *
 * @throws {ClaudeTokenFdUnsupportedError} when the CLI answers "Not logged in".
 */
export async function smokeTestTokenFileDescriptor(
  binary: string,
  token: string,
  timeoutMs = 60_000,
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'aziz-tokenfd-'));
  try {
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'text',
      '--max-turns',
      '1',
    ];
    const child = pipedChild(
      spawn(binary, args, {
        cwd: home,
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: home,
          USER: process.env['USER'] ?? '',
          CLAUDE_CONFIG_DIR: join(home, '.claude'),
          ...claudeTokenFdEnv(),
        },
        stdio: CLAUDE_TOKEN_STDIO,
      }),
    );

    const verdict = await new Promise<'ok' | 'unsupported'>((resolve) => {
      let output = '';
      let done = false;
      const settle = (value: 'ok' | 'unsupported'): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        resolve(value);
      };
      const timer = setTimeout(() => {
        // A silent CLI is not a proof of regression: boot, and let the first
        // real turn fail loudly if something is actually broken.
        settle('ok');
      }, timeoutMs);
      timer.unref?.();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes('Not logged in')) settle('unsupported');
        // `api_retry`, an assistant message, a `result`: in every one of those
        // the credential was read. Stop there — the question is answered and
        // the run must not go on to spend a turn.
        else if (
          /"type":"(?:result|rate_limit_event)"|api_retry|"type":"assistant"/u.test(output)
        ) {
          settle('ok');
        }
      });
      child.on('error', () => {
        settle('ok');
      });
      child.on('close', () => {
        settle(output.includes('Not logged in') ? 'unsupported' : 'ok');
      });

      child.stdin.on('error', () => undefined);
      serveClaudeToken(child, token).catch(() => {
        settle('unsupported');
      });
      child.stdin.end('ping');
    });

    if (verdict === 'unsupported') {
      throw new ClaudeTokenFdUnsupportedError(
        'Le CLI a repondu « Not logged in » alors que le jeton lui etait remis sur le ' +
          'descripteur 3. Verifiez la version du binaire (stack.lock.json) avant toute autre chose.',
      );
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
