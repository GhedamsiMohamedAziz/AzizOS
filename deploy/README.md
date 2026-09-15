# Déploiement VPS — azizd

Ce répertoire contient tout ce qu'il faut pour installer `azizd` (le daemon
de supervision des agents) sur un VPS Ubuntu 22.04/24.04 ou Debian 12, selon
les décisions de `docs/plans/phase-2.md` (révision 2).

## Ce que fait le script

`install-azizd.sh` est **idempotent** : on peut le relancer autant de fois que
nécessaire, il ne fait que ce qui manque encore.

Étapes, dans l'ordre :

1. Vérifie qu'il tourne en root (`sudo`).
2. Crée l'utilisateur système `aziz` (home `/var/lib/aziz`, shell `nologin`)
   s'il n'existe pas déjà.
3. Installe `git` et `curl` si absents.
4. Installe Node 24 via le dépôt officiel NodeSource si absent ou trop ancien
   (`node --version` doit être >= 24).
5. Installe Docker CE via le script officiel `get.docker.com` si absent, puis
   ajoute `aziz` au groupe `docker` (voir avertissement ci-dessous).
6. Clone (ou met à jour avec `git pull --ff-only`) le dépôt dans `/opt/aziz`,
   puis `corepack enable`, `pnpm install --frozen-lockfile`, `pnpm build`.
7. Crée `/var/lib/aziz/.aziz` en mode `0700`, appartenant à `aziz` — c'est là
   que vit le coffre de secrets et le socket admin (`azizd.sock`).
8. Installe `deploy/systemd/azizd.service` dans `/etc/systemd/system/` et
   fait `systemctl enable --now azizd`.
9. **UFW n'est jamais activé par défaut.** Avec `--with-ufw`, le script
   exécute `ufw allow OpenSSH` **avant** `ufw enable` — jamais l'inverse, pour
   ne jamais couper la session SSH en cours.
10. Affiche un récapitulatif (chemins, commandes utiles, tunnel SSH).

## Prérequis VPS

- Ubuntu 22.04, Ubuntu 24.04, ou Debian 12.
- Accès `root` ou `sudo`.
- Accès réseau sortant (egress) pour NodeSource, Docker, GitHub/pnpm registry.
- Le port SSH doit déjà être accessible **avant** d'utiliser `--with-ufw` (le
  script garantit l'ordre des règles, mais un accès SSH cassé au préalable ne
  se répare pas tout seul).

## ⚠️ Avertissement — socket Docker = accès root-équivalent

Ajouter l'utilisateur `aziz` au groupe `docker` lui donne un accès
**root-équivalent** à la machine entière : quiconque peut parler au socket
Docker peut lancer un conteneur privilégié montant n'importe quel chemin de
l'hôte. C'est un compromis assumé (phase 2, révision 2, point 10) : `azizd`
a besoin de piloter l'API Docker Engine pour superviser les conteneurs
d'agents.

Conséquences pratiques :

- Le durcissement systemd (`NoNewPrivileges`, `ProtectSystem=strict`,
  `PrivateTmp`) protège la machine des **agents supervisés**, pas d'une
  compromission d'`azizd` lui-même.
- Traitez toute compromission du processus `azizd` comme une compromission
  root complète du VPS.
- Aucun secret d'agent (jeton GitHub, jeton Claude) n'est jamais placé dans
  l'environnement d'un conteneur (`docker inspect` le restituerait en clair) :
  tout passe par le coffre monté dans `/data` et n'atteint que les process
  enfants spawnés par `agent-host` (voir `docs/plans/phase-2.md`, révision 2,
  point 3).

## Flux d'installation pas à pas

```bash
# 1. Cloner ce dépôt sur votre poste (ou copier deploy/ sur le VPS)
scp -r deploy/ aziz-admin@vps:/tmp/aziz-deploy

# 2. Se connecter au VPS
ssh aziz-admin@vps

# 3. Lancer l'installation (URL du dépôt à adapter)
sudo AZIZ_REPO_URL=https://github.com/votre-org/aziz.git \
  /tmp/aziz-deploy/install-azizd.sh

# 3bis. Variante avec pare-feu (SSH garanti avant activation)
sudo AZIZ_REPO_URL=https://github.com/votre-org/aziz.git \
  /tmp/aziz-deploy/install-azizd.sh --with-ufw

# 4. Vérifier le service
systemctl status azizd
journalctl -u azizd -f
```

## Tunnel SSH vers le socket admin

L'API admin d'`azizd` n'écoute **jamais** sur un port TCP — uniquement sur un
socket Unix `$AZIZ_HOME/azizd.sock` (mode `0600`). Pour l'atteindre depuis
votre poste :

```bash
ssh -L /tmp/azizd.sock:/var/lib/aziz/.aziz/azizd.sock aziz@vps
```

Puis pointez le CLI local vers `/tmp/azizd.sock` (voir `docs/RUNBOOK.md` et
`aziz --server` une fois le flux disponible en phase 2/3).

## Mise à jour

Relancer simplement le script :

```bash
sudo /opt/aziz-deploy/install-azizd.sh   # ou le chemin où vous l'avez copié
```

Il détecte que l'utilisateur, Node, Docker et l'unit systemd existent déjà,
fait un `git pull --ff-only` + rebuild, et redémarre le service via
`systemctl enable --now azizd` (qui redémarre si l'unit a changé, sinon
laisse tourner le service déjà actif — utilisez `systemctl restart azizd`
pour forcer un redémarrage après une mise à jour du code sans changement
d'unit).

## Désinstallation manuelle

Il n'y a pas de script de désinstallation automatique (risque de suppression
accidentelle de secrets). Étapes manuelles :

```bash
# 1. Arrêter et désactiver le service
sudo systemctl stop azizd
sudo systemctl disable azizd
sudo rm /etc/systemd/system/azizd.service
sudo systemctl daemon-reload

# 2. Supprimer le code et le build (garde le coffre de secrets)
sudo rm -rf /opt/aziz

# 3. Supprimer les données et secrets (IRRÉVERSIBLE — sauvegardez d'abord)
sudo tar czf /root/aziz-backup-$(date +%Y%m%d).tar.gz /var/lib/aziz
sudo rm -rf /var/lib/aziz

# 4. Supprimer l'utilisateur système
sudo userdel aziz

# 5. (optionnel) Retirer Docker et Node si plus utilisés par autre chose
#    sur cette machine — non fait automatiquement, vérifiez les autres
#    usages avant de désinstaller.
```
