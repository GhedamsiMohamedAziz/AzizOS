#!/usr/bin/env bash
#
# scripts/release.sh -- tag a release from the repo root's package.json
# version (phase 6, lot C, revision 2 point 9).
#
# This script does NOT run itself as part of any lot's delivery: the tag is
# posed at phase closure, by a human, deliberately -- not by an agent mid-lot.
# It exists so that closure is one command instead of a checklist to
# remember.
#
# What it does, in order:
#   1. Refuses on a dirty working tree (nothing to release from an
#      uncommitted state).
#   2. Runs `pnpm verify` (build + lint + format:check + test + secret/skill
#      scans) and refuses to tag if it is not green.
#   3. Reads the version from the root `package.json` (single source of
#      truth -- see `scripts/set-version.mjs`).
#   4. Refuses if the tag `v<version>` already exists locally or on origin.
#   5. Creates an annotated tag `v<version>`.
#   6. Pushes it to `origin`, ONLY when invoked with `--push` (default:
#      local tag only, with the push command printed for the human to run
#      once they are ready).
#
# Usage:
#   scripts/release.sh           # verify + tag locally, print the push command
#   scripts/release.sh --push    # verify + tag + push to origin
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

DO_PUSH=0
for arg in "$@"; do
  case "$arg" in
    --push)
      DO_PUSH=1
      ;;
    *)
      echo "Argument inconnu: $arg" >&2
      echo "Usage: $0 [--push]" >&2
      exit 1
      ;;
  esac
done

log() {
  printf '==> %s\n' "$1"
}

# ---------------------------------------------------------------------------
# 1) Working tree propre
# ---------------------------------------------------------------------------

log "Verification de l'arbre de travail"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "Echec: l'arbre de travail n'est pas propre (git status --porcelain non vide)." >&2
  echo "Committez ou nettoyez avant de relancer scripts/release.sh." >&2
  exit 1
fi
log "Arbre de travail propre."

# ---------------------------------------------------------------------------
# 2) pnpm verify
# ---------------------------------------------------------------------------

log "pnpm verify (build + lint + format + tests + scans)"
pnpm verify
log "pnpm verify: vert."

# ---------------------------------------------------------------------------
# 3) Version source unique : package.json racine
# ---------------------------------------------------------------------------

VERSION="$(node -p "require('./package.json').version")"
TAG="v${VERSION}"
log "Version a taguer : ${TAG} (source: package.json racine)"

# ---------------------------------------------------------------------------
# 4) Le tag n'existe pas deja
# ---------------------------------------------------------------------------

if git rev-parse -q --verify "refs/tags/${TAG}" >/dev/null; then
  echo "Echec: le tag ${TAG} existe deja localement." >&2
  exit 1
fi
if git ls-remote --exit-code --tags origin "${TAG}" >/dev/null 2>&1; then
  echo "Echec: le tag ${TAG} existe deja sur origin." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# 5) Tag annote
# ---------------------------------------------------------------------------

log "Creation du tag annote ${TAG}"
git tag -a "${TAG}" -m "AZIZ ${TAG}"

# ---------------------------------------------------------------------------
# 6) Push, seulement avec --push
# ---------------------------------------------------------------------------

if [[ "${DO_PUSH}" -eq 1 ]]; then
  log "Push du tag ${TAG} vers origin"
  git push origin "${TAG}"
  log "Release ${TAG} publiee (tag pousse vers origin)."
else
  cat <<EOF

Tag local cree : ${TAG}

Pour publier la release, poussez-le explicitement :

  git push origin ${TAG}

(ou relancez ce script avec --push)
EOF
fi
