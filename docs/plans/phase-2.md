# Phase 2 — V1 : le VPS, les identités, la supervision

## Objectif

Deux agents à identités distinctes tournent en conteneurs sous la supervision du daemon `azizd` : images Docker, API admin locale (127.0.0.1), gestion des conteneurs, healthchecks + redémarrage, GitHub App par agent, script d'installation VPS idempotent. Tests réels contre le vrai Docker local (daemon vérifié actif). Aucun port entrant.

## Contraintes héritées

- **Aucun mock** : les tests conteneurs utilisent le vrai Docker (gated bruyant si daemon absent). Les suites GitHub App exigent de vraies clés (gated).
- **Abonnement uniquement** : dans un conteneur Linux, les identifiants Claude vivent dans `~/.claude/.credentials.json` (pas de trousseau macOS) → le volume de l'agent porte son `CLAUDE_CONFIG_DIR` ; le login se fait UNE fois par agent via `aziz agent login <name>` (exec interactif dans le conteneur). À vérifier empiriquement dès la première image.

## Décisions

1. **Paquet `azizd`** : daemon Node (même monorepo) ; API admin HTTP sur 127.0.0.1 uniquement (jamais 0.0.0.0), auth par jeton local (fichier 0600) ; endpoints : agents (list/create/start/stop/restart/freeze/thaw), logs (stream), health, audit (lecture du journal), version. Le CLI `aziz` parle à cette API quand `server` est configuré (sinon mode local phase 1 conservé).
2. **Conteneurs via l'API Docker Engine** (socket unix `/var/run/docker.sock`) appelée par `azizd` en HTTP local — dépendance minimale (undici/fetch sur socket unix), pas de lib Docker lourde ; PAS de socket Docker monté dans les conteneurs d'agents (règle sécurité).
3. **Image agent** (`deploy/docker/agent.Dockerfile`) : Node 24 slim, non-root (uid 1000 `aziz`), CLI `claude` installé par le script officiel, `@aziz/agent-host` copié depuis le build du monorepo ; volume unique `/data` (agent.yaml, voice.md, secrets, state, workspace, claude-config) ; healthcheck = présence de host.pid + fraîcheur du heartbeat fichier ; aucun port exposé.
4. **Image azizd** (`deploy/docker/azizd.Dockerfile`) : optionnelle en phase 2 (azizd peut tourner en systemd directement) — livrée mais le chemin principal VPS est systemd.
5. **Supervision** : azizd surveille les conteneurs (état + healthcheck), redémarre avec backoff exponentiel (max 5 tentatives/10 min), journalise chaque événement de cycle de vie dans son propre journal d'audit (FileEventJournal réutilisé).
6. **GitHub App par agent** : paquet `core` gagne un module `github-app.ts` (via `@octokit/auth-app` épinglé) : génération du JWT App, obtention du token d'installation, exposé à l'agent via le coffre + variable `GITHUB_TOKEN` éphémère injectée par le runtime au moment du spawn (jamais persistée) ; `aziz connect github <name> --app` (app_id, installation_id, clé .pem → coffre). Le flux PAT de la phase 1 reste.
7. **Installation VPS** : `deploy/install-azizd.sh` idempotent (Ubuntu/Debian) : utilisateur système `aziz`, Node 24, Docker, azizd en systemd (`azizd.service`), répertoires 0700, UFW : aucun port entrant hors SSH existant (le script ne touche pas à SSH), egress libre par défaut + doc pour allowlist (nftables) en option. Pas de tunnel entrant : Slack est déjà 100 % sortant (Socket Mode).
8. **`aziz server add <ssh-host>`** : phase 2 = documentation du flux (install script à lancer soi-même) + `aziz --server <url>` pour l'API locale via tunnel SSH (`ssh -L`) ; l'orchestration SSH automatisée attendra la phase 3.
9. **Isolation complète** : un conteneur = un volume nommé, réseau bridge par défaut sans ports publiés, `cap_drop: ALL`, `no-new-privileges`, mémoire/CPU limités par agent.yaml `limits` (nouveaux champs optionnels).
10. **CLI** : `aziz up|down|restart <name> --container`, `aziz freeze|thaw <name>`, `aziz audit <name> [--verify]`, `aziz logs -f`.

## Découpage

