/**
 * `agent-host` process entry point (phase 1, lot G).
 *
 * One process = one agent, described entirely by the directory named in
 * `$AZIZ_AGENT_DIR` (see {@link agentDirLayout} for its shape). Three modes:
 *
 * - **Slack**: both tokens present in the vault, so a real `SlackChannelPort`
 *   is connected and this process then just waits on signals.
 * - **Chat**: otherwise stdin/stdout — every stdin line is one inbound
 *   message, replies go to stdout. This is what `aziz chat` drives.
 * - **Idle** (`AZIZ_IDLE=1`): the container default until Slack is connected.
 *   No channel is built and stdin is never read (a container started without
 *   `-i` gets an immediate EOF, which would end chat mode a few milliseconds
 *   after boot). The process stays alive, drains its inbox — work arrives
 *   over the host socket, or is requeued from a previous run — and rewrites
 *   `state/heartbeat` every 30 s, which is what the image HEALTHCHECK reads.
 *
 * Slack still wins over idle when the tokens are there: `AZIZ_IDLE` only says
 * "there is no stdin here", never "ignore the channel".
 *
 * This file is deliberately nothing but the process shell (env, signals,
 * stdin loop, exit codes); every decision it makes lives in
 * `host-config.ts` and `runtime.ts`, where it is directly testable. The
 * shell itself is exercised for real by the `aziz deploy --local` /
 * `aziz stop` lifecycle test in the CLI package.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { Company } from '@aziz/company';
import {
  AgeFileVault,
  assertSecureAzizHome,
  FileEventJournal,
  loadGitHubAuthFromVault,
  parseAgentConfig,
  writeLock,
  type HeldLock,
  createOplog,
} from '@aziz/core';

import {
  agentDirLayout,
  buildChannel,
  chatLineToMessage,
  ensureJournalHmacKey,
  readOtelConfig,
  resolveClaudeConfigDir,
  resolveForeignAgentDirs,
  resolvePlaybooksDir,
  resolveSkillsCatalogPath,
  type AgentDirLayout,
} from './host-config.js';
import { machineGhAllowed } from './github-identity.js';
import { HostRhythm } from './rhythm.js';
import { AgentRuntime } from './runtime.js';

/**
 * Heartbeat period, shared by idle mode and channel mode: freshness the image
 * HEALTHCHECK checks against 90 s, and what `aziz watch` reads (stale above
 * 5 min).
 */
const IDLE_TICK_MS = 30_000;

/** One `state/heartbeat` write; a failure is reported, never fatal. */
/** The host's own operational log (`state/host.log` when deployed). */
const log = createOplog('aziz-agent-host');

async function writeHeartbeat(path: string): Promise<void> {
  try {
    await writeFile(path, `${new Date().toISOString()}\n`, { mode: 0o600 });
  } catch (error) {
    log.warn('heartbeat write failed', { error });
  }
}

/**
 * Write `state/heartbeat` now, then every `intervalMs`. Used by channel mode
 * (Slack), where nothing else touched that file and every supervised agent
 * therefore looked heartbeat-less to `aziz watch` forever. The caller owns the
 * returned timer: channel mode is kept alive by its channel, so it `unref()`s
 * it. Deliberately NOT tied to `HostRhythm.beat` — the rhythm already runs its
 * own heartbeat clock in every mode, with its own anti-stacking guard.
 */
export function startHeartbeat(path: string, intervalMs: number): NodeJS.Timeout {
  void writeHeartbeat(path);
  return setInterval(() => {
    void writeHeartbeat(path);
  }, intervalMs);
}

/**
 * Reprendre `state/host.pid` à son nom, et rendre le verrou qui permettra de
 * l'effacer en partant.
 *
 * `deployLocal` a déjà écrit ce fichier depuis le PARENT, avec le pid de cet
 * enfant : cet appel le réécrit avec le même pid mais avec un jeton que ce
 * processus-ci est le seul à connaître. C'est ce jeton qui rend l'effacement
 * sûr (incident 2026-09-07, course 2) : une course déploiement/watch avait
 * brièvement produit deux hôtes vivants sur le même agent, et l'arrêt du
 * premier avait effacé le pidfile du SURVIVANT, rendant celui-ci invisible à
 * `aziz status`/`aziz watch` et déclenchant un troisième redéploiement.
 * Comparer les pids, ce que faisait `clearPidFileIfOwnedBySelf`, ne suffisait
 * pas : deux hôtes successifs peuvent porter le même numéro. Le jeton, lui, est
 * propre à une prise.
 *
 * Appelé TÔT, avant tout le démarrage lent, pour la même raison que le
 * gestionnaire d'arrêt est câblé en premier : un SIGTERM reçu dans cette
 * fenêtre doit trouver un verrou effaçable.
 */
