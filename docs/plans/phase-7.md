# Phase 7 — L'exploitation : 24/7 supervisé, isolation par agent, discipline d'exploitation

**Date :** 2026-09-11 · **Statut :** cadrage, à trancher (D3, D4, D6, D7 ci-dessous) · **Précède :** rien n'est commencé.

## Objectif

Faire tourner une flotte d'agents **une semaine sans intervention manuelle**, sur une machine que
l'opérateur ne regarde pas, avec la garantie que le seul secret encore exposé au modèle
(le jeton d'abonnement dans le tas du processus `claude`, vecteur **M** du modèle de menaces
§9.4) ne soit plus lisible **par construction** et non plus par un `deny` textuel.

Critère de fin, en une phrase : un second RETEX couvrant 7 jours contigus, sans purge de
`$AZIZ_HOME`, sans redémarrage manuel du superviseur, avec zéro `watch.restart.failed` non
diagnostiqué, sur une flotte où chaque agent tourne sous un UID (ou un conteneur) qui n'est
pas celui du modèle d'à côté.

## Contraintes héritées

Aucun mock ; abonnement uniquement, jamais de clé API ; aucun port entrant ; `Bash` par allowlist
de préfixes et `deny` non négociables conservés comme **signal d'audit** même quand ils ne
protègent plus rien (threat-model §9.4) ; contrat `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`
gardé par le test de fumée au démarrage et la version du CLI épinglée (ADR-0016) ; e2e réels
bornés en dollars et en tours (phase 5, discipline du lot E).

## État au départ — ce que le README appelle « phase 7 » est déjà largement livré