| Lot     | Contenu                                                                                                                                                                                        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A (moi) | Plan, scaffold `packages/azizd`, Dockerfiles squelettes, contrats API admin (types partagés dans core ou azizd/src/api-types.ts)                                                               |
| B       | Client Docker Engine (unix socket) + gestion de conteneurs azizd + supervision/backoff + tests réels Docker                                                                                    |
| C       | API admin HTTP 127.0.0.1 + auth jeton + endpoints + intégration CLI (`--server`) + tests réels                                                                                                 |
| D       | Image agent (Dockerfile + entrypoint) + build réel + test : conteneur démarre, host.pid apparaît, un message stdin traverse (sans Slack) ; login abonnement en conteneur vérifié empiriquement |
| E       | GitHub App (`core/github-app.ts` + connect github --app + injection éphémère) + tests gated                                                                                                    |
| F       | install-azizd.sh + azizd.service + docs RUNBOOK v2                                                                                                                                             |

## Révision 2 (après revue critique — vérifications locales : API Docker 1.54, socket ~/.docker/run/docker.sock, CapDrop/SecurityOpt/Memory acceptés en HTTP brut, `claude setup-token` existe)

1. **API admin sur socket Unix 0600** (`$AZIZ_HOME/azizd.sock`), pas de port TCP du tout — cohérent avec « aucun port entrant » de l'ARCHITECTURE ; l'accès distant passe par SSH (`ssh -L` sur le socket). Le jeton bearer disparaît (la permission = droits du fichier).
2. **Aucun exec interactif TTY** : le login Claude d'un agent se fait par **`claude setup-token` sur le poste** de l'opérateur → jeton OAuth abonnement stocké au coffre (`CLAUDE_OAUTH_TOKEN` via `aziz connect claude <name> --oauth-token`) ; le **runtime** l'injecte dans l'env du process `claude` enfant à chaque spawn. Le client Docker maison n'a donc jamais besoin du flux hijacké d'`exec` (fetch/undici suffit : create/start/stop/inspect/logs avec démultiplexage 8 octets).
3. **Aucun secret dans `Config.Env` du conteneur** (docker inspect le restitue en clair) : ni GITHUB_TOKEN ni CLAUDE_CODE_OAUTH_TOKEN dans l'env conteneur ; tout vient du coffre monté dans /data et n'atteint que l'env des process enfants spawnés par agent-host.
4. **Token GitHub App rafraîchi par spawn** : le module github-app frappe un token d'installation frais (TTL 1 h) à chaque tour de tâche ; une tâche > 1 h peut voir son token expirer (documenté ; rafraîchissement intra-tâche en phase 3).
5. **Identités Claude — demande à l'humain ajoutée** : en production, un agent = un compte Claude (abonnement) distinct ; pour les tests de phase 2, les agents locaux peuvent partager le jeton setup-token de l'opérateur (quota partagé, à ses risques). Décision de l'humain requise avant le déploiement VPS réel.
6. **Mode conteneur : `accounts.claude` obligatoire** (config_dir fixé à /data/claude-config par l'entrypoint) ; la commande unique reste `aziz connect claude` (le nom `aziz agent login` du plan initial est abandonné).
7. **UFW : PAS activé par défaut** ; `--with-ufw` optionnel qui garantit `ufw allow OpenSSH` AVANT `ufw enable` (jamais de perte de session SSH).
8. **`RestartPolicy: "no"` explicite** sur les conteneurs d'agents : azizd est le seul superviseur (backoff exponentiel, max 5/10 min, puis état `crash_looped` + événement journalisé — pas de tempête).
9. **Ordre des lots** : le lot B teste le cycle de vie sur `node:24-slim` (image neutre, explicitement) ; l'image agent arrive au lot D.
10. Recommandations intégrées : API épinglée `/v1.44` ; conteneurs/volumes de test étiquetés `aziz.test=1` + cleanup forcé en afterAll ; `freeze` = `docker pause` / `thaw` = `unpause` ; heartbeat frais < 90 s ; doc : l'utilisateur `aziz` du VPS a le socket Docker = root-équivalent (le durcissement protège des agents, pas d'azizd) ; build local natif (arm64), `--platform linux/amd64` documenté pour le VPS (buildx en phase 6).

## Critères de fin

- `pnpm verify` vert ; tests Docker réels verts en local.
- Deux agents en conteneurs locaux avec identités distinctes (agent.yaml différents), supervisés, un `docker kill` → redémarrage automatique journalisé.
- Un agent conteneurisé répond à un message (stdin exec ou Slack si jetons fournis d'ici là).
- GitHub App testée avec de vraies clés si fournies, sinon gated + revue du code.
- Revue en deux étapes ; docs à jour.
