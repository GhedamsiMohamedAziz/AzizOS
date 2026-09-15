# ADR-0009 — Utilisateurs & rôles : des jetons par personne, pas de mots de passe

## Statut

Accepté (lot « Utilisateurs & rôles »). Étend le dashboard de la phase 6 ; ne remplace aucun ADR.

## Contexte

Le dashboard s'authentifie depuis toujours avec **un** jeton partagé, écrit dans `$AZIZ_HOME/dashboard.token` (0600) et comparé en temps constant. Tant qu'une seule personne l'ouvrait, ce jeton disait deux choses à la fois — « tu as le droit d'entrer » et « tu es l'opérateur » — et les deux étaient vraies.

Dès que deux humains partagent la même URL, les deux affirmations se séparent :

1. **Le journal d'audit ment par omission.** `admin-audit.ndjson` enregistre `dashboard-admin` comme auteur de chaque mutation, parce que c'est l'identité du journal, pas celle du demandeur. « Qui a archivé cet agent hier soir ? » n'a pas de réponse.
2. **Il n'y a qu'un seul niveau de droit.** Quiconque peut lire un tableau de bord peut aussi déployer, arrêter, archiver, réécrire une politique et renouveler le jeton de tout le monde. Faire entrer un stagiaire ou un observateur, c'est lui donner les clés complètes.
3. **Révoquer, c'est punir tout le monde.** La seule révocation possible est `rotate-token`, qui déconnecte simultanément chaque personne, chaque onglet et chaque signet.

## Options envisagées

- **A. Mots de passe.** Une base de comptes, une KDF (argon2/scrypt), un cookie de session, une protection CSRF, un flux de réinitialisation. C'est la réponse habituelle, et elle apporte une surface entière que le dashboard n'a pas aujourd'hui : il n'y a ni cookie, ni session, ni formulaire d'état.
- **B. OIDC / SSO.** Correct dès qu'il existe un annuaire d'entreprise. Il n'y en a pas : AZIZ tourne sur le poste d'un opérateur, et un fournisseur d'identité externe contredirait directement la règle « aucun service externe ».
- **C. Un jeton par personne.** Chaque humain reçoit un jeton aléatoire, dont seul le SHA-256 est stocké. Le porteur est identifié, chaque jeton porte un rôle, et un jeton se révoque seul.

## Décision

**Option C.** Un fichier `$AZIZ_HOME/users.json` (écriture atomique, 0600) porte les comptes ; l'authentification résout un `Principal { id, name, role }` ; l'autorisation est décidée **côté serveur, avant le dispatch**.

1. **Le jeton en clair n'existe qu'une fois.** Il est affiché à la création et à la rotation, jamais stocké, jamais journalisé, jamais reconstructible. Un jeton perdu se renouvelle, il ne se retrouve pas.

2. **`dashboard.token` reste valable, et vaut `root` (admin).** Aucune migration, aucune URL cassée, aucun script à réécrire : une installation qui n'exécute jamais `aziz users add` se comporte exactement comme avant. C'est aussi la porte de secours quand plus aucun compte administré n'est joignable.

3. **`root` ne compte PAS comme « dernier administrateur ».** Le garde-fou refuse de désactiver ou de rétrograder le dernier compte `admin` **administré**. Compter `root` reviendrait à autoriser le vidage complet de l'ensemble des administrateurs, en se reposant sur un fichier que seul quelqu'un ayant un accès disque peut lire — c'est un chemin de récupération, pas une politique d'accès. À l'inverse, `root` garantit qu'un verrouillage total est impossible : l'opérateur peut toujours lire le fichier et se recréer un compte.

4. **Fail-closed par défaut.** `requiredRole(segments, method)` répond avant toute route : lecture → `viewer`, écriture → `operator`, et une liste explicite → `admin`. Une route ajoutée demain hérite du défaut au lieu d'être ouverte par oubli. Un refus est un **403 audité**, jamais un silence.

5. **La lecture de `users.json` est synchrone.** Le chemin du 401 ne doit jamais céder la main à la boucle d'événements : un `await` entre la lecture de la requête et l'écriture de la réponse laisse une requête GET porteuse d'un corps assez longtemps sur la socket pour que Node réponde 400 à notre place — bug réel, déjà rencontré en production sur ce serveur. Le fichier est minuscule et local ; la lecture est refaite **à chaque requête**, sans cache, pour qu'une désactivation prenne effet immédiatement.

