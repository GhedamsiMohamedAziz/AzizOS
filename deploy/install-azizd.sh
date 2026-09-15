#!/usr/bin/env bash
#
# install-azizd.sh — installation idempotente de azizd sur un VPS Ubuntu 22.04/24.04
# ou Debian 12.
#
# Ce script peut être ré-exécuté sans dégât : chaque étape vérifie l'état
# actuel avant d'agir (utilisateur déjà créé, Node déjà en version >= 24,
# Docker déjà installé, service déjà activé, etc.).
#
# Usage:
#   sudo ./install-azizd.sh [--with-ufw]
#
# Variables d'environnement:
#   AZIZ_REPO_URL   OBLIGATOIRE. URL git du dépôt à cloner/mettre à jour dans
#                   /opt/aziz. Il n'y a volontairement PAS de défaut : le
#                   placeholder historique (un nom d'organisation factice) était
#                   une cible de squattage permanente — quiconque enregistrait
#                   ce nom faisait cloner, builder et exécuter son code en root
#                   sur tout VPS dont l'opérateur avait oublié la variable
#                   (modèle de menaces H12).
#   AZIZ_REF        Optionnel. Tag ou branche à déployer. Un tag est vérifié
#                   par `git verify-tag` (signature GPG) et l'installation
#                   échoue s'il n'est pas signé ou si la signature est mauvaise.
#
# Voir deploy/README.md pour le détail du flux et les avertissements de sécurité.

set -euo pipefail

# ---------------------------------------------------------------------------
# Constantes
# ---------------------------------------------------------------------------

AZIZ_USER="aziz"
AZIZ_HOME_DIR="/var/lib/aziz"
AZIZ_VAULT_DIR="${AZIZ_HOME_DIR}/.aziz"
AZIZ_INSTALL_DIR="/opt/aziz"
AZIZ_REPO_URL="${AZIZ_REPO_URL:?AZIZ_REPO_URL est obligatoire : indiquez l'URL git du dépôt aziz à déployer (ex. AZIZ_REPO_URL=https://github.com/mon-org/aziz.git sudo -E ./install-azizd.sh). Aucun défaut n'est fourni volontairement — voir H12 dans docs/security/threat-model.md.}"
AZIZ_REF="${AZIZ_REF:-}"
NODE_MAJOR_REQUIRED=24
# Empreinte SHA-256 du script officiel get.docker.com effectivement revue.
# Vide = pas de vérification possible, et le script REFUSE alors d'exécuter le
# téléchargement : installez Docker vous-même (`apt-get install docker.io`),
# ou renseignez l'empreinte que vous avez revue.
GET_DOCKER_SHA256="${GET_DOCKER_SHA256:-}"
SYSTEMD_UNIT_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/systemd/azizd.service"
SYSTEMD_UNIT_DST="/etc/systemd/system/azizd.service"

WITH_UFW=0

for arg in "$@"; do
  case "$arg" in
    --with-ufw)
      WITH_UFW=1
      ;;
    *)
      echo "Argument inconnu: $arg" >&2
      echo "Usage: sudo $0 [--with-ufw]" >&2
      exit 1
      ;;
  esac
done

log() {
  printf '==> %s\n' "$1"
}

# Port réellement écouté par sshd, d'après sa configuration effective.
# `sshd -T` imprime la configuration résolue (`port 2222`); sur certaines
# distributions le binaire n'est pas dans le PATH de root, d'où le repli sur
# /usr/sbin/sshd. En dernier recours: 22, le défaut d'OpenSSH.
detect_ssh_port() {
  local port=""
  local sshd_bin
  for sshd_bin in sshd /usr/sbin/sshd /usr/local/sbin/sshd; do
    port="$(command -v "${sshd_bin}" >/dev/null 2>&1 && "${sshd_bin}" -T 2>/dev/null | awk '/^port /{print $2; exit}')" || port=""
    if [[ -n "${port}" ]]; then
      break
    fi
  done
  if [[ ! "${port}" =~ ^[0-9]+$ ]] || (( port < 1 || port > 65535 )); then
    port=22
  fi
  printf '%s\n' "${port}"
}

# ---------------------------------------------------------------------------
# (a) Vérification root/sudo
# ---------------------------------------------------------------------------

if [[ "${EUID}" -ne 0 ]]; then
  echo "Ce script doit être exécuté en root (utilisez sudo)." >&2
  exit 1
fi

# ---------------------------------------------------------------------------
# (b) Utilisateur système aziz
# ---------------------------------------------------------------------------

