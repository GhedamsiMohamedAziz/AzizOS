# syntax=docker/dockerfile:1
#
# Agent runtime image (phase 2, lot D).
#
# One container = one agent, driven entirely by its `/data` volume (the
# on-disk agent layout: agent.yaml, voice.md, secrets.age, identity/,
# state/, workspace/, claude-config/ — see packages/cli/src/home.ts and
# packages/agent-host/src/host-config.ts). No port is ever exposed: this
# process only talks to Slack (outbound, Socket Mode) or, in chat mode, to
# whatever pipes lines into its stdin.
#
# Build (native, local dev): scripts/build-agent-image.sh
# Build for the VPS (linux/amd64): see that script's header comment.

# ---------------------------------------------------------------------------
# Stage 1: build the monorepo and produce a self-contained @aziz/agent-host
# deploy directory (dist + prod node_modules only, no devDependencies).
# ---------------------------------------------------------------------------
# Base image pinned BY DIGEST, not by tag (phase 4 review, minor 15). `node:24-slim`
# is a moving tag: the same Dockerfile built twice a week apart produces two
# different base layers, which makes a reproducible build impossible and means
# a compromised or simply regressed upstream push lands in the next rebuild
# with nothing to notice it. This digest is the multi-arch INDEX digest, so it
# resolves correctly for both the native (arm64) dev build and the linux/amd64
# VPS build.
#
# To move it: `docker pull node:24-slim && docker buildx imagetools inspect
# node:24-slim`, take the top-level Digest, replace BOTH occurrences below,
# and rebuild. Never bump one without the other — the build and runtime stages
# must share a base.
FROM node:24-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e AS build

RUN corepack enable && corepack prepare pnpm@11.8.0 --activate

WORKDIR /repo
COPY . .

RUN pnpm install --frozen-lockfile
RUN pnpm build

# Real pnpm 11 syntax is `pnpm --filter <pkg> deploy <dir>` (the filter is a
# global option, not a `deploy` subcommand flag — `pnpm deploy --filter ...`
# is rejected). `--legacy` is required too: pnpm 10+ otherwise refuses to
# deploy from a workspace that hasn't opted into
# `inject-workspace-packages=true`, which this monorepo has not (see
# `pnpm deploy --help` and ERR_PNPM_DEPLOY_NONINJECTED_WORKSPACE, verified
# locally). The legacy deploy still resolves `@aziz/core` correctly and
# copies `dist/` even though it is gitignored: deploy does not filter by
# `.gitignore`/`files` the way `npm pack` does.
RUN pnpm --filter @aziz/agent-host deploy --prod --legacy /out

# ---------------------------------------------------------------------------
# Stage 2: minimal runtime, non-root, no build tools.
# ---------------------------------------------------------------------------
FROM node:24-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e

# node:24-slim ships a built-in `node` user at uid/gid 1000. Drop it so uid
# 1000 is free for the agent's own user (the identity the plan asks for).
RUN userdel -r node 2>/dev/null || true \
    && groupadd -g 1000 aziz \
    && useradd -m -u 1000 -g 1000 -s /bin/bash aziz

# git: agents commit as part of their work. curl/ca-certificates: needed
# only to install the claude CLI below (kept installed since the agent may
# also use them at runtime, e.g. fetching a release asset).
RUN apt-get update \
    && apt-get install -y --no-install-recommends git curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# claude CLI, official installer, pinned version, installed as the unprivileged
# runtime user so it lands in ~aziz/.local (no root-owned files needed at
# runtime). Verified empirically: the installer needs no TTY and completes
# cleanly under `su -c` with no shell attached.
#
# RISQUE ASSUMÉ, documenté: this is a `curl | bash` of a script fetched at
# BUILD time from claude.ai, over TLS, with no signature and no pinned hash.
# It is the vendor's only supported install path, and the alternative
# (`npm install -g @anthropic-ai/claude-code`) trades it for trusting the npm
# registry — a different supply chain, not a shorter one. What bounds it: the
# fetch happens at image build (never at runtime, never inside an agent's
# session), it runs as the unprivileged `aziz` user, the version is pinned,
# and the resulting image is what gets deployed, so a later upstream change
# cannot alter a running agent. See docs/SECURITY.md.
#
# Fallback (documented, not used here): if the install.sh path ever breaks in
# a build environment (TTY requirement, network policy blocking claude.ai),
# swap this RUN for `npm install -g @anthropic-ai/claude-code@<version>`,
# which needs no root-owned home directory tweaks but does need root to write
# under the global npm prefix.
ARG CLAUDE_CODE_VERSION=2.1.261
RUN su aziz -c "curl -fsSL https://claude.ai/install.sh | bash -s -- ${CLAUDE_CODE_VERSION}"

ENV PATH="/home/aziz/.local/bin:${PATH}"

# `/data` is the agent's one and only volume. Docker seeds a freshly created
# named volume from the image content at this path (including ownership),
# so chown-ing it here — before the VOLUME instruction — is what lets the
# non-root `aziz` user write into a brand-new volume on first start; without
# this, `/data` would be created root:root by the Docker daemon and every
# `mkdir`/`writeFile` in agent-host's startup (state/, workspace/, host.pid)
# would fail with EACCES. (Alternative considered: fix ownership in the
# entrypoint instead — rejected because the task pins ENTRYPOINT to the bare
# `node /app/dist/main.js` process, leaving no room for a chown step to run
# first.)
RUN mkdir -p /data && chown aziz:aziz /data
VOLUME ["/data"]

COPY --from=build --chown=aziz:aziz /out /app

# Product content the host resolves next to its own `dist/` (see
# `resolvePlaybooksDir` / `resolveSkillsCatalogPath` in host-config.ts): the
# playbooks an autonomous task may reference, and the curated, commit-pinned
# catalogue `skill_acquire` may install from. Read-only to the agent user by
# ownership (root:root) — the runtime only ever reads them.
COPY --from=build /repo/playbooks /app/playbooks
COPY --from=build /repo/skills-catalog.json /app/skills-catalog.json

WORKDIR /data
USER aziz

ENV AZIZ_AGENT_DIR=/data
ENV CLAUDE_CONFIG_DIR=/data/claude-config
ENV NODE_ENV=production

# No EXPOSE: this image never listens on a port (Slack Socket Mode is
# outbound-only; chat mode is stdin/stdout only).

# Healthy == the host process is up (pidfile) AND it is still ticking: idle
# mode (AZIZ_IDLE=1, the mode azizd starts every container in) rewrites
# /data/state/heartbeat every 30 s, so anything older than 90 s means a wedged
# process that still holds its pidfile. `find -mmin -1.5` accepts the
# fractional minute on GNU findutils (verified on this very base image);
# `test -n "$(...)"` turns "no match" into a failure, since find itself exits
# 0 when it simply finds nothing.
#
# A Slack-mode host does not write the heartbeat, so the freshness clause is
# skipped when AZIZ_IDLE is not set.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD test -f /data/state/host.pid \
    && { [ "${AZIZ_IDLE}" != "1" ] || test -n "$(find /data/state -name heartbeat -mmin -1.5)"; } \
    || exit 1

ENTRYPOINT ["node", "/app/dist/main.js"]