export async function claimHostPidFile(layout: AgentDirLayout): Promise<HeldLock> {
  await mkdir(layout.stateDir, { recursive: true, mode: 0o700 });
  return writeLock(layout.hostPid, process.pid);
}

/**
 * M9: resolve `$AZIZ_HOME` to its CANONICAL form before it is used to build
 * this host's deny rules.
 *
 * §9 of the threat model credits H7's `assertSecureAzizHome` (which ends in
 * `realpathSync`) with covering non-canonical `$AZIZ_HOME` paths everywhere.
 * Verified against the actual call sites: it does, for `packages/cli/src/
 * home.ts`'s `resolveAzizHome` and `packages/azizd/src/main.ts`'s
 * `resolveAzizHome`, both of which already canonicalise before use. It does
 * NOT cover this process: `main.ts` used to read `process.env['AZIZ_HOME']`
 * RAW and hand it straight to `AgentRuntime`, which flows it unchanged into
 * `runtime.ts`'s `azizHomeDenyRules(this.options.azizHome)` — a `deny` rule
 * builder that works by pure string interpolation
 * (`Read(${azizHome}/${relative})`, …). A raw, non-canonical `$AZIZ_HOME`
 * (a trailing slash, a `./`, or — the common case in practice — `$TMPDIR`
 * itself being a symlink, e.g. macOS's `/tmp` -> `/private/tmp`) therefore
 * produced `deny` rules anchored on a path Claude Code's permission
 * matching would never actually see once the CLI resolves the real
 * filesystem path, silently un-sealing every path `azizHomeDenyRules`
 * exists to seal (`company.sqlite`, `dashboard.token`, `users.json`,
 * `*-hmac.key`, `*audit.ndjson`, …).
 *
 * Reuses `assertSecureAzizHome` (agent-host already depends on `@aziz/core`)
 * rather than a bare `realpathSync`: it is the SAME function the CLI and
 * `azizd` already run over this exact variable before a host is ever
 * spawned (`packages/cli/src/commands/deploy.ts` passes its
 * `resolveAzizHome()` result as this process's `AZIZ_HOME` env var), so
 * applying it again here is idempotent on the happy path and closes the gap
 * for every OTHER way this process can be started with `AZIZ_HOME` set
 * (a bare `node dist/main.js`, a systemd unit, a future backend) where
 * nothing upstream already validated it. It also creates the directory
 * (mode `0700`) when missing, matching what `resolveAzizHome` in the CLI and
 * `azizd` already do for the same variable — this process must not behave
 * differently from its siblings for the one value all three share.
 *
 * An unset (or blank) `$AZIZ_HOME` is unchanged: `undefined`, exactly as
 * before — a host started outside one keeps the phase-1/2 "no company OS"
 * behaviour.
 *
 * @throws {InsecureAzizHomeError} when set but not a trustworthy root.
 */
export function resolveAzizHome(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env['AZIZ_HOME'];
  if (raw === undefined || raw.trim() === '') return undefined;
  return assertSecureAzizHome(raw.trim());
}

/**
 * `$AZIZ_RUN_TIMEOUT_MS` — the backend's per-run cap, exposed rather than
 * widened blindly (phase 3 lesson: under evening throttling a legitimate
 * 12-turn task really does overrun the backend's 10-minute default, and the
 * fix is a knob the operator can raise for a long run, not a larger default
 * that hides a hung session from everyone else). Unset, malformed or
 * non-positive means "keep the backend's own default"; the runtime treats
 * `undefined` as exactly that.
 */
