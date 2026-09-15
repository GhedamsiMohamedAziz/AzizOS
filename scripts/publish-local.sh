#!/usr/bin/env bash
# Publie le commit courant comme copie installee (~/aziz-release/<sha>), bascule
# `current`, relance les services launchd et les hotes, puis elague les
# anciennes releases (RUNBOOK « Copie installee »).
#
# Ecrit apres l'incident 2026-09-09 : une boucle d'elagage ad hoc a supprime le
# lien `current` lui-meme (`*/` matche un lien vers un repertoire), et `aziz`
# est reste inutilisable jusqu'a ce qu'on s'en apercoive. Ici `current` et
# `bin` sont exclus par nom, et l'elagage ne s'execute qu'apres une bascule
# reussie.
set -euo pipefail

KEEP="${AZIZ_RELEASE_KEEP:-2}"
ROOT="${AZIZ_RELEASE_ROOT:-$HOME/aziz-release}"
REPO="$(cd "$(dirname "$0")/.." && pwd -P)"
SHA="$(git -C "$REPO" rev-parse --short HEAD)"
DEST="$ROOT/$SHA"

if [ -n "$(git -C "$REPO" status --porcelain)" ]; then
  echo "arbre de travail non propre : commitez ou remisez avant de publier" >&2
  exit 1
fi

mkdir -p "$DEST"
git -C "$REPO" archive HEAD | tar -x -C "$DEST"
(
  cd "$DEST"
  pnpm install --frozen-lockfile --offline --silent
  npx tsc -b
  pnpm --filter @aziz/dashboard-ui build >/dev/null
)
test -f "$DEST/packages/cli/dist/main.js"
test -f "$DEST/packages/dashboard-ui/dist/index.html"

previous="$(readlink "$ROOT/current" 2>/dev/null || true)"
ln -sfn "$DEST" "$ROOT/current"
echo "current -> $DEST (precedent : ${previous:-aucun})"

uid="$(id -u)"
for service in dev.aziz.dashboard dev.aziz.watch; do
  launchctl kickstart -k "gui/$uid/$service" || echo "launchd : $service non relance" >&2
done
sleep 15
curl -s -m 20 http://127.0.0.1:4780/healthz | head -c 120; echo

for agent in $(ls "$HOME/.aziz/agents"); do
  if [ -f "$HOME/.aziz/agents/$agent/state/host.pid" ]; then
    "$ROOT/bin/aziz" restart "$agent" | tail -1 || true
  fi
done

# Elagage : garder les KEEP plus recentes, jamais `current` ni `bin`.
current_target="$(basename "$(readlink "$ROOT/current")")"
count=0
for dir in $(ls -1t "$ROOT"); do
  [ -d "$ROOT/$dir" ] || continue
  case "$dir" in current|bin) continue ;; esac
  [ "$dir" = "$current_target" ] && continue
  count=$((count + 1))
  if [ "$count" -ge "$KEEP" ]; then
    rm -rf "${ROOT:?}/$dir"
    echo "elague : $dir"
  fi
done