log "Vérification de l'utilisateur système '${AZIZ_USER}'"
if id "${AZIZ_USER}" >/dev/null 2>&1; then
  log "Utilisateur '${AZIZ_USER}' déjà présent, on continue."
else
  log "Création de l'utilisateur système '${AZIZ_USER}' (home ${AZIZ_HOME_DIR}, shell nologin)"
  useradd --system --create-home --home-dir "${AZIZ_HOME_DIR}" --shell /usr/sbin/nologin "${AZIZ_USER}"
fi

# ---------------------------------------------------------------------------
# (e) Paquets de base : git, curl
# ---------------------------------------------------------------------------

log "Vérification des paquets de base (git, curl)"
NEEDED_PKGS=()
command -v git >/dev/null 2>&1 || NEEDED_PKGS+=(git)
command -v curl >/dev/null 2>&1 || NEEDED_PKGS+=(curl)

if [[ "${#NEEDED_PKGS[@]}" -gt 0 ]]; then
  log "Installation des paquets manquants: ${NEEDED_PKGS[*]}"
  apt-get update -y
  apt-get install -y "${NEEDED_PKGS[@]}"
else
  log "git et curl déjà présents."
fi

# ---------------------------------------------------------------------------
# (c) Node 24 via NodeSource si absent ou trop ancien
# ---------------------------------------------------------------------------

node_version_ok() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  local major
  major="$(node --version | sed -E 's/^v([0-9]+).*/\1/')"
  [[ "${major}" -ge "${NODE_MAJOR_REQUIRED}" ]]
}

log "Vérification de Node.js >= ${NODE_MAJOR_REQUIRED}"
if node_version_ok; then
  log "Node $(node --version) déjà présent et suffisant."
else
  log "Installation de Node ${NODE_MAJOR_REQUIRED}.x via NodeSource"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR_REQUIRED}.x" | bash -
  apt-get install -y nodejs
  if ! node_version_ok; then
    echo "Échec: node --version reste < ${NODE_MAJOR_REQUIRED} après installation." >&2
    exit 1
  fi
  log "Node $(node --version) installé."
fi

# ---------------------------------------------------------------------------
# (d) Docker CE via get.docker.com si absent
# ---------------------------------------------------------------------------

log "Vérification de Docker CE"
if command -v docker >/dev/null 2>&1 && systemctl is-active --quiet docker 2>/dev/null; then
  log "Docker déjà installé et actif ($(docker --version))."
else
  # H12(2) : le script était téléchargé dans un chemin /tmp prévisible et non exclusif, sur
  # lequel tout utilisateur local pouvait poser un fichier lui appartenant
  # entre le `curl` et le `sh` -- exécution de code en root (CWE-377). Un
  # `mktemp -d` (0700, nom imprévisible) plus un trap de nettoyage ferment la
  # fenêtre ; le `sha256sum -c` ferme la seconde moitié du problème, à savoir
  # qu'on exécutait en root un script téléchargé sans jamais le vérifier.
  if [[ -z "${GET_DOCKER_SHA256}" ]]; then
    echo "Échec: Docker est absent et GET_DOCKER_SHA256 n'est pas renseigné." >&2
    echo "Installez Docker manuellement, ou fournissez l'empreinte SHA-256 du script" >&2
    echo "get.docker.com que vous avez revue (GET_DOCKER_SHA256=...)." >&2
    exit 1
  fi
  log "Installation de Docker CE via le script officiel get.docker.com"
  DOCKER_TMPDIR="$(mktemp -d)"
  trap 'rm -rf "${DOCKER_TMPDIR}"' EXIT
  chmod 0700 "${DOCKER_TMPDIR}"
  curl -fsSL https://get.docker.com -o "${DOCKER_TMPDIR}/get-docker.sh"
  printf '%s  %s\n' "${GET_DOCKER_SHA256}" "${DOCKER_TMPDIR}/get-docker.sh" \
    | sha256sum -c - \
    || { echo "Échec: empreinte du script get-docker.sh inattendue, rien n'a été exécuté." >&2; exit 1; }
  sh "${DOCKER_TMPDIR}/get-docker.sh"
  rm -rf "${DOCKER_TMPDIR}"
  trap - EXIT
  systemctl enable --now docker
fi

