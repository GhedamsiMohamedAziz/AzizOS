#!/usr/bin/env bash
#
# install.sh -- installation en une commande d'AZIZ depuis un clone git.
#
# Cible : "un inconnu clone le depot et lance ce script" (phase 6, lot C).
# Idempotent : chaque etape verifie l'etat actuel avant d'agir, un
# ./install.sh peut etre relance sans effet de bord (rebuild propre).
#
# N'ecrit JAMAIS en dehors du depot ($REPO_ROOT) et de $HOME : pas de sudo,
# pas d'ecriture systeme (/usr/local/bin, /etc, ...). Le lien global de la
# commande `aziz` est un wrapper pose dans $HOME/.local/bin ; si ce
# repertoire n'est pas sur le PATH, le script imprime la ligne a ajouter.
#
# Usage:
#   ./install.sh
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_MAJOR_REQUIRED=24
PNPM_VERSION="11.8.0"
BIN_DIR="${HOME}/.local/bin"
BIN_PATH="${BIN_DIR}/aziz"
CLI_ENTRY="${REPO_ROOT}/packages/cli/dist/main.js"

log() {
  printf '==> %s\n' "$1"
}

fail() {
  printf 'Echec: %s\n' "$1" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# 1) Node >= 24
# ---------------------------------------------------------------------------

log "Verification de Node.js >= ${NODE_MAJOR_REQUIRED}"
if ! command -v node >/dev/null 2>&1; then
  cat >&2 <<EOF
Echec: node introuvable sur le PATH.

AZIZ requiert Node.js >= ${NODE_MAJOR_REQUIRED}. Installez-le, par exemple :

  Via nvm (recommande, pas de sudo) :
    curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    # rouvrez votre shell, puis :
    nvm install ${NODE_MAJOR_REQUIRED}
    nvm use ${NODE_MAJOR_REQUIRED}

  Via NodeSource (Debian/Ubuntu, avec sudo) :
    curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x | sudo -E bash -
    sudo apt-get install -y nodejs

Puis relancez ./install.sh.
EOF
  exit 1
fi

NODE_MAJOR="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
if [[ ! "${NODE_MAJOR}" =~ ^[0-9]+$ ]] || (( NODE_MAJOR < NODE_MAJOR_REQUIRED )); then
  cat >&2 <<EOF
Echec: Node $(node --version) detecte, mais AZIZ requiert Node.js >= ${NODE_MAJOR_REQUIRED}.

  Via nvm (recommande, pas de sudo) :
    nvm install ${NODE_MAJOR_REQUIRED}
    nvm use ${NODE_MAJOR_REQUIRED}

  Via NodeSource (Debian/Ubuntu, avec sudo) :
    curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x | sudo -E bash -
    sudo apt-get install -y nodejs

Puis relancez ./install.sh.
EOF
  exit 1
fi
log "Node $(node --version) OK."

# ---------------------------------------------------------------------------
# 2) pnpm via corepack, repli npm i -g pnpm si corepack absent/casse
# ---------------------------------------------------------------------------

log "Activation de pnpm (corepack enable)"
COREPACK_OK=1
if command -v corepack >/dev/null 2>&1; then
  if ! corepack enable >/dev/null 2>&1; then
    COREPACK_OK=0
  fi
else
  COREPACK_OK=0
fi

if [[ "${COREPACK_OK}" -eq 0 ]]; then
  log "corepack absent ou casse -- repli sur 'npm i -g pnpm@${PNPM_VERSION}'"
  npm install -g "pnpm@${PNPM_VERSION}" || fail "impossible d'installer pnpm (ni corepack, ni npm -g). Verifiez vos droits npm."
fi

command -v pnpm >/dev/null 2>&1 || fail "pnpm introuvable sur le PATH apres activation."
log "pnpm $(pnpm --version) OK."

# ---------------------------------------------------------------------------
# 3) Dependances + build
# ---------------------------------------------------------------------------

log "pnpm install --frozen-lockfile"
(cd "${REPO_ROOT}" && pnpm install --frozen-lockfile)

log "pnpm build"
(cd "${REPO_ROOT}" && pnpm build)

[[ -f "${CLI_ENTRY}" ]] || fail "build termine mais ${CLI_ENTRY} est absent."
chmod +x "${CLI_ENTRY}"

# ---------------------------------------------------------------------------
# 4) Lien global de la commande `aziz`
#
# Un wrapper dans $HOME/.local/bin plutot qu'un `npm link` global : aucun
# risque de permission (jamais d'ecriture hors du depot / $HOME), aucune
# dependance a l'emplacement du prefixe npm global de la machine, et
# idempotent (le fichier est simplement reecrit a chaque execution).
# ---------------------------------------------------------------------------

log "Installation du lanceur 'aziz' dans ${BIN_DIR}"
mkdir -p "${BIN_DIR}"

if [[ -e "${BIN_PATH}" || -L "${BIN_PATH}" ]]; then
  BIN_BACKUP="${BIN_PATH}.bak"
  log "Attention: ${BIN_PATH} existe deja -- sauvegarde vers ${BIN_BACKUP} avant ecrasement"
  # -P : copier le lien lui-meme, pas sa cible -- un symlink casse (cible
  # disparue) ferait echouer un cp qui dereference, et avorterait l'install
  # sous set -e precisement dans le cas que le test -L vient de detecter.
  cp -Pf "${BIN_PATH}" "${BIN_BACKUP}"
fi

# Chemin absolu de node resolu MAINTENANT (a l'install), pas au lancement du
# wrapper : celui-ci doit continuer a fonctionner meme si le PATH change plus
# tard (nvm switch, sous-shell sans profil, cron, ...).
NODE_BIN="$(command -v node)"
[[ "${NODE_BIN}" == /* ]] || fail "chemin de node non absolu (${NODE_BIN}) ; impossible d'ecrire un lanceur stable."

cat > "${BIN_PATH}" <<EOF
#!/usr/bin/env bash
exec "${NODE_BIN}" "${CLI_ENTRY}" "\$@"
EOF
chmod +x "${BIN_PATH}"

# ---------------------------------------------------------------------------
# 5) Verification finale
# ---------------------------------------------------------------------------

case ":${PATH}:" in
  *":${BIN_DIR}:"*)
    ON_PATH=1
    ;;
  *)
    ON_PATH=0
    ;;
esac

if [[ "${ON_PATH}" -eq 1 ]]; then
  log "Verification: aziz --version"
  aziz --version
  log "Installation terminee. 'aziz' est pret."
else
  log "Verification: ${BIN_PATH} --version"
  "${BIN_PATH}" --version
  cat <<EOF

Installation terminee, mais ${BIN_DIR} n'est pas sur votre PATH.
Ajoutez cette ligne a votre ~/.bashrc ou ~/.zshrc puis rouvrez votre shell :

  export PATH="${BIN_DIR}:\$PATH"

En attendant, utilisez le chemin complet : ${BIN_PATH}
EOF
fi