function resolveRunTimeoutMs(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env['AZIZ_RUN_TIMEOUT_MS'];
  if (raw === undefined || raw.trim() === '') return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

async function main(): Promise<void> {
  const agentDir = process.env['AZIZ_AGENT_DIR'];
  if (agentDir === undefined || agentDir.trim() === '') {
    throw new Error('AZIZ_AGENT_DIR is required');
  }
  const layout = agentDirLayout(agentDir);

  // --- Shutdown, wired FIRST -----------------------------------------------
  //
  // `deployLocal` writes `state/host.pid` from the PARENT, before this
  // process has run a line: from its very first instant a SIGTERM landing on
  // the default disposition kills it and leaves that pidfile behind. A stale
  // pidfile is not cosmetic -- `aziz status` reports a dead agent as running,
  // `aziz watch` decides against it, and the next `aziz stop` signals a pid
  // the kernel may since have handed to somebody else. So the handler goes in
  // before the slow start-up (sqlite, socket, `claude --version`, the cron
  // jobs), and everything it touches is optional: a stop can arrive before
  // any of it exists.
  let runtime: AgentRuntime | undefined = undefined;
  let rhythm: HostRhythm | undefined = undefined;
  let company: Company | null = null;

  // Le pidfile est la seule chose dont `aziz status` et `aziz stop` disposent,
  // donc il ne doit pas survivre au processus -- et il ne doit jamais être
  // effacé inconditionnellement, voir {@link claimHostPidFile}.
  const hostPidLock = await claimHostPidFile(layout);
  const clearPidFile = (): Promise<void> => hostPidLock.release();

  /**
   * The orderly shutdown, in the only order that works.
   *
   * 1. Interrupt the sessions. A beat's last stage is a drain, i.e. a whole
   *    turn: step 2 waits for the beat, so the turn has to be stopped first
   *    or `aziz stop` would take as long as the model does.
   * 2. Stop the clocks, and wait for the callbacks they already launched.
   * 3. Close the runtime and the company database, once nothing is writing.
   * 4. Clear the pidfile.
   *
   * Every step runs even if an earlier one failed, and each failure is named
   * on stderr (it lands in `state/host.log`) rather than silently skipping
   * what follows.
   */
  async function shutDownEverything(): Promise<void> {
    const steps: [string, () => Promise<unknown>][] = [
      ['interruption des sessions', () => runtime?.interruptSessions() ?? Promise.resolve()],
      ['arret du rythme', () => rhythm?.stop() ?? Promise.resolve()],
      ['arret du runtime', () => runtime?.shutdown() ?? Promise.resolve()],
      ['fermeture de la base compagnie', () => Promise.resolve(company?.close())],
      ['effacement du pidfile', clearPidFile],
    ];
    for (const [what, run] of steps) {
      try {
        await run();
      } catch (error) {
        log.error(`arret, ${what} a echoue`, { error });
      }
    }
  }

  let shuttingDown = false;
  const stop = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutDownEverything().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // --- End of shutdown wiring ----------------------------------------------

  const config = parseAgentConfig(await readFile(layout.agentYaml, 'utf8'));
  await mkdir(layout.stateDir, { recursive: true, mode: 0o700 });
  await mkdir(layout.workspace, { recursive: true, mode: 0o700 });

  const identity = (await readFile(layout.ageKey, 'utf8')).trim();
  const vault = AgeFileVault.create({ filePath: layout.secretsAge, identity });
  const journal = FileEventJournal.create({
    filePath: layout.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });

  // Slack, mail, both (composed behind one port), or neither — decided by what
  // the agent actually holds. `mail` is handed to the runtime as well, typed:
  // `mail_send` is a mail-specific act the generic channel seam cannot express.
  const { channel, mail } = await buildChannel(vault, config);

  // The company OS is shared by every agent of a `$AZIZ_HOME`; an agent
  // started outside one (a bare `AZIZ_AGENT_DIR`) simply has none, and keeps
  // the phase-1/2 behaviour.
  const azizHome = resolveAzizHome();
  company =
    azizHome === undefined || azizHome.trim() === ''
      ? null
      : new Company({ dbPath: join(azizHome, 'company.sqlite'), journal });

  // The product's own content (phase 4): the playbooks an autonomous task may
  // reference, and the curated catalogue `skill_acquire` is allowed to install
  // from. Both are resolved HERE, in the process shell, exactly like every
  // other file-backed input — the runtime is handed paths, never a notion of
  // where the product lives. Absent means the feature is off for this host.
  const playbooksDir = await resolvePlaybooksDir();
  const skillsCatalogPath = await resolveSkillsCatalogPath();
  // Telemetry endpoint, frozen in the operator's own `$AZIZ_HOME/config.json`
  // and never inherited from this process's environment (rev. 2 §6).
  const otel = await readOtelConfig(azizHome);
  const runTimeoutMs = resolveRunTimeoutMs(process.env);

  // Per-agent GitHub identity, checked ONCE at boot so the operator sees it
  // immediately rather than discovering it from a failed push three hours
  // later. Missing is not fatal: the agent works, it just cannot reach GitHub
  // -- and it will NOT fall back on the machine's `gh` login (the escape
  // hatch, `AZIZ_ALLOW_MACHINE_GH=1`, is dev-only and journals every turn).
  const gitToken = await loadGitHubAuthFromVault(vault, config.accounts.github).catch(() => null);
  if (gitToken === null && !machineGhAllowed()) {
    await journal.append({
      ts: new Date().toISOString(),
      agent: config.name,
      type: 'github.identity.missing',
      data: { source: 'host_boot', kind: config.accounts.github?.kind ?? null },
    });
    log.warn(
      `aucune identite GitHub dans le coffre de "${config.name}" — l'agent ne peut ni pousser ni ouvrir de PR. ` +
        `Corrigez avec \`aziz connect github ${config.name} --pat-file -\`.`,
    );
  }

  const agentRuntime = new AgentRuntime({
    config,
    stateDir: layout.stateDir,
    vault,
    journal,
    channel,
    mailPort: mail,
    configDir: resolveClaudeConfigDir(config),
    agentDir,
    workspaceCwd: layout.workspace,
    voicePath: layout.voiceMd,
    company,
    ...(playbooksDir === undefined ? {} : { playbooksDir }),
    ...(skillsCatalogPath === undefined ? {} : { skillsCatalogPath }),
    ...(otel === undefined ? {} : { otel }),
    ...(azizHome === undefined ? {} : { azizHome }),
    ...(runTimeoutMs === undefined ? {} : { claudeRunTimeoutMs: runTimeoutMs }),
    // Resolved once here so a broken `agents/` directory fails the START (the
    // operator sees it immediately), and re-resolved by the runtime before
    // every spawn so an agent created later is denied too.
    extraProtectedPaths: await resolveForeignAgentDirs(azizHome, config.name),
    resolveExtraProtectedPaths: () => resolveForeignAgentDirs(azizHome, config.name),
  });
  runtime = agentRuntime;

  await agentRuntime.start();

  // The agent's clock (phase 3, lot G). It owns every timer of the rhythm —
  // heartbeat, cron schedule, nightly retro, GitHub watchers — and each of
  // them goes through the runtime's single locking domain, so nothing here
  // can start work on top of a running turn.
  const agentRhythm = new HostRhythm({
    config,
    journal,
    stateDir: layout.stateDir,
    target: runtime,
    gitToken,
    // Shared with the runtime's `ambient` interjections (phase 5, ADR-0005):
    // one `max_proactive_per_hour` budget, one `state/proactive.json`, never
    // two independent counters over the same file.
    proactiveThrottle: agentRuntime.proactiveThrottleForSharing(),
  });
  rhythm = agentRhythm;
  await agentRhythm.start();

  if (channel !== null) {
    // The channel itself keeps the process alive, so this timer is `unref`ed;
    // it exists only so `aziz watch` (and the HEALTHCHECK) see a fresh
    // heartbeat for a Slack host too, not just an idle one.
    startHeartbeat(layout.heartbeat, IDLE_TICK_MS).unref();
    return;
  }

  if (process.env['AZIZ_IDLE'] === '1') {
    // Idle mode: no stdin, no channel. This timer writes the HEALTHCHECK's
    // heartbeat file and is deliberately NOT `unref()`ed — it is the only
    // thing keeping the process alive. The work itself (autonomy tick, inbox
    // drain) belongs to `HostRhythm.beat`, which owns the anti-stacking
    // guard; driving it from here too would let a slow turn stack.
    await writeFile(layout.heartbeat, `${new Date().toISOString()}\n`, { mode: 0o600 });
    setInterval(() => {
      void (async (): Promise<void> => {
        try {
          await writeFile(layout.heartbeat, `${new Date().toISOString()}\n`, { mode: 0o600 });
          await agentRhythm.beat();
        } catch (error) {
          log.error('idle tick failed', { error });
        }
      })();
    }, IDLE_TICK_MS);
    return;
  }

  const rl = createInterface({ input: process.stdin });
  let index = 0;
  for await (const line of rl) {
    const text = line.trim();
    if (text.length === 0) continue;
    index += 1;
    try {
      await agentRuntime.handleInbound(chatLineToMessage(text, index));
    } catch (error) {
      log.error('turn failed', { error });
    }
  }
  await shutDownEverything();
}

const isDirectRun =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  // This is the ONLY place `fatal:` is ever printed. It catches whatever
  // `main()` itself rejects with -- which, after the process forks off into
  // channel mode (the `return` right after `startHeartbeat` above) or idle
  // mode (its own `setInterval` tick, wrapped in its own try/catch), is
  // exactly the synchronous startup sequence: `runtime.start()` and
  // `rhythm.start()`, awaited here before either mode is entered.
  //
  // Incident 2026-09-07, 20:29-20:35: `runtime.start()` used to call
  // `refreshMemoryDigest()` (a best-effort read of `memory.sqlite`, re-run
  // before every turn anyway) with no try/catch of its own. A SQLITE_BUSY
  // there -- three hosts, the dashboard and the CLI sharing these files --
  // propagated straight out of `start()`, out of `main()`, and into this
  // `catch`, taking the whole host down on a transient lock instead of a
  // real initialization failure. That call (and the other non-critical
  // SQLite paths named in the incident: `recordSpend`, `memory_note`) is now
  // guarded in `runtime.ts` and journals `db.busy` instead of throwing, so
  // what reaches this `catch` today is what was always meant to: a genuine
  // failure to start (bad `agent.yaml`, an unreadable vault, a socket that
  // could not bind, ...).
  main().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    log.fatal(message);
    process.exit(1);
  });
}
