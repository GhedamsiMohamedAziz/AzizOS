#!/usr/bin/env bash
#
# Build the agent runtime image natively for local development (phase 2,
# lot D). Run from the repo root or anywhere: the build context is always
# resolved to the repo root regardless of cwd.
#
# For the VPS (linux/amd64), the local machine may be arm64 (Apple
# Silicon), so a native build here would produce an image the VPS can't run.
# Cross-build with buildx instead, e.g.:
#
#   docker buildx build --platform linux/amd64 \
#     -f deploy/docker/agent.Dockerfile -t aziz-agent:vps --load .
#
# (or push straight to a registry with --push instead of --load). Buildx
# multi-arch orchestration (registry, cache, CI) is deferred to phase 6 per
# docs/plans/phase-2.md; this script only covers the native dev path.

set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

docker build \
  -f "${repo_root}/deploy/docker/agent.Dockerfile" \
  -t aziz-agent:dev \
  "${repo_root}"