# AVERTISSEMENT DE SÉCURITÉ : ajouter un utilisateur au groupe docker lui donne
# un accès root-équivalent à la machine (le socket Docker permet de monter
# n'importe quel chemin hôte dans un conteneur privilégié). L'utilisateur
# système `aziz` a ce niveau d'accès UNIQUEMENT parce qu'azizd doit piloter
# l'API Docker Engine pour superviser les conteneurs d'agents (plan phase-2,
# décision 2 et révision 2 point 10). Le durcissement systemd protège des
# agents, pas d'azizd lui-même : traitez la compromission d'azizd comme une
# compromission root du VPS.
log "Vérification de l'appartenance de '${AZIZ_USER}' au groupe docker"
if id -nG "${AZIZ_USER}" | tr ' ' '\n' | grep -qx docker; then
  log "'${AZIZ_USER}' est déjà dans le groupe docker."
else
  log "Ajout de '${AZIZ_USER}' au groupe docker (ATTENTION: équivalent root, voir avertissement ci-dessus)"
  usermod -aG docker "${AZIZ_USER}"
fi

# ---------------------------------------------------------------------------
# (f) Déploiement d'azizd : clone/pull + build
# ---------------------------------------------------------------------------

# Toutes les opérations git tournent en tant qu'`aziz`, JAMAIS en root : le
# dépôt appartient à `aziz` (chown ci-dessous), et git refuse depuis 2.35.2
# d'opérer en root sur un dépôt appartenant à quelqu'un d'autre
# ("detected dubious ownership in repository"). Un `git pull` root ici casserait
# donc la deuxième exécution du script — exactement le cas idempotent qu'il
# promet de supporter.
log "Déploiement du dépôt dans ${AZIZ_INSTALL_DIR} (AZIZ_REPO_URL=${AZIZ_REPO_URL})"
if [[ -d "${AZIZ_INSTALL_DIR}/.git" ]]; then
  log "Dépôt déjà cloné, mise à jour (git pull, en tant que ${AZIZ_USER})"
  # Le chown précède le pull : si une exécution précédente a laissé des
  # fichiers root, `aziz` doit pouvoir écrire avant que git ne travaille.
  chown -R "${AZIZ_USER}:${AZIZ_USER}" "${AZIZ_INSTALL_DIR}"
  if [[ -z "${AZIZ_REF}" ]]; then
    runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" pull --ff-only
  else
    # HEAD sera positionné sur AZIZ_REF plus bas ; un `pull` sur un HEAD
    # détaché échouerait, et fusionnerait de toute façon une référence qu'on
    # a justement choisi de ne pas suivre.
    log "AZIZ_REF=${AZIZ_REF} : pas de pull, la référence est épinglée."
  fi
else
  if [[ -d "${AZIZ_INSTALL_DIR}" && -n "$(ls -A "${AZIZ_INSTALL_DIR}" 2>/dev/null)" ]]; then
    echo "Échec: ${AZIZ_INSTALL_DIR} existe déjà, n'est pas vide et n'est pas un dépôt git." >&2
    exit 1
  fi
  log "Clone initial du dépôt (en tant que ${AZIZ_USER})"
  mkdir -p "${AZIZ_INSTALL_DIR}"
  chown "${AZIZ_USER}:${AZIZ_USER}" "${AZIZ_INSTALL_DIR}"
  runuser -u "${AZIZ_USER}" -- git clone "${AZIZ_REPO_URL}" "${AZIZ_INSTALL_DIR}"
fi
chown -R "${AZIZ_USER}:${AZIZ_USER}" "${AZIZ_INSTALL_DIR}"

# H12(1) : sans référence épinglée, on déployait « la pointe de la branche par
# défaut du dépôt configuré », c'est-à-dire le dernier commit de qui que ce
# soit ayant pu pousser. Avec AZIZ_REF, on déploie une référence nommée -- et
# si c'est un TAG, sa signature est vérifiée AVANT le checkout. Une signature
# absente ou invalide arrête l'installation ; on ne déploie pas « quand même ».
if [[ -n "${AZIZ_REF}" ]]; then
  log "Récupération de la référence ${AZIZ_REF}"
  runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" fetch --tags --force origin
  if runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" rev-parse -q --verify "refs/tags/${AZIZ_REF}" >/dev/null; then
    log "Vérification de la signature du tag ${AZIZ_REF} (git verify-tag)"
    if ! runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" verify-tag "${AZIZ_REF}"; then
      echo "Échec: le tag ${AZIZ_REF} n'est pas signé, ou sa signature est invalide." >&2
      echo "Rien n'a été déployé." >&2
      exit 1
    fi
  else
    log "ATTENTION: ${AZIZ_REF} n'est pas un tag ; aucune signature à vérifier."
  fi
  runuser -u "${AZIZ_USER}" -- git -C "${AZIZ_INSTALL_DIR}" checkout --detach "${AZIZ_REF}"
fi

