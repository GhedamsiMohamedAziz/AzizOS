# ADR-0017 — Découpage de `dashboard-server.ts`

Statut : accepté. Lot « Découpage de `packages/web/src/dashboard-server.ts` ».

## Statut au 2026-09-11 — dépassé sur deux points

Le corps de cette décision décrit le dashboard tel qu'il était le jour du
découpage. Deux de ses affirmations ne sont plus vraies, et
[l'ADR-0018](0018-dette-structurelle.md) dit pourquoi :

- **`server/sqlite-read.ts` n'existe plus** (§3). Les lectures SQLite ne se
  font plus sur la boucle d'événements du serveur mais dans un
  `worker_threads` Worker (`server/read-worker.ts`), pilote par
  `server/read-store.ts`. La ligne du tableau ci-dessous le note déjà ; la
  phrase de conclusion « les bornes de lecture, les `503 Retry-After` sur base
  occupée […] sont ceux d'avant, à l'octet près » ne l'est plus : ce qui est
  borné n'est plus la durée de la LECTURE mais celle de l'attente d'un client,
  et le 503 est désormais le rendu HTTP d'erreurs nommées
  (`ReadTimeoutError`, `ReadQueueFullError`, `ReadWorkerGoneError`).
- **`hostAlive` a quitté `server/disk-read.ts`** (§2). Les six lecteurs de
  pidfile du produit ont été remplacés par l'unique `lockLiveness` de
  `@aziz/core`.

Rien n'est réécrit ici : le découpage a bien eu lieu tel qu'il est raconté, et
une décision qui se corrige elle-même a posteriori n'est plus une trace. Cette
section est le renvoi, pas la correction.

## Contexte

`packages/web/src/dashboard-server.ts` avait atteint **9 021 lignes**. Un seul
fichier y portait : l'authentification et les rôles, la CSP, le service du
bundle React, la lecture SQLite en lecture seule, la piste d'audit
administrateur, et les **132 routes** du dashboard — agents, company,
approbations, coûts et budgets, supervision, alertes, journal et fils,
mémoire, utilisateurs, workflows, sauvegardes, console, GitHub, intégrations,
politique et persona, cycle de vie, audit.

Trois coûts, tous payés plusieurs fois :

- **Personne ne peut le lire.** La méthode `route()` faisait à elle seule
  ~1 900 lignes de `if` linéaires. Répondre à « quelles routes existent, et
  qui a le droit de les appeler ? » demandait de le parcourir en entier.
- **Deux lots ne peuvent pas y travailler en même temps.** Le fichier porte
  déjà, dans ses propres commentaires, la trace de ce problème : le lot
  « Tâches ++ » a sorti ses trois routes dans `routes-company-plus.ts` en
  disant explicitement « ce fichier fait déjà ~8 800 lignes et plusieurs lots
  l'éditent à la fois ».
- **Rien n'arrêtait la dérive.** Chaque lot ajoutait « juste une route de
  plus ». C'est ainsi qu'on passe de 800 à 9 000 lignes sans qu'aucune
  décision n'ait jamais été prise.

## Décision

Découper en **un routeur mince plus un module par domaine**, sans changer une
seule réponse HTTP.

### 1. Une couche partagée sous `server/`

| Module                  | Ce qu'il porte                                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server/auth.ts`        | principal, rangs de rôles, `ADMIN_ONLY_PATHS`, `requiredRole`, vérification du `Host`, résolution du jeton                                                     |
| `server/csp.ts`         | `SECURITY_HEADERS` et la CSP à nonce du bundle                                                                                                                 |
| `server/static.ts`      | `GET /` (index + nonce) et `GET /assets/*`                                                                                                                     |
| `server/audit.ts`       | `AdminAuditor` (ex-méthodes privées `auditAdmin` / `auditRefused`) et la clé HMAC                                                                              |
| `server/sqlite-read.ts` | `openCompanyReadOnly` et les deux sondes de schéma (supprimé par [ADR-0018](0018-dette-structurelle.md) §3 : ces lectures vivent dans `server/read-worker.ts`) |
| `server/http.ts`        | `writeJson`, `readJsonBody` bornée, `writeExport`, les conversions de champ                                                                                    |
| `server/context.ts`     | le contrat `RouteContext` / `RouteModule` / `RouteSpec`                                                                                                        |
| `server/router.ts`      | la table des domaines, le dispatch, `allRoutes()`                                                                                                              |

Un module de plus que la liste du lot : **`server/disk-read.ts`**
(`pathExists`, `hostAlive`, les deux lectures de journal, l'ouverture du
coffre). Il existe parce que ces helpers sont utilisés par cinq domaines à la
fois et qu'aucun n'a sa place dans `sqlite-read.ts`.

### 2. Un module par domaine sous `routes/`

Chacun exporte quatre choses : `domain`, `routes` (son inventaire),
`matches(segments, method)` **synchrone**, et `handle(ctx)`.

`routes/company-mutations.ts` est le seul module qui n'est pas un domaine :
c'est la moitié « mutations » de `company`, séparée le jour où l'ensemble a
franchi les 900 lignes que le garde-fou autorise.

### 3. `matches()` est synchrone, et ce n'est pas un détail de style

`await`er une fonction asynchrone pour **chaque** requête insère un saut de
microtâche avant tous les gestionnaires suivants. Ce fichier documente déjà
(note « found live » sur `auditRefused`) qu'un `GET`/`DELETE` portant un corps,
combiné à un gestionnaire lent, déclenche la gestion « bad request » de Node
sur la socket sous-jacente. Ce n'est pas théorique : ajouter cet `await`
inconditionnel avait transformé **trois `405` en `400`** dans
`dashboard-server.test.ts`.

La boucle de `dispatch()` est donc synchrone jusqu'au module retenu, et seul
celui-ci est `await`é — exactement le nombre de sauts de microtâche qu'avait la
chaîne de `if`. C'est aussi ainsi que le découpage a été mené : tant que la
chaîne historique n'était pas vide, `route()` inlinait la boucle plutôt que
d'`await`er `dispatch()`.

### 4. Un garde-fou, et une doc qui ne dérive pas

- `routes-size.test.ts` : `dashboard-server.ts` < 800 lignes, aucun module de
  `routes/` > 900. Dépasser n'est pas interdit — c'est le signal qu'un module
  porte deux sujets.
- `routes-inventory.test.ts` : `docs/web/routes.md` doit décrire **exactement**
  l'inventaire que les modules déclarent, chaque route doit être reconnue par
  le `matches()` de son domaine, et le rôle documenté doit être celui que
  `requiredRole` calcule vraiment. Ce dernier point a immédiatement servi : il
  a attrapé un rôle mal documenté pour `GET /api/admin/company/task` (annoncé
  `admin`, en réalité `viewer`) — une erreur de documentation, pas de code.

### 5. Compatibilité

`dashboard-server.ts` réexporte les symboles publics déplacés. `@aziz/cli`, la
suite de tests et le miroir de types de `dashboard-ui` les importent depuis ce
chemin ; les casser aurait transformé un refactor en migration.

## Conséquences

- `dashboard-server.ts` passe de 9 021 à ~550 lignes et ne garde que la classe
  `DashboardServer` : verrou d'instance, ports, `start`/`stop`, le pipeline
  `Host` → jeton → rôle, et l'audit.
- **Aucun test n'a été modifié.** C'était la condition du lot : si un test
  devait changer, c'est que le comportement avait changé. Les 375 tests de
  `packages/web` sont restés verts à chacun des treize commits.
- Une route ajoutée demain se pose dans le module de son domaine, apparaît
  dans `docs/web/routes.md`, et son rôle est vérifié contre `requiredRole`.

## Ce que ça ne fait pas

Le test d'inventaire ne peut pas prouver qu'**aucune** route n'existe en
dehors de la table : le dispatch passe par `matches()`, et un `matches()` plus
large que ses `routes` resterait invisible. C'est la suite HTTP existante qui
couvre ce cas — elle a été le vrai filet pendant tout le découpage.

Le découpage ne corrige aucun comportement. Les bornes de lecture, les `503
Retry-After` sur base occupée, la CSP, le nonce, le `GET /` public et l'ordre
`auth → rôle → validation → audit` sont ceux d'avant, à l'octet près.