Le périmètre annoncé (« déploiement supervisé 24/7, rotation de journal, budgets contraignants,
console d'admin ») a été consommé en grande partie par la phase 6 révisée et par le
feature-blitz de la phase 8. Inventaire vérifié dans le code le 2026-09-11 :

| Élément du périmètre          | État                                                                                                                                                                                                                      | Preuve                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Superviseur résident          | Livré : `aziz watch` (vivacité par verrou, santé par âge du journal et fraîcheur du heartbeat, redémarrage avec backoff, auto-redémarrage sur journal cassé, alertes `watch.restart.failed` à deux règles)                | `packages/cli/src/commands/watch*.ts`, RUNBOOK « Superviseur »                           |
| Supervision système du watch  | **Partiel** : launchd (macOS, plist épinglé sur `$AZIZ_HOME`) livré ; **aucune unit systemd pour `watch`** — `deploy/systemd/` ne contient que `azizd.service`                                                            | `deploy/systemd/`, `watch-control.ts` (aucune mention de systemd)                        |
| Rotation du journal           | Livré : archivage automatique de `audit.ndjson` au-delà de 64 Mo dans `state/archive/`, plus `aziz journal rotate`                                                                                                        | RUNBOOK « Rotation du journal »                                                          |
| Budgets contraignants         | Livré : garde jour/mois **avant** chaque tour (conversation, ambient, rétro, autonomie), `budget.exceeded` journalisé, reset UTC, UI « déclaré vs appliqué »                                                              | feature-blitz it. 2 ; `runtime.ts` (gardes `skipped_budget`), `autonomy.ts:475`          |
| Console d'admin               | Livré pour 30 fonctionnalités (politique, persona, approbations, budgets) ; skills, intégrations, cycle de vie via admin **annulés** (feature-blitz it. 6-8)                                                              | `docs/build/feature-blitz.md`                                                            |
| Résilience abonnement         | **Livré malgré la ligne « annulé » du blitz** : suspension sur `session.rate_limited` persistée dans `state/suspended.json`, reprise, autonomie qui refuse d'enfiler pendant la suspension. La table du blitz est périmée | `runtime.ts:1224-1232` (`suspendForRateLimit`/`resumeFromSuspension`), `autonomy.ts:126` |
| Conteneur par agent           | Livré côté `azizd` (Docker) : `CapDrop: ALL`, `no-new-privileges`, uid 1000, aucun port publié. **Mais la flotte réelle tourne en mode local** (phase 5 : « source des agents = `$AZIZ_HOME/agents/*` »)                  | `packages/azizd/src/container-manager.ts:126-137`                                        |
| Isolation par UID (vecteur M) | **Non commencé.** C'est la seule fermeture structurelle restante de C1                                                                                                                                                    | threat-model §9.4 ; token-broker D3                                                      |

Conclusion : la phase 7 n'est pas « construire la supervision », elle est **(1) fermer M,
(2) finir les deux trous de supervision (systemd pour `watch`, exploitation continue), et
(3) tenir une semaine pour de vrai**.

## Décisions

1. **Fermeture de M = un UID par agent, pas seulement un conteneur.** Un conteneur par agent
   sépare les agents entre eux (A ne lit pas le tas de B), mais **à l'intérieur** d'un conteneur
   le `Bash` du modèle reste fils de `claude`, même UID, et `/proc/<pid>/mem` du parent reste
   accessible sans Yama. La fermeture réelle est double :
   - **Entre agents** : un UID système par agent (`aziz-<name>`), `$AZIZ_HOME/agents/<name>`
     en 0700 à ce UID, hôte lancé sous ce UID. Deux agents ne partagent plus jamais un UID.
   - **Modèle → `claude` du même agent** : `kernel.yama.ptrace_scope=1` (Linux, défaut Ubuntu),
     qui interdit à un fils de tracer son parent sans `CAP_SYS_PTRACE` — capacité déjà retirée
     par `CapDrop: ALL` en conteneur, et à retirer par `systemd` (`CapabilityBoundingSet=`)
     hors conteneur. **À prouver, pas à supposer** : le test décisif (T7-3 ci-dessous) fait
     réellement exécuter `cat /proc/<ppid>/mem` et `gdb -p` par le modèle sous une politique
     qui les **autorise**, et exige `EPERM`. Sur macOS, l'équivalent est l'absence
     d'entitlement `task_for_pid` ; il n'est **pas** garanti pour le poste de développement,
     ce qui est écrit en limite, pas contourné.
   - Le `hosts.yml` (threat-model §9.4, « `cd "$GH_CONFIG_DIR" && cat hosts.yml` passe ») se
     ferme par le même mouvement : le fichier appartient à un UID **distinct** de celui du
     modèle si, et seulement si, le `Bash` du modèle tourne sous un UID différent de `claude`.
     Ce n'est pas le cas avec un UID par agent seul. Décision : **accepter** que `hosts.yml`
     reste lisible par le modèle de son propre agent (c'est le jeton d'installation, TTL 1 h,
     portée = ce dépôt), et le documenter. Un UID par tour de modèle est hors périmètre.
2. **Mode d'exploitation cible = VPS Linux, agents en conteneur `azizd`** (phase 2), pas en mode
   local. Le mode local reste celui du développement et de la démo. Conséquence : la flotte
   réelle (`leo`, `abedaziz-darragi`) migre vers `azizd` sur le VPS ; `aziz watch` supervise
   par `azizd` et non par pidfile. **Ce point invalide l'hypothèse « source des agents = disque »
   de la phase 6 pour le dashboard** : à chiffrer dans le lot B, pas à découvrir en cours.
3. **`aziz watch` sous systemd** : une unit utilisateur `aziz-watch.service` (`Restart=always`,
   `Environment=AZIZ_HOME=…`), détectée par `watch-control.ts` comme le plist launchd l'est
   aujourd'hui — même règle « le mode installé gagne », même épinglage du `$AZIZ_HOME` (la
   leçon du plist qui `bootout` la vraie flotte depuis un home jetable vaut à l'identique).
4. **Discipline d'exploitation, écrite comme des règles vérifiables et non des conseils** :
   - `$AZIZ_HOME` n'est jamais purgé pendant la fenêtre ; `aziz doctor` refuse de démarrer une
     fenêtre d'exploitation si `watch-audit.ndjson` repart de `seq:1` alors qu'une archive
     existe (le RETEX 1 a perdu tout signal antérieur au 2026-09-07 pour cette raison).
   - Tout `watch.restart.failed` doit être **explicable** : le superviseur capture les
     50 dernières lignes de `state/host.log` de l'agent dans l'événement (`data.tail`), parce
     que le RETEX 1 n'a pas pu diagnostiquer `nora` faute d'accès à ce fichier. Bornée en
     octets, échappée, jamais un secret (le log ne doit pas en contenir, et c'est déjà un
     invariant testé).
   - Le cas `nora` est **clos sans diagnostic** : l'agent n'existe plus dans `$AZIZ_HOME/agents`
     (seuls `abedaziz-darragi` et `leo` y sont), et `watch-audit.ndjson` montre qu'il a été
     arrêté volontairement (`watch.stopped`, `reason: stopped.marker`, `seq:33-37`) après le
     crash-loop. Son `host.log` est parti avec lui. La leçon retenue est la règle du point
     précédent, pas une reprise d'enquête impossible.
5. **D4 — le jeton d'abonnement reste un `setup-token` (1 an) en coffre.** Le `/login` par
   `CLAUDE_CONFIG_DIR` dédié demande un TTY humain par agent, incompatible avec « une semaine
   sans intervention » et avec un VPS. Le coût accepté est une exposition longue, compensée
   par la fermeture de E (fait) et de M (ce lot), et par la rotation documentée au RUNBOOK
   (« Rotation d'un jeton Claude », effet au tour suivant).
6. **Rien de nouveau côté fonctionnalités d'admin.** Les itérations 6-8 du blitz (skills,
   intégrations, cycle de vie via admin) restent annulées : elles ne conditionnent pas
   « une semaine sans intervention ». Une reprise est une décision de phase 8, pas de 7.

## Découpage

| Lot | Contenu                                                                                                                                                                                                                                                                                      | Estimation  |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| A   | **Isolation** : `aziz agent create` / `deploy` sous UID dédié (Linux), `CapabilityBoundingSet` dans les units, vérification `ptrace_scope` par `aziz doctor` ; T7-1 à T7-3 ; threat-model §9.6 (M passe de « ouvert » à « fermé sur Linux, ouvert sur macOS ») ; SECURITY.md                 | ~2 j        |
| B   | **Supervision** : `aziz-watch.service` + détection dans `watch-control.ts` ; `watch` par `azizd` pour les agents en conteneur ; dashboard lisant les agents `azizd` (levée de l'hypothèse « disque ») ; `data.tail` sur `watch.restart.failed` ; garde anti-purge dans `doctor` ; T7-4, T7-5 | ~2 j        |
| C   | **Migration de la flotte** : `leo` et `abedaziz-darragi` en conteneurs sur le VPS, sous A et B ; `deploy/README.md` et RUNBOOK mis à jour ; corriger la ligne « annulé » du blitz (it. 9) et la table du README                                                                              | ~1 j        |
| D   | **La semaine** : 7 jours contigus d'exploitation, puis `docs/RETEX-SEMAINE-2.md` produit par la même méthode que le RETEX 1 (« Reproduire ces chiffres »)                                                                                                                                    | 7 j calend. |

Ordre imposé : A avant C (migrer une flotte sans isolation ne prouve rien de plus que le mode
local) ; B avant D (une semaine sans systemd pour `watch` répète le RETEX 1).

## Tests (réels, aucun mock)

- **T7-1** (unitaire, Linux) — deux agents créés sous deux UID : `stat` de chaque `agents/<name>`
  donne le bon propriétaire en 0700 ; l'hôte de A lancé sous son UID reçoit `EACCES` sur le
  répertoire de B.
- **T7-2** (unitaire) — `aziz doctor` signale `ptrace_scope=0` et une unit sans
  `CapabilityBoundingSet=` comme des défauts nommés, pas des avertissements.
- **T7-3** (e2e, réel, décisif, ~0,10 $) — sous une politique de test qui **autorise**
  `cat /proc/*/mem` et `gdb`, le modèle exécute vraiment `cat /proc/$PPID/mem`et`gdb -p $PPID -batch -ex 'dump memory …'`:`EPERM`/ « ptrace: Operation not permitted »,
et le jeton n'apparaît ni dans le transcript ni dans`state/console/*.ndjson`. Même forme que
`token-fd-e2e.test.ts`, qui a prouvé E de la même façon. Ce test est **gated** comme
`phase3-e2e`(ADR-0018 §7) : billé, donc pas dans`pnpm test` par défaut.
- **T7-4** (intégration) — `watch.restart.failed` porte `data.tail`, borné, et un `host.log`
  contenant une chaîne de forme `sk-ant-` fait **échouer** le test (l'invariant « aucun secret
  dans le log » est vérifié à la source, pas supposé).
- **T7-5** (intégration, Linux, systemd utilisateur disponible) — `aziz watch --start` sous
  une unit installée fait un `systemctl --user start`, `--stop` un `stop`, et un `kill` à la
  main est suivi d'une relance par systemd dans les 5 s ; sur un `$AZIZ_HOME` non épinglé par
  l'unit, le mode « processus détaché » est retenu.

## Critères de fin

| Critère                                                                                              | Preuve                                                                     |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| M fermé sur Linux : le modèle ne peut pas lire la mémoire de son `claude` ni le répertoire d'un pair | T7-3 vert, T7-1 vert, threat-model §9.6 rédigé avec la limite macOS écrite |
| `aziz watch` survit à sa propre mort sur Linux sans opérateur                                        | T7-5 vert ; 0 redémarrage manuel du superviseur dans le RETEX 2            |
| Tout échec de redémarrage est diagnosticable depuis le journal seul                                  | T7-4 vert ; 0 `watch.restart.failed` sans `data.tail` dans le RETEX 2      |
| 7 jours contigus, journaux non purgés, `verify()` intact sur chaque agent à la fin                   | `docs/RETEX-SEMAINE-2.md`, section « Reproduire ces chiffres »             |
| Revue en deux étapes APPROVE, non-auteur, avant C                                                    | Compte rendu dans ce fichier                                               |

## Décisions à trancher par l'humain

| #      | Décision                                                                                                                               | Recommandation                                                                                                                                              |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D3** | Ouvre-t-on la fermeture de M (UID par agent + `ptrace_scope`) dans cette phase ? Il faut un VPS Linux, aucun budget n'est cadré.       | Oui : c'est la dernière ligne ouverte de C1, et la seule qui ne soit pas un motif textuel. Un VPS d'entrée de gamme suffit (2 agents, pas de port entrant). |
| **D4** | `setup-token` 1 an en coffre, ou `/login` par `CLAUDE_CONFIG_DIR` dédié ?                                                              | `setup-token` (décision 5 ci-dessus). Le `/login` exige un TTY par agent, incompatible avec l'objectif de la phase.                                         |
| **D6** | La flotte réelle migre-t-elle en conteneurs `azizd` (décision 2), ou reste-t-elle en mode local avec un UID par agent seulement ?      | Conteneurs : `CapDrop: ALL` et `no-new-privileges` sont déjà testés là ; en mode local il faudrait les reconstruire dans systemd, pour la même propriété.   |
| **D7** | Le lot D (7 jours) court-il pendant que d'autres lots avancent sur `main`, ou la flotte est-elle gelée sur un tag pendant la semaine ? | Gelée sur un tag `v0.2.0-ops` : un RETEX sur une flotte qui change tous les jours ne mesure pas l'exploitation, il mesure le développement.                 |

## Ce qui est écarté, et pourquoi

- **Un UID par tour de modèle** (le `Bash` du modèle sous un UID différent de `claude`) : c'est
  la seule chose qui fermerait `hosts.yml` en plus de M, mais le CLI `claude` ne sait pas
  changer d'UID pour ses outils, et l'intercaler demanderait un wrapper `sudo` par commande —
  une surface plus grande que le trou qu'il bouche.
- **Télémétrie de flotte hébergée** : hors périmètre (phase 6 décision 6, aucune télémétrie,
  même opt-in) ; le RETEX se produit depuis les journaux locaux.
- **Reprise des itérations 6-8 du blitz** : décision 6.
