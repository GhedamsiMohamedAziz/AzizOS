# Phase 6 — Lancement : visibilité, packaging, business

## Objectif

Rendre AZIZ **utilisable par un inconnu** : un dashboard local en lecture, une installation en une commande, une documentation d'accueil, et le dossier business. Critère spec : « un inconnu installe AZIZ en une commande, crée un agent en 10 minutes et le voit répondre » — adapté à notre réalité : répondre dans `aziz chat` en 10 minutes (Slack exige la création manuelle d'une app, documentée pas-à-pas).

## Contraintes héritées

Aucun mock ; abonnement uniquement ; aucun port entrant (le dashboard sert sur 127.0.0.1 UNIQUEMENT, lecture seule) ; plus d'exécuteurs Opus (4 coupures de session en 48 h — Sonnet partout, Opus réservé aux revues courtes) ; agents = PR-only sur le repo produit.

## Décisions

1. **Dashboard `packages/web`** : serveur node:http minimal (AUCUNE dépendance front — HTML/CSS/JS vanilla servi inline), 127.0.0.1:PORT choisi, LECTURE SEULE : agents (état, pid, dernier heartbeat), fils récents (journal), coûts (ledger via `@aziz/company` + cross-check), approbations en attente (via sockets hôtes), évals récents. Rafraîchi par polling fetch (pas de websocket). Zéro écriture, zéro secret affiché (les clés du coffre = noms seulement). `aziz dashboard` le lance et imprime l'URL.
2. **Packaging** : `npm pack` fonctionnel des paquets publiables (`@aziz/cli` en point d'entrée avec bins), script `install.sh` une commande (clone + corepack + build + lien global `aziz`) testé dans un conteneur Docker Ubuntu NEUF (le vrai test « inconnu ») ; version 0.1.0 taguée.
3. **Docs d'accueil** : `docs/QUICKSTART.md` (10 minutes chrono, vérifié en le suivant à la lettre dans le conteneur) ; README pointe dessus.
4. **`docs/BUSINESS.md`** : open core — OSS : cli/runtime/daemon/company (MIT) ; payant (plan de contrôle hébergé) : multi-serveurs, org chart web multi-tenant, marketplace de templates/skills curés, SSO/audit export ; ICP : équipes produit 2-30 vivant dans Slack+GitHub ; pricing proposé (par agent actif/mois) ; métriques d'activation (agent créé → première PR mergée). Rédigé sobrement, chiffres marqués comme hypothèses.
5. **Multi-canaux (Telegram/Discord)** : DIFFÉRÉ en dette documentée — le contrat ChannelPort le permet ; aucun testeur réel disponible (règle no-mock) et aucune demande utilisateur. ADR court.
6. **Télémétrie produit** : AUCUNE (opt-in spec → on ne livre rien en phase 6 ; not even opt-in — moins de surface).
7. **Robustesse pré-VPS** (issu du live) : `aziz deploy` détecte les pong-timeouts répétés dans host.log et redémarre l'hôte (supervision locale légère, même esprit que le superviseur conteneurs) ; `aziz status` montre la santé socket (âge du dernier événement).

## Découpage

| Lot     | Contenu                                                                                                                                 |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| A (moi) | Plan + revue critique                                                                                                                   |
| B       | Dashboard web + `aziz dashboard` + tests réels (serveur réel, fixtures = vrais fichiers d'état d'agents créés par les vraies fonctions) |
| C       | install.sh + test conteneur Ubuntu réel + QUICKSTART vérifié dedans + version 0.1.0                                                     |
| D       | BUSINESS.md + ADR multi-canaux + santé socket/redémarrage léger + revue deux étapes                                                     |

## Révision 2 (après revue critique — 11 bloquants intégrés)

1. **Supervision : un process résident dédié, `aziz watch`** (la décision 7 initiale reposait sur un mécanisme inexistant — aucun ping/pong hôte dans le code, et `deploy` sort après le spawn). `aziz watch` supervise TOUS les agents locaux : vivacité = pidfile + `kill(pid,0)` ; santé = âge du dernier événement du journal ET fraîcheur de `state/heartbeat` ; redémarrage via le chemin deploy avec verrou d'unicité ; possède son propre pidfile `$AZIZ_HOME/watch.pid` (un seul watch à la fois).
2. **Anti double-démarrage** : `deploy --local` vérifie `kill(pid,0)` sur le pidfile AVANT tout spawn (deux hôtes sur le même agentDir = journal HMAC corrompu) — refus explicite si vivant.
3. **Dashboard authentifié** : bind littéral `127.0.0.1`, jeton aléatoire imprimé dans l'URL au lancement et exigé sur chaque requête, vérification stricte de l'en-tête Host (anti DNS-rebinding), lecture seule absolue (seul `approvals_list` est jamais appelé sur les sockets hôtes — jamais resolve).
4. **Intégrité affichée** : la clé HMAC se dérive du coffre comme le fait le CLI — le dashboard affiche l'état `verify()` par agent et marque toute chaîne cassée en rouge ; il ignore une dernière ligne incomplète (append en cours).
5. **Source des agents = `$AZIZ_HOME/agents/*` sur disque** (pas l'API azizd — les agents de la phase 5 sont en mode local).
6. **Échappement systématique côté serveur** (journaux/textes = sources non fiables par décision de phase 5) : jamais d'innerHTML, tout passe par un échappeur HTML testé.
7. **Hôtes morts** : timeouts sur chaque connexion socket, ENOENT/ECONNREFUSED = « hôte arrêté » affiché, jamais de page figée ; TTL restant affiché sur les approbations (elles expirent en refus).
8. **Critère « inconnu » scindé** : NON-ASSISTÉ (prouvé en conteneur Ubuntu vierge, sans Docker-in-Docker : install.sh → agent create → doctor → dashboard servi) ; ASSISTÉ (hors CI : `aziz chat` répond avec un jeton `--oauth-token-file` fourni par l'humain — le login abonnement est interactif par nature). Repli corepack : `npm i -g pnpm@11.8.0`.
9. **Version : source unique = package.json racine**, lue à l'exécution par le CLI et azizd (fini le triple 0.0.1 codé en dur) ; livraison = tag git `v0.1.0` + install.sh depuis le clone — le critère `npm pack` est abandonné (dépendances workspace non publiées ; npm public = décision business ultérieure).
10. **BUSINESS.md** : tout chiffre est soit MESURÉ dans ce repo (coût/démo, coût/PR, tests), soit marqué HYPOTHÈSE ; la section offre payante liste explicitement ce qui n'existe pas encore.

## Critères de fin

Dashboard lisible sur 127.0.0.1 avec les vrais agents locaux ; `install.sh` vert dans un conteneur Ubuntu vierge et QUICKSTART suivi à la lettre y aboutit à une réponse d'agent ; BUSINESS.md relu ; `pnpm verify` vert ; revue APPROVE.