6. **Chaque ligne d'audit porte `actor`.** Le principal est propagé par un `AsyncLocalStorage` de portée requête plutôt que par un paramètre à travers ~200 appels : une exigence qu'il faut respecter à deux cents endroits est une exigence qui sera violée au premier ajout de route.

7. **Le serveur est la seule source de vérité.** `GET /api/me` renvoie le rôle et des permissions dérivées, uniquement pour que l'interface évite de proposer une action qu'elle sait refusée. Masquer un bouton est une politesse, pas un contrôle.

## Matrice des rôles

| Surface                                                                 | `viewer` | `operator` | `admin` |
| ----------------------------------------------------------------------- | :------: | :--------: | :-----: |
| Toute route `GET` (agents, journaux, coûts, audit, archives…)           |    ✅    |     ✅     |   ✅    |
| `GET /api/me`                                                           |    ✅    |     ✅     |   ✅    |
| Déployer / arrêter / redémarrer un agent                                |    ❌    |     ✅     |   ✅    |
| Créer / dupliquer un agent, identité, avatar, `agent.yaml`              |    ❌    |     ✅     |   ✅    |
| Approbations, alertes, budgets, personas, skills, intégrations, company |    ❌    |     ✅     |   ✅    |
| Politique : règles `auto` / `ask`, délais d'attente                     |    ❌    |     ✅     |   ✅    |
| Mémoire : `note` / `forget` / `pin` / `unpin`                           |    ❌    |     ✅     |   ✅    |
| Politique : règles **`deny`**                                           |    ❌    |     ❌     |   ✅    |
| **Archiver** un agent                                                   |    ❌    |     ❌     |   ✅    |
| **Consolider** la mémoire (réécrit `memory/team.sqlite`, partagée)      |    ❌    |     ❌     |   ✅    |
| Renouveler le **jeton root**                                            |    ❌    |     ❌     |   ✅    |
| **Gérer les utilisateurs** (y compris la simple lecture de la liste)    |    ❌    |     ❌     |   ✅    |

`root` (le jeton `dashboard.token`) est un `admin`.

Les règles `deny` sont réservées à l'`admin` parce qu'elles sont ce qui **empêche** un agent d'agir : les élargir ou les réduire est un acte de gouvernance, pas d'exploitation. Elles voyagent dans le corps de `POST /api/admin/policy` et sont donc contrôlées dans le handler, pas depuis le chemin. Les `protectedDenyRules` injectées par l'hôte restent intouchables pour tout le monde, `admin` compris.

La lecture de `/api/admin/users` est elle aussi réservée à l'`admin` : la liste nomme chaque humain ayant accès à la flotte.

## Conséquences

- La liste des comptes est une **suppression douce** : `disabledAt`, jamais d'effacement. Le journal d'audit doit pouvoir continuer à résoudre chaque `actor` qu'il a enregistré, y compris celui d'une personne partie depuis.
- Les lignes d'audit écrites **avant** ce lot n'ont pas de champ `actor`. L'interface affiche `—` plutôt que de supposer `root` : une trace d'audit n'invente pas un acteur.
- `users.json` est écrit par lecture-modification-écriture, sérialisée **dans un processus** (le dashboard écrit `lastSeenAt` sur la requête même qui crée un compte — sans file d'attente, l'estampille écrasait la création ; c'est un vrai bug, trouvé par les tests). Entre le CLI et le dashboard, le dernier écrivain gagne : le coût est une commande à relancer, jamais un fichier corrompu.
- Le jeton disparaît de la barre d'adresse (`history.replaceState`) et vit dans le `sessionStorage` de l'onglet. Avec plusieurs humains, une capture d'écran qui montre l'URL ne montre plus « le jeton du dashboard » mais **l'identité de quelqu'un**. Le `sessionStorage` plutôt que le `localStorage` : il meurt avec l'onglet, ce qui compte sur une machine partagée.

## Ce que cet ADR ne fait pas

Pas de mot de passe, pas de session serveur, pas de cookie, pas de CSRF, pas d'expiration de jeton, pas de 2FA. Le serveur écoute littéralement `127.0.0.1`, vérifie l'en-tête `Host` et ne sert aucun formulaire à état : quiconque peut lire `users.json` peut déjà tout faire sur la machine. Le jour où le dashboard sortira de la boucle locale, ce sont ces manques-là qu'il faudra combler — et l'option A ou B redeviendra la bonne.
