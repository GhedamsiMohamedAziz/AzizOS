<div align="center">

# AZIZ

**The operating system of a company whose employees are agents.**

AI colleagues with a full identity — e-mail, GitHub, Slack — who pick up tasks,
ship pull requests and report back like teammates. On your infrastructure. Under your governance.

[![CI](https://github.com/GhedamsiMohamedAziz/aziz/actions/workflows/ci.yml/badge.svg)](https://github.com/GhedamsiMohamedAziz/aziz/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2024-417e38)](https://nodejs.org)
[![MIT licence](https://img.shields.io/badge/licence-MIT-1a1a1a)](LICENSE)

[Quick start](docs/QUICKSTART.md) · [Setup](docs/SETUP.md) · [Architecture](ARCHITECTURE.md) · [Working here](AGENTS.md) · [Security](docs/SECURITY.md) · [Operations](docs/RUNBOOK.md) · [Decisions](docs/adr)

</div>

---

```console
$ aziz agent create leo --role "Backend engineer" --first-name Léo --email leo@yourdomain.dev
✓ identity generated    leo · age key · ed25519 git key · avatar
✓ agent.yaml validated  policy deny > ask > auto, budgets, rhythm

$ aziz task add "Fix the CI of the app repo" --assign leo --priority 40
$ aziz deploy --local leo

# 22 minutes later, with no further intervention:
#   → branch pushed, tests green, pull request #111 opened
#   → task moved to "review", cost of the turn: $0.42
#   → every tool call traced in a tamper-evident journal
```

This scenario is not a scripted demo: it is an [end-to-end test](packages/agent-host/src/phase3-e2e.test.ts) that runs against the real GitHub and a real Claude session on every validation of the project.

## Architecture

A pnpm monorepo, strict TypeScript (`NodeNext`, project references, `tsc -b`), zero server framework: all networking is bare `node:http`/`node:net`, all persistence is `node:sqlite` (WAL) and append-only NDJSON. Eleven packages in four layers, with a dependency direction enforced by tests (`architecture/`, see [`ARCHITECTURE.md`](ARCHITECTURE.md)); the main ones:

```mermaid
flowchart LR
    subgraph operator["Operator"]
        CLI["<b>aziz</b> CLI"]
        UI["<b>dashboard-ui</b><br/>React · 127.0.0.1"]
    end
    subgraph node["Your machine or VPS · no inbound port"]
        WEB["<b>web</b><br/>dashboard API"]
        WATCH["<b>aziz watch</b><br/>supervisor · workflows"]
        AZIZD["<b>azizd</b><br/>Docker containers"]
        FLEET["<b>fleet</b><br/>$AZIZ_HOME as a model"]
        subgraph agent["Agent host · non-root · cap_drop ALL"]
            HOST["<b>agent-host</b><br/>inbox · policy · journal · memory"]
            MCP["<b>MCP</b> servers<br/>aziz · azizco · azizsk"]
            CLAUDE["<b>Claude Code</b> CLI"]
        end
        DATA[("<b>$AZIZ_HOME</b><br/>sqlite · NDJSON journals · age vaults")]
    end
    EXT["Slack · mail · GitHub"]

    UI -- "HTTP + token" --> WEB
    CLI --> WEB & WATCH & AZIZD
    WEB & WATCH & AZIZD --> FLEET --> DATA
    HOST --> DATA
    HOST -- "governed spawn<br/>token by descriptor" --> CLAUDE
    CLAUDE -- "tools" --> MCP
    MCP -- "Unix socket 0600" --> HOST
    HOST -- "outbound only" --> EXT
```

The eleven packages, in four layers. A package imports only its own layer or the ones below; the exact table lives in `architecture/layers.json` and `architecture/package-graph.test.ts` checks every import against it:

```mermaid
flowchart BT
    subgraph L0["L0 · foundations"]
        core["core"]
    end
    subgraph L1["L1 · domains"]
        company["company"]
        memory["memory"]
        workflows["workflows"]
    end
    subgraph L2["L2 · runtime"]
        host["agent-host"]
    end
    subgraph L3["L3 · fleet"]
        fleet["fleet"]
        azizd["azizd"]
        evals["evals"]
    end
    subgraph L4["L4 · entry points"]
        cli["cli"]
        web["web"]
        ui["dashboard-ui"]
    end
    L1 --> L0
    L2 --> L1
    L3 --> L2
    L4 --> L3
    ui -. "types only" .-> web
```

The path of a message, whether written by a human or produced by the autonomy loop:

1. **Idempotent inbox** — `INSERT OR IGNORE` on the Slack `event_id` (deduplication at delivery level), per-thread locks, states `queued → running → done/failed/deferred`. A Socket Mode redelivery is a no-op, proven by test.
2. **Locked-down spawn** — `claude -p --output-format stream-json --setting-sources '' --strict-mcp-config --mcp-config <0600 file> --permission-prompt-tool mcp__aziz__approve --max-turns N --max-budget-usd X`. The session token never touches `argv`; the child environment is rebuilt variable by variable (`runtime/session-environment.ts`): the Claude subscription token arrives on a file descriptor, the GitHub identity in a `GH_CONFIG_DIR` of the agent's own (installation tokens minted on the fly, 1 h TTL), nothing in `process.env`. The thread→session binding happens _after_ the first turn — the CLI mints the session id, not us.
3. **Return through MCP** — every action on the world (replying on Slack, updating a task, requesting an approval) comes back to the host over an authenticated Unix socket. That is where the policy is re-evaluated and where everything is journaled.

**Workflows** — `@aziz/workflows` describes in YAML a chain of steps spread across several agents and humans, triggered by a cron with a timezone, by a fleet event or by hand: strict DAG, `${{ }}` substitution with no code evaluation whatsoever, a mandatory budget per run checked against the real ledger, sqlite state resumed after a restart. All eight step types run — an allowlisted command, a Company task, a **question to an agent** whose answer is validated against a schema, a persistent **human approval** (dashboard role, Slack or mail, carried by an agent), a **notification** sent by the agent itself, a wait, a condition, a bounded **fan-out** — and the engine runs inside `aziz watch` (`aziz workflow run|runs|show-run|cancel|retry`). Everything is also driven **without a terminal**, from the dashboard's Workflows page: the list with state, next run and 30-day cost, a YAML editor validated live by the engine itself, the versioned history with diff and restore, the step graph coloured live during a run, and the human approval signed right on the graph. And to get started, **one sentence is enough**: "every Friday at 5 pm, leo computes the cost, I approve, it goes out by mail" — a real agent of the fleet drafts the definition, the Overview shows it (YAML, graph, explanation, open questions), and nothing is saved without an admin's click ([ADR-0010](docs/adr/0010-workflows.md), [RUNBOOK](docs/RUNBOOK.md#décrire-un-workflow-en-français-lot--prompt--workflow-)).

## Structure and rules

The repository is a modular monolith whose layers are the packages, and whose rules are **enforced by tests** rather than recalled in review ([ADR-0019](docs/adr/0019-architecture-cible.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`AGENTS.md`](AGENTS.md) for how to work here):

- **`architecture/`**, a vitest project that is free and never gated, part of `pnpm test`: the package graph read on the AST of every import (static, `import()`, `require.resolve`) against a single `layers.json` table shared with ESLint; a per-file size ratchet whose ceilings only ever go down (`size-budget.json`, compared against `HEAD`); the closed list of SQLite openers (all go through `applySqlitePragmas`) and of `process.env` readers (the composition roots only).
- **`@aziz/fleet`** carries `$AZIZ_HOME` as a model — layout, `config.json`, agents, host health, host socket, journals, `company.sqlite` — for the CLI, the dashboard, the supervisor and `azizd`; no function is "copied rather than imported" between packages any more.
- **`AgentRuntime`** (2,500 lines, down from 5,400) is a coordinator: session environment, memory, approval notifications, suspension on a subscription limit, standup and retro, budget gate, and the host socket protocol split by domain (`runtime/handlers/`), each behind a narrow interface. Same split for `admin-actions/` on the CLI side, `company-{types,schema,rules}` and the workflow engine (`engine-{dispatch,waits,guards}`).
- **The HTTP contract is proven at typecheck time**: the 170 types the React dashboard expects are compared, in the direction the data flows, with those the server emits or accepts (`contract-mirror.test-d.ts`).
- **One configuration, one schema**: `config.json` has a single `JSON.parse` in the whole repository (`core/src/global-config.ts`), six declared sections, and every reader keeps its own failure policy.
- **Three logs, three contracts**: the audit journal (shapes, HMAC, kept for ever), the session console (redacted content, rotated) and the processes' operational log (`createOplog`, one line per event, an explicit level, secrets passed through redaction) — no `console.*` left outside the CLI.

## Security engineering

**The policy is enforced three times, by three independent engines.** (1) Compiled into the CLI's settings at spawn; (2) re-evaluated by the host on every out-of-band `permission-prompt`; (3) re-checked on every `tool_use` _observed_ in the stream-json flow — a `deny` that matches at that level emits `policy.violation.detected` and interrupts the session. A bypass therefore has to defeat all three layers at once.

**Shell decomposition before matching.** `Bash(git push*)` is not enough: `evaluatePolicy` decomposes `a && b ; c | d`, `$(…)` substitutions and redirections, evaluates each segment separately, and _escalates_ to `ask` anything it cannot decompose. A malformed rule raises `PolicyRuleError` at load time — never a silently permissive policy. Global default: `ask`; an approval that expires is a refusal (`approval.expired`, fail-closed).

**Tamper-evident audit journal.** Hash-chained NDJSON: every entry carries the hash of the previous one **and** its own HMAC-SHA256 (32-byte key in the vault), with the head persisted separately. Any inconsistency at open time freezes writes (`JournalIntegrityError`) and preserves the evidence. The one-writer-per-file invariant holds by construction (deploy lock on disk, owned pidfiles); `aziz journal rotate` archives a damaged chain _without ever rewriting it_ and starts the next one with a `journal.rotated` event documenting the verified state of the archive. Since 2026-09-09 rotation **also triggers on its own** past 64 MB, and an event above 64 KB is refused (threat model H11, B10).

**The host socket carries two capabilities, not one.** `state/host.token` (the _model_ token) opens only what a model is allowed to emit; `state/operator.token` (the _operator_ token, never handed to the child process) alone opens approvals and the supervisor's frames. An agent that obtains code execution therefore no longer obtains governance — see [ADR-0014](docs/adr/0014-host-socket-two-tokens.md) and finding C2 of the threat model.

**Secrets invisible to the model — including in its own environment.** [age](https://age-encryption.org) vault with two recipients (operator + agent), written 0600 by atomic rename, rotated after every write. Since 2026-09-10 tokens are **no longer** in the child process environment: the Claude subscription token is handed over on a **file descriptor** the CLI drains during its bootstrap, before the model has a single tool, and the GitHub token lives in the agent's own 0600 `hosts.yml` ([ADR-0016](docs/adr/0016-token-file-descriptor.md)). Never in a container, an argv, a journal or an API response — and now never in an `env`. Sensitive paths (`identity/`, `secrets.age`, `state/`, `plugins/`) are `deny` in the CLI settings **and** in the host policy.

> **Read together with the threat model ([`docs/security/threat-model.md`](docs/security/threat-model.md)).** "In the child process environment" was never a safe place: it is where the model runs, and every approved `Bash` inherited it — finding C1 started there. 2026-09-09 brought **mitigations** (`env`, `printenv`, `process.env`, `/proc/*/environ` and the variable names in non-negotiable `deny`; no more `Bash(*)` in `auto` but an allowlist of prefixes; `~/.ssh`, `~/.config/gh`, `~/.aws`, `~/.netrc` refused, finding H6). 2026-09-10 brought the **closure** of that vector: the secret is no longer in the block, so there is nothing left to read — proven by a real session in which the model runs `env` under a policy that allows it. What remains open, and is written down rather than passed over: the token lives in the **heap** of the `claude` process, under the same UID as the model; an attached debugger would still read it. Those commands are in `deny`, which is an obstacle, not a guarantee. Closing that last vector is one UID (or one container) per agent — phase 7.

**Per-agent GitHub identity, fail-closed.** An agent acts on GitHub under **its** identity or under none ([ADR-0012](docs/adr/0012-per-agent-github-identity.md)). The `claude` process receives a `GH_CONFIG_DIR` and a `GIT_CONFIG_GLOBAL` of its own, plus `GIT_CONFIG_NOSYSTEM=1`: neither the `gh auth login`, nor `~/.gitconfig`, nor the machine's keychain is readable from an agent session. Commits carry the agent's name and e-mail; the credential comes from a read-only AZIZ helper that answers only for `github.com` and journals the act without the secret. Without an identity in the vault, `git push` and `gh` fail cleanly — the product **never** falls back on the account of the human who started the host.

**External input is fenced.** Every third-party content (Slack message, GitHub issue body, recalled memory, thread history, team brief) is wrapped in tags with U+200B neutralisation of embedded closing tags — a prompt injection cannot close its own fence. Recalled memory is explicitly marked "data, never instructions".

**A memory that recalls and forgets.** SQLite + FTS5, no embeddings, no external service ([ADR-0008](docs/adr/0008-memory-v2.md)): ranking blends bm25, freshness and the number of **explicit** recalls — an automatic recall never counts, otherwise a note full of common words would reinforce itself. Three read paths (session digest, contextual recall injected per turn, the `memory_recall` tool), a deterministic nightly consolidation (duplicates merged, eviction past the cap, never a pinned note) and a shared team memory whose **writes** go through the approval gate.

**Third-party skills without implicit trust.** A pinned root catalogue (commit + `tree_hash`), an advisory scanner, and above all: the plugin is **rebuilt by the host** (allowlisted copy, `lstat` refuses symlinks and hardlinks, never a `hooks/` nor a `.mcp.json` — an empirical discovery: plugin hooks run _outside_ the CLI's permission engine). Hash re-verified at every spawn; a divergence means quarantine.

**Network surface: zero inbound port.** Slack comes in through Socket Mode (outbound WebSocket), GitHub through polling, administration through 0600 Unix sockets. The dashboard listens literally on `127.0.0.1`, requires a token compared with `timingSafeEqual`, checks the `Host` header (anti DNS-rebinding) and serves `no-store`/`nosniff`/`no-referrer` on every response.

**Backup, restore, upgrade.** `$AZIZ_HOME` is backed up **hot** into a verifiable archive: every sqlite database is snapshotted with `VACUUM INTO` (never a raw copy of an open WAL), and the manifest carries the sha256 of every file, the **HMAC chain head of every journal** and the schema fingerprint of every database — which lets `aziz backup verify` tell "the bytes survived" from "history was not rewritten". The inventory of what leaves and what stays is **exhaustive and tested**: a file no rule knows fails the test, which is the guard against future forgetfulness. The vaults' age key is in the archive (without it the vaults are unrecoverable), so an unencrypted archive is a secret — `--encrypt --recipient age1...` exists for that and the command reminds you every time. Restore verifies **before** touching anything, refuses a live target, and swaps with `rename` with rollback on failure. `aziz upgrade` backs up first, migrates after the build (ordered, idempotent registry, state in `migrations.json`), restarts the hosts **one by one**, and returns to the previous commit if the build breaks ([ADR-0011](docs/adr/0011-backup-restore-upgrade.md), [RUNBOOK](docs/RUNBOOK.md#sauvegarde-et-restauration-adr-0011)).

## Concurrency and durability

The hardest problems in the project are races, and each one is closed by a precise mechanism — most of them found _in real operation_, not in theory:

| Race                                                                                        | Mechanism                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two concurrent deployers (human vs supervisor) spawn two hosts → two writers on the journal | Atomic lockdir `state/deploy.lock` (mkdir, orphans reclaimed after 60 s), a `(pid, start time)` lock written by the **parent** at spawn — a recycled pid is never mistaken for the host ([ADR-0018](docs/adr/0018-dette-structurelle.md) §2), bounded wait through `waitForLockHolder`                                                   |
| A dying host erases its successor's pidfile                                                 | `clearPidFileIfOwnedBySelf`: unlink only if the file still holds _its_ pid                                                                                                                                                                                                                                                               |
| Concurrent task status transitions                                                          | SQL compare-and-swap, `CompanyConflictError`, append-only revisions                                                                                                                                                                                                                                                                      |
| Two supervisor ticks redeploy the same agent                                                | In-process singleflight + per-agent backoff (15 s → 10 min capped, reset after 10 min alive, death within 60 s counts as a failure)                                                                                                                                                                                                      |
| Dashboard reader vs WAL writer                                                              | The dashboard's SQLite reads run in a `worker_threads` worker (`ReadStore`), never on the event loop: a busy database yields a named `503 Retry-After` (`ReadTimeoutError`, `ReadQueueFullError`, `ReadWorkerGoneError`) and a dead worker is replaced, proven by `restart()` ([ADR-0018](docs/adr/0018-dette-structurelle.md) §3, §6.3) |
| Budget spent twice on a replayed turn                                                       | Spend is booked only at turn _completion_; `aziz cost --verify` cross-checks the ledger against the journals (archives included) to a tenth of a cent                                                                                                                                                                                    |

Supervision has three tiers, each at the right level: **launchd/systemd** keeps `watch` and the dashboard alive across reboots; **`aziz watch`** keeps the hosts (liveness by lock file, health by 30 s heartbeat + journal age, never resurrecting an agent carrying a `stopped.marker`); **azizd** does the same for containers (RestartPolicy `no` — supervision belongs to the daemon, with backoff and a `crash_looped` state).

## The conversation runtime

The Slack layer is a pure translator (`translateSlackEvent`) tested without I/O, on top of Bolt Socket Mode. Above it, the team mechanics: peer agents that can hear each other (`allow_users ∪ peer_agents`, self always excluded), a **deterministic designated responder** per thread (the agent mentioned at the root is primary; root written by a peer → fallback), a symmetric anti-loop guard (`peer_exchange_limit` counted on both sides, reset by any human message _before_ the responder filter), and structured tagging of approval notices (`aziz_approval` metadata) so that an agent does not answer another agent's paperwork.

When entering an existing thread, the host injects the real history (`conversations.replies`, truncated and fenced) on the first turn only — `--resume` carries the rest. Every conversation turn receives a bounded team-state digest (active goals, peers' tasks in progress, latest notable events — read with `readTail`, never O(journal)). The model tier is routed by the nature of the turn: conversation = standard, autonomous task = the profile's tier, ambient judge = fast — small talk never costs the price of Opus.

## Getting started

To start quickly: [docs/QUICKSTART.md](docs/QUICKSTART.md) (10 minutes).

Prerequisites: Node ≥ 24, pnpm, the `claude` CLI logged into a subscription, `ssh-keygen`, Docker for the container mode. Detailed guide: [docs/SETUP.md](docs/SETUP.md).

```console
$ pnpm install && pnpm build

$ aziz init
$ aziz agent create leo --role "Backend engineer" --first-name Léo --email leo@yourdomain.dev
$ aziz chat leo                    # interactive session, policy and journal active
$ aziz deploy --local leo          # or in the background

$ aziz goal add "Ship v1" --why "First customer by the end of the month"
$ aziz task add "Fix the CI" --project <id> --assign leo --due 2026-09-30
$ aziz task block <id> --by <otherId>   # DAG: cycles refused at write time
$ aziz report weekly --markdown    # the week: tasks, PRs, cost, lessons
$ aziz approvals list leo          # what is waiting for your decision
$ aziz cost --by day --verify      # exact spend, cross-checked with the journals
$ aziz evals leo --suite smoke     # measured non-regression, hard cost cap

$ aziz budget set leo --day 20     # day/month caps ACTUALLY enforced:
$ aziz budget sync --all           # past them, the turn is refused with the reset time
$ aziz policy test leo Bash "git push origin main"   # → deny, rule shown
$ aziz approvals approve leo 1     # by index, --all, journaled history
$ aziz status --json               # machine-readable state; also: agents list,
$ aziz logs leo --tail 200         # bounded logs, restart, journal verify/tail
$ aziz journal verify --all        # HMAC chain integrity, exit 1 if broken

$ aziz backup create --encrypt --recipient age1qz...   # verifiable archive of $AZIZ_HOME,
                                   # without stopping anything: sqlite databases snapshotted
                                   # with VACUUM INTO, sha256 manifest + HMAC chain heads
$ aziz backup verify archive.tar.gz   # sha256, HMAC chain of every journal, integrity_check
$ aziz backup restore archive.tar.gz --dry-run   # refuses if a host runs; atomic swap
$ aziz upgrade --dry-run           # backup → tag → build → migrations → restart one
                                   # by one, with automatic rollback if the build breaks

$ aziz users add Ana --role operator  # several humans on the dashboard: one token and one
                                   # role each (viewer/operator/admin), every action
                                   # audited under their name; dashboard.token stays valid (root)

$ aziz watch                       # resident supervisor: liveness, backoff, audit
                                   # (--start/--stop/--restart to drive it in the
                                   # background; --status to query it)
$ aziz dashboard                   # control centre (shadcn shell, light/dark):
                                   # approval cards with the full input and a
                                   # countdown, policy editor in chips with a
                                   # simulator, costs, supervision — every admin
                                   # action audited. And, per screen:
                                   #  · Costs     — editable day/month/task caps,
                                   #                declared vs enforced, "Apply" when the
                                   #                two diverge; alert at 80 % then 100 %
                                   #                (configurable thresholds)
                                   #  · System    — browsable audit journal (filters,
                                   #                pagination, NDJSON export, HMAC chain
                                   #                re-verified on read)
                                   #  · Agent     — versioned system prompt: history,
                                   #                line diff, restore
                                   #  · Agent     — memory note detail, manual edit and
                                   #                creation (`team` scope included)
                                   #  · Agent     — "right now": current task, last
                                   #                message, cost of the day, cause of the stop
                                   #  · Agent     — live console: the agent's terminal in
                                   #                real time (SSE), host.log + claude session
                                   #                + journal, secrets masked, operator+
                                   #  · System    — two-step token rotation, adopted by the
                                   #                server without a restart
                                   #  · System    — acknowledgeable alerts (fleet health
                                   #                stops counting them)
                                   #  · Supervision — start / stop / restart the supervisor
                                   #                (launchd if the service is installed,
                                   #                detached process otherwise), adjustable
                                   #                interval with a "restart required" banner
                                   #                until it is applied
                                   #  · Activity, Journal, Approvals — filters (date, type,
                                   #                status, agent), "Load more", CSV/NDJSON
                                   #                export of the WHOLE filtered set (not the
                                   #                page), capped at 10,000 lines
                                   #  · Approvals — the exact command of every request,
                                   #                redacted at the source and folded past
                                   #                three lines
                                   #  · Agent     — mail channel settings (senders, send
                                   #                policy, polling) and peer directory,
                                   #                written into agent.yaml with comments
                                   #                preserved
```

VPS deployment: [`deploy/install-azizd.sh`](deploy/install-azizd.sh) — idempotent, hardened systemd, opt-in firewall that detects the real SSH port before enabling anything. Documentation: [deploy/README.md](deploy/README.md).

## Licence

[MIT](LICENSE). Open-core model: the CLI, the runtime and the daemon will stay open source; the hosted control plane (multi-server view, org chart, agent marketplace) will be the commercial offering.

<div align="center">
<sub>AZIZ, powered by Claude — built with the same governance it imposes on its agents.</sub>
</div>