log "corepack enable + pnpm install --frozen-lockfile + pnpm build"
corepack enable
runuser -u "${AZIZ_USER}" -- bash -lc "cd '${AZIZ_INSTALL_DIR}' && corepack pnpm install --frozen-lockfile && corepack pnpm build"

# ---------------------------------------------------------------------------
# (g) Répertoire de coffre 0700 appartenant à aziz
# ---------------------------------------------------------------------------

log "Vérification du répertoire de coffre ${AZIZ_VAULT_DIR}"
if [[ -d "${AZIZ_VAULT_DIR}" ]]; then
  log "${AZIZ_VAULT_DIR} existe déjà, vérification des permissions."
else
  log "Création de ${AZIZ_VAULT_DIR} (0700, propriétaire ${AZIZ_USER})"
  mkdir -p "${AZIZ_VAULT_DIR}"
fi
chown "${AZIZ_USER}:${AZIZ_USER}" "${AZIZ_VAULT_DIR}"
chmod 0700 "${AZIZ_VAULT_DIR}"

# ---------------------------------------------------------------------------
# (h) Unit systemd
# ---------------------------------------------------------------------------

log "Installation de l'unit systemd azizd.service"
if [[ ! -f "${SYSTEMD_UNIT_SRC}" ]]; then
  echo "Échec: ${SYSTEMD_UNIT_SRC} introuvable." >&2
  exit 1
fi

if cmp -s "${SYSTEMD_UNIT_SRC}" "${SYSTEMD_UNIT_DST}" 2>/dev/null; then
  log "Unit déjà à jour."
else
  cp "${SYSTEMD_UNIT_SRC}" "${SYSTEMD_UNIT_DST}"
  systemctl daemon-reload
fi

log "Activation et démarrage du service azizd"
systemctl enable --now azizd.service

# ---------------------------------------------------------------------------
# (i) UFW optionnel — SSH d'abord, activation ensuite, JAMAIS l'inverse
# ---------------------------------------------------------------------------

if [[ "${WITH_UFW}" -eq 1 ]]; then
  log "Option --with-ufw: configuration d'UFW"
  if ! command -v ufw >/dev/null 2>&1; then
    log "Installation d'ufw"
    apt-get update -y
    apt-get install -y ufw
  fi

  # ORDRE CRITIQUE: on autorise SSH AVANT d'activer UFW. Inverser cet ordre
  # coupe la session SSH courante.
  #
  # Le profil `OpenSSH` d'ufw ouvre le port 22 et RIEN d'autre : sur un VPS
  # dont sshd écoute sur un port non standard (durcissement fréquent), s'y
  # fier revient à activer un pare-feu qui bloque sa propre session
  # d'administration. On demande donc son port réel à sshd.
  SSH_PORT="$(detect_ssh_port)"
  log "Autorisation de SSH sur le port détecté ${SSH_PORT} (ufw allow ${SSH_PORT}/tcp)"
  ufw allow "${SSH_PORT}/tcp"
  if [[ "${SSH_PORT}" == "22" ]]; then
    # Port standard : le profil nommé en plus, pour un `ufw status` lisible.
    log "Autorisation du profil OpenSSH (ufw allow OpenSSH)"
    ufw allow OpenSSH
  fi

  if ufw status | grep -q "Status: active"; then
    log "UFW déjà actif."
  else
    log "Activation d'UFW (ufw enable)"
    ufw --force enable
  fi
else
  log "UFW non touché (utilisez --with-ufw pour l'activer avec la règle OpenSSH garantie en premier)."
fi

# ---------------------------------------------------------------------------
# (j) Récapitulatif
# ---------------------------------------------------------------------------

cat <<SUMMARY

=====================================================================
Installation terminée.

Chemins:
  - Dépôt / build   : ${AZIZ_INSTALL_DIR}
  - Home système    : ${AZIZ_HOME_DIR}
  - Coffre azizd     : ${AZIZ_VAULT_DIR} (socket admin: ${AZIZ_VAULT_DIR}/azizd.sock)
  - Unit systemd     : ${SYSTEMD_UNIT_DST}

Commandes utiles:
  systemctl status azizd
  journalctl -u azizd -f
  systemctl restart azizd

Tunnel SSH vers le socket admin (depuis votre poste):
  ssh -L /tmp/azizd.sock:${AZIZ_VAULT_DIR}/azizd.sock ${AZIZ_USER}@<vps>

  Puis pointez le CLI local vers /tmp/azizd.sock (voir docs/RUNBOOK.md).

Mise à jour: ré-exécutez ce script (git pull + rebuild + restart du service).
=====================================================================
SUMMARY
