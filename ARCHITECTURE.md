# Architecture d'AZIZ — couches, règles, et ce qui les fait respecter

**Ce document fait autorité.** Il dit où va le code, dans quel sens vont les dépendances, et
quelles règles un changement doit respecter pour être accepté. Il est court par choix : chaque
règle qui peut être vérifiée par une machine l'est (`architecture/*.test.ts`, `eslint.config.js`),
et ce fichier renvoie vers la vérification plutôt que de la paraphraser.

Pour l'histoire des décisions : [`docs/adr/`](docs/adr/), en particulier
[ADR-0019](docs/adr/0019-architecture-cible.md). Pour le constat de départ :
[`docs/architecture/audit-2026-09-14.md`](docs/architecture/audit-2026-09-14.md). Pour le
fonctionnement détaillé d'un composant (moteur de politique, format du journal, schéma
`agent.yaml`) : [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Pour la façon de travailler dans
ce dépôt : [`AGENTS.md`](AGENTS.md).

## 1. Ce qu'est AZIZ

Un système d'exploitation pour une entreprise dont les employés sont des agents IA. Chaque agent est
un processus (`aziz-agent-host`) qui lit une inbox durable, lance des sessions du CLI `claude`
sous une politique d'outils, parle Slack et mail, tient une mémoire, et écrit un journal
d'audit infalsifiable. Une direction humaine pilote la flotte par le CLI `aziz`, le dashboard
(`aziz dashboard`) et le superviseur résident (`aziz watch` localement, `azizd` sur un VPS).

Principes non négociables, hérités et conservés :

- **Aucun port entrant** sur un agent ou un daemon ; le dashboard écoute `127.0.0.1` seulement.
- **Un secret ne traverse jamais le modèle** : coffre age par agent, jetons par descripteur de
  fichier ou fichier 0600, journal qui refuse le matériel secret.
- **Aucun mock** dans les tests : implémentations réelles, services réels, coût réel accepté.
- **Abonnement Claude uniquement**, jamais de clé API.
- **Un écrivain par fichier de journal** ; tout ouvreur SQLite passe par `applySqlitePragmas`.

## 2. Les couches et la direction des dépendances

Le dépôt est un **monolithe modulaire** : un workspace pnpm, onze paquets, un seul graphe `tsc -b`. Les couches ne sont pas des répertoires
`domain/application/infrastructure` : ce sont les **paquets**, et la règle est le sens des flèches.

```
 L4  interfaces      dashboard-ui ┄┄(types seulement, cible)┄┄▶ web ◀── cli
                                                                 │       │
 L3  exploitation                              fleet ◀── azizd   │  evals│
                                                 │        │      │    │  │
 L2  hôte                                     agent-host ◀┴──────┴────┴──┘
                                                 │
 L1  services de domaine         company     memory     workflows
                                     │          │           │
 L0  noyau                           └──────────┴─── core ──┘
```

Une flèche va toujours vers une couche **inférieure ou égale** (jamais supérieure), et le graphe
reste acyclique : `cli → web` et `azizd → fleet` sont des flèches de même couche. La table qui
fait foi est `architecture/layers.json`, lue à la fois par le test et par ESLint.

| Paquet         | Couche | Peut importer (runtime)                                  | Ne doit jamais importer                                         |
| -------------- | ------ | -------------------------------------------------------- | --------------------------------------------------------------- |
| `core`         | L0     | rien de `@aziz/*`                                        | tout `@aziz/*`                                                  |
| `company`      | L1     | `core`                                                   | `memory`, `workflows`, tout L2+                                 |
| `memory`       | L1     | `core`                                                   | `company`, `workflows`, tout L2+                                |
| `workflows`    | L1     | `core`                                                   | `company`, `memory`, tout L2+                                   |
| `agent-host`   | L2     | `core`, `company`, `memory`                              | `workflows`, `azizd`, `fleet`, `web`, `cli`                     |
| `azizd`        | L3     | `core`, `agent-host`, `fleet`                            | `web`, `cli`, `workflows`, `evals`                              |
| `fleet`        | L3     | `core`, `company`, `memory`, `workflows`, `agent-host`   | `azizd`, `web`, `cli`, `evals`                                  |
| `evals`        | L3     | `core`, `company`, `memory`, `agent-host`                | `web`, `cli`, `azizd`                                           |
| `web`          | L4     | `core`, `company`, `memory`, `agent-host`, `fleet`       | `cli`, `azizd` (même en devDependency depuis `src/` hors tests) |
| `cli`          | L4     | tout                                                     | —                                                               |
| `dashboard-ui` | L4     | aucun paquet Node ; `import type` depuis `@aziz/web/api` | toute **valeur** de `@aziz/*`, tout `node:*`                    |

Deux précisions qui comptent :

- **Un `devDependency` ne change pas la règle.** `web` teste ses routes contre les vraies
  `AdminActions` de `cli` (règle « aucun mock ») : c'est permis **dans `*.test.ts` uniquement**.
  Un import de `@aziz/cli` dans `packages/web/src/x.ts` est une violation, même si le build passe.
- **`cli` est la racine de composition, pas une bibliothèque.** Ce dont `web` ou `azizd` ont
  besoin « du CLI » n'appartient pas au CLI : ça descend dans `fleet` (lecture/écriture de
  `$AZIZ_HOME`) ou dans `core`. On ne copie jamais une fonction pour contourner une flèche.

`@aziz/fleet` est le paquet introduit par [ADR-0019](docs/adr/0019-architecture-cible.md) : il
porte le **modèle de la flotte sur disque** — résolution et layout de `$AZIZ_HOME`, `config.json`
(lecture et écriture ; son schéma zod unique est `core/src/global-config.ts`, lot M5), énumération des agents, santé d'un hôte, client du
socket hôte, lecture et vérification des journaux, fils et recherche, ouverture de `company.sqlite`
avec sa clé HMAC. Trois paquets le consomment ; aucun ne le recopie.

## 3. Structure du dépôt

```
ARCHITECTURE.md  AGENTS.md  README.md        ce que vous lisez ; comment travailler ; pour qui c'est
architecture/                                les tests d'architecture (graphe, ouvreurs, env, tailles)
packages/
  core/          L0  contrats, schéma agent.yaml, politique, coffre, journal, verrous, pragmas SQLite
  company/       L1  objectifs → projets → tâches, budgets, acteurs, révisions
  memory/        L1  mémoire d'agent et d'équipe (SQLite FTS5)
  workflows/     L1  définitions, registre, store, moteur (décisions pures, effets par ports)
  agent-host/    L2  le processus d'un agent : runtime, inbox, socket, backend claude, adaptateurs, MCP
  azizd/         L3  daemon VPS : conteneurs par agent, API socket, superviseur
  fleet/         L3  $AZIZ_HOME comme modèle : layout, config, agents, hôtes, journaux, company-store
  evals/         L3  évaluations d'agents
  web/           L4  serveur HTTP du dashboard : auth, rôles, routeur, un module par domaine, port AdminActions
  cli/           L4  `aziz` : commandes commander, implémentation d'AdminActions, sauvegarde, upgrade, watch
  dashboard-ui/  L4  bundle React (navigateur) ; miroir de types prouvé, cible : import type '@aziz/web/api'
docs/
  adr/           une décision, une cause racine, ce qui a été supprimé
  plans/         phases et lots ; docs/plans/architecture-migration.md pour cette transformation
  architecture/  audits datés
  security/      modèle de menaces, rapport supply-chain
  web/routes.md  inventaire des routes, prouvé par routes-inventory.test.ts
deploy/          Dockerfile de l'image d'agent, unit systemd, installateur VPS
scripts/         portes de vérification (secrets, skills, supply-chain, typecheck des tests), release
templates/       agent.yaml et voice.md de départ par rôle
playbooks/       procédures que les agents suivent (markdown)
workflows/       exemples de définitions de workflows
examples/        la démo « startup-team »
```

Ce qui **n'appartient à aucun** de ces endroits : un utilitaire « divers » sans propriétaire (il
va dans le paquet de la couche la plus basse qui en a besoin), une constante recopiée « pour
éviter une dépendance » (voir §2), un test qui simule un service (voir `[R-39]`).

### 3.1 Par paquet : ce qui y va, ce qui n'y va pas

**`core`** — Ce qui y va : les interfaces (`interfaces.ts`), le schéma `agent.yaml`, le moteur
de politique, le coffre, le journal, les verrous, les pragmas SQLite, la validation de
`$AZIZ_HOME`, les utilitaires que **deux couches différentes** partagent. Ce qui n'y va pas : tout
ce qui connaît Slack, Docker, `claude`, HTTP, ou une commande. Aucune dépendance `@aziz/*`.

**`company`, `memory`, `workflows`** — Un domaine, ses règles, sa persistance SQLite, ses erreurs
nommées. Ce qui n'y va pas : un chemin sous `$AZIZ_HOME` (le chemin arrive en option), un processus,
un canal. Les effets de bord d'un moteur passent par des **ports** (`WorkflowEnginePorts`) : les
décisions sont testables sans processus.

**`agent-host`** — Tout ce qu'un agent fait _pendant qu'il tourne_. Sous-répertoires par sujet
(`mail/`, `slack/`, `mcp/`, `skills/`, et `runtime/` pour les collaborateurs d'`AgentRuntime`).
Ce qui n'y va pas : la connaissance de la flotte entière (c'est `fleet`), une commande, une route.

**`fleet`** — Tout ce que **plusieurs surfaces d'exploitation** lisent ou écrivent dans
`$AZIZ_HOME` sans être un agent : layout, `config.json`, liste des agents, état d'un hôte,
socket hôte (client), fils de journal, `company.sqlite` côté opérateur. Ce qui n'y va pas : une
commande, une route, un rendu, une décision de supervision.

**`web`** — Le serveur HTTP et **rien d'autre** : `server/` (auth, csp, http, audit, routeur,
lectures hors boucle), `routes/<domaine>.ts` (un module = un domaine, `matches()` synchrone,
< 900 lignes), `admin-actions.ts` (le **port** des mutations), et — cible du lot M1 étape 2 —
`api/` (types purs du contrat, importables par le navigateur ; aujourd'hui `api/` ne contient
que le test de miroir). Ce qui n'y va pas : une implémentation de
mutation (c'est `cli` qui l'injecte), une lecture de `$AZIZ_HOME` réinventée (c'est `fleet`).

**`cli`** — `commands/<commande>.ts` (parsing, affichage, appel), `admin-actions/<domaine>.ts` (les
implémentations réelles du port de `web`, composées par `admin-actions/index.ts` ; `admin-actions.ts`
n'est plus qu'un réexport), `backup/`, `upgrade/`,
`workflows/` (câblage des ports du moteur). Ce qui n'y va pas : une fonction qu'un autre paquet
doit appeler (elle descend), un daemon qui ne serait pas une commande.

**`dashboard-ui`** — `api/` (client, requêtes, mutations, types : miroir prouvé par
`web/src/api/contract-mirror.test-d.ts`, cible `import type` depuis `@aziz/web/api`), `components/`,
`features/<domaine>/`, `lib/`, `pages/`. Ce qui n'y va pas : une règle métier que le serveur
applique déjà (motif de nom, rôle requis) — l'UI **demande** au serveur (`/api/me`, erreurs 4xx)
ou importe le type ; elle ne recopie pas.

## 4. Les règles

Chaque règle a une référence `[R-n]` ; les tests d'architecture et ESLint citent ces références.

### 4.1 Nommage

- `[R-1]` Fichiers en `kebab-case.ts` ; un fichier = un sujet nommé par son export principal.
- `[R-2]` Tests à côté du code, `<sujet>.test.ts` ; un test de typage pur en `<sujet>.test-d.ts` ; fixtures
  et harnais partagés dans `packages/<p>/test/` (`agent-host`, `web`).
- `[R-3]` Erreurs : classes `XxxError extends Error` avec `name` positionné, dans le module qui les
  lève ; jamais `throw new Error('...')` pour un cas qu'un appelant doit distinguer.
- `[R-4]` Événements de journal : `sujet.action[.qualificatif]` en minuscules
  (`session.start`, `watch.restart.failed`). Un type nouveau est documenté dans le module qui l'émet.
- `[R-5]` Langue : code et identifiants en anglais ; messages destinés à un humain (CLI, HTTP,
  journal `reason`) en français ; commentaires dans l'une ou l'autre, jamais mélangés dans un même bloc.

### 4.2 Organisation des fichiers et taille

- `[R-6]` **Cliquet de taille** : `architecture/size-budget.json` fixe, par fichier hors tests,
  le nombre de lignes maximal. Un fichier ne peut que **descendre** sous son budget ; en franchir
  un est une erreur de test, et la réponse est de scinder, pas de relever le budget
  (`size-ratchet.test.ts` refuse un plafond qui monte, et un plafond neuf sur un fichier qui
  existait déjà). Un fichier nouveau est limité à 600 lignes ; la seule exception est un fichier
  créé en **déplaçant** plus de 600 lignes existantes hors d'un plus gros, qui hérite de sa taille
  comme plafond dans le commit qui le crée. Les modules de `web/src/routes/` gardent leur borne
  propre de 900 lignes (`routes-size.test.ts`, ADR-0017).
- `[R-7]` Un module qui porte deux sujets est scindé au moment où on le touche pour un troisième.

### 4.3 Frontières de modules et imports

- `[R-8]` Le tableau du §2 est **la** règle des imports inter-paquets ; il est vérifié depuis les
  `package.json` (`dependencies`) et depuis chaque `import` du source (`architecture/package-graph.test.ts`).
- `[R-9]` On importe un paquet par son nom (`@aziz/core`), jamais par chemin relatif
  (`../../core/src/...`) ni par `dist/`.
- `[R-10]` `import type` pour tout ce qui n'est qu'un type (`consistent-type-imports`, ESLint).
- `[R-11]` Une fonction dont deux paquets ont besoin **descend** dans le paquet commun le plus bas
  qui a le droit de l'héberger. Copier « pour éviter une dépendance » est interdit.
- `[R-12]` Chaque paquet Node a un `index.ts` qui est sa **seule** surface publique (`dashboard-ui`
  est un bundle : son entrée est `main.tsx`, il n'a pas de consommateur). Ce qui n'y figure
  pas est interne ; un consommateur qui a besoin d'un interne le fait exporter, avec un
  commentaire qui dit pour qui.

### 4.4 Erreurs

- `[R-13]` Une erreur attendue a un type nommé (`[R-3]`) et est **traduite une fois** à la
  frontière : le routeur HTTP la rend en statut + `{ error }` français ; la commande CLI en message
  - code de sortie ; le runtime en événement de journal. Le cœur ne connaît ni HTTP ni `process.exit`.
- `[R-14]` `catch` sans relance : seulement pour un cas nommé (`ENOENT` attendu, erreur d'un
  service externe convertie en état). Un `catch {}` vide est interdit.
- `[R-15]` Jamais de message d'erreur qui contient un secret, un chemin d'un autre agent, ou le
  contenu d'un prompt. `redactSecretMaterial` / `looksLikeSecretMaterial` existent pour cela.

### 4.5 Journalisation

Trois flux, trois contrats — ne pas les confondre :

- `[R-16]` **Journal d'audit** (`*-audit.ndjson`, HMAC) : _formes_, jamais de contenu ; un
  écrivain par fichier ; jamais de suppression. Tout événement passe par `EventJournal.append`.
- `[R-17]` **Console de session** (`state/console/*.ndjson`) : contenu redacté et borné,
  rotation, pas de chaîne de hachage.
- `[R-18]` **Journal d'exploitation** (stderr du processus → `state/host.log`, stderr du
  dashboard, d'`azizd`) : `createOplog('<processus>')` de `core` (`oplog.ts`), une ligne par
  événement, préfixée par le nom du processus, niveau explicite (`info|warn|error|fatal`),
  passée par la redaction — **jamais** de secret ni de prompt. Pas de `console.*` ni de
  `process.stderr.write` direct hors du CLI, qui écrit sa sortie utilisateur sur stdout et ses
  diagnostics sur stderr.

### 4.6 Configuration et variables d'environnement

- `[R-19]` `process.env` n'est lu que dans les **racines de composition** listées dans
  `architecture/env-reads.test.ts` (`main.ts` des processus, `home.ts`/`fleet`, les serveurs MCP
  pour leurs variables d'injection). Partout ailleurs, la valeur arrive en paramètre.
- `[R-20]` `$AZIZ_HOME` passe toujours par `assertSecureAzizHome` ; `agent.yaml` par
  `parseAgentConfig` ; `config.json` par `globalConfigSchema` / `readGlobalConfigSection` de `core`. Pas de `JSON.parse` vers une
  interface non validée pour un fichier que l'opérateur édite.
- `[R-21]` Un fichier de secret est 0600, dans un répertoire 0700, vérifié par `lstat` — jamais
  supposé.
- `[R-22]` Pas de constante magique : une durée, un seuil, une borne est un `const` nommé, exporté
  par le module propriétaire et importé par les autres (`[R-11]`).

### 4.7 API HTTP (dashboard)

- `[R-23]` Ordre fixe et hors des routes : `Host` → jeton → rôle (`requiredRole`) → dispatch.
  Une route ne vérifie jamais l'authentification elle-même.
- `[R-24]` Une route = une entrée dans `routes` de son module = une ligne de
  `docs/web/routes.md` (`routes-inventory.test.ts`). `matches()` est synchrone.
- `[R-25]` Toute mutation passe par le port `AdminActions` et écrit une ligne d'audit admin ; les
  routes ne touchent jamais un fichier de `$AZIZ_HOME`.
- `[R-26]` Le contrat de réponse est compatible sur le fil avec ce que `dashboard-ui` attend
  (`web/src/api/contract-mirror.test-d.ts`, au typecheck). Cible (plan M1 étape 2) : types purs dans
  `packages/web/src/api/`, exportés sous `@aziz/web/api`, importés en `import type` par l'UI.
- `[R-27]` Compatibilité : un champ ajouté est optionnel ; un champ retiré ou renommé est une
  décision (ADR) et un changement de version.

### 4.8 Accès aux bases de données

- `[R-28]` `new DatabaseSync(...)` n'existe que dans les ouvreurs listés dans
  `architecture/sqlite-openers.test.ts`, chacun appliquant `applySqlitePragmas` immédiatement.
- `[R-29]` Un fichier SQLite a **un propriétaire** (le module qui définit son schéma et le migre à
  l'ouverture) ; les autres l'ouvrent en lecture seule via ce propriétaire ou via `fleet`.
- `[R-30]` Dans le dashboard, une lecture SQLite passe par `ReadStore` (worker), jamais sur la
  boucle d'événements.
- `[R-31]` Une migration est idempotente et décidable depuis le fichier (`appliesTo` inspecte la
  base, pas le registre).

### 4.9 Services externes

- `[R-32]` Un service externe (Slack, mail, GitHub, Docker, `claude`) est derrière un port de
  `core` ou une classe d'adaptateur dans `agent-host`/`azizd` ; le reste du code ne voit que le
  port. Aucun `fetch` vers un domaine externe hors adaptateur.
- `[R-33]` Un jeton reste côté broker/coffre ; il est injecté au dernier moment, par fichier 0600
  ou descripteur, jamais par `argv`, jamais dans l'environnement du modèle.

### 4.10 Authentification et autorisation

- `[R-34]` Dashboard : jeton comparé en temps constant ; principal résolu une fois par requête et
  porté par `AsyncLocalStorage` ; rôle minimal calculé par `requiredRole` avant dispatch ;
  routes admin-only listées dans `ADMIN_ONLY_PATHS`.
- `[R-35]` Socket hôte : deux jetons (`host.token` pour le modèle, `operator.token` pour
  l'opérateur), et un principal explicite (`dashboard:<id>`, `cli:<uid>`) sur toute décision.
- `[R-36]` Company : chaque mutation reçoit un `Actor` ; un agent ne révise pas sa configuration,
  n'annule pas un objectif, ne déplace pas la tâche d'un autre.

### 4.11 Validation

- `[R-37]` Toute entrée externe (HTTP body, message entrant, YAML, JSON de config) est validée à
  la frontière par zod (`.strict()` pour un fichier de configuration) ou par un parseur nommé,
  puis typée. Le code interne ne revalide pas.
- `[R-38]` Un nom qui devient un chemin passe par `assertAgentName` (ou équivalent) avant `join`.

### 4.12 Tests

- `[R-39]` **Aucun mock.** Un test qui a besoin d'un service utilise le vrai ; s'il coûte, il est
  _gated_ (`skipIf`) et rangé dans le projet vitest `claude-serial` ou derrière une variable.
- `[R-40]` Trois familles : unitaires et d'intégration à côté du code (projet `unit`), e2e réels
  facturés (projet `claude-serial`), navigateur (Playwright, `packages/web/e2e`). Les tests
  d'architecture (`architecture/`) tournent partout et ne sont jamais gated.
- `[R-41]` Un test d'incident porte la date de l'incident dans son nom et affirme le comportement,
  pas le correctif.
- `[R-42]` Un test ne touche jamais le vrai `~/.aziz` : `AZIZ_HOME` temporaire obligatoire
  (`resolveAzizHome` refuse le repli sous vitest).

### 4.13 Sécurité et observabilité

- `[R-43]` Un changement qui ouvre une surface (route, commande, variable d'environnement,
  fichier écrit) met à jour `docs/security/threat-model.md` ou dit dans l'ADR pourquoi il n'y
  touche pas.
- `[R-44]` Un chemin d'échec d'exploitation (redémarrage, verrou orphelin, worker mort) émet un
  événement nommé et testé — pas un `console.error` et un espoir.
- `[R-45]` `GET /healthz` reste minimal et sans authentification ; tout le reste est authentifié.

## 5. Ce qui fait respecter tout ça

| Règle(s)                                                                                                              | Vérifié par                                                                                                                                                   | Quand                        |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| `[R-8]`, `[R-9]`                                                                                                      | `architecture/package-graph.test.ts` (AST : imports statiques, `import()`, `require`, `require.resolve`) ; ESLint `no-restricted-imports` (imports statiques) | `pnpm test`, `pnpm lint`, CI |
| `[R-6]`                                                                                                               | `architecture/size-budget.test.ts` + `size-budget.json`                                                                                                       | `pnpm test`, CI              |
| `[R-19]`                                                                                                              | `architecture/env-reads.test.ts` (par fichier, pas par variable)                                                                                              | `pnpm test`, CI              |
| `[R-28]`                                                                                                              | `architecture/sqlite-openers.test.ts`                                                                                                                         | `pnpm test`, CI              |
| `[R-24]`                                                                                                              | `packages/web/src/routes-inventory.test.ts`, `routes-size.test.ts`                                                                                            | `pnpm test`, CI              |
| `[R-26]`                                                                                                              | `packages/web/src/api/contract-mirror.test-d.ts` (typage)                                                                                                     | `pnpm typecheck:tests`, CI   |
| `[R-10]`, `any`, promesses                                                                                            | `eslint.config.js`                                                                                                                                            | `pnpm lint`, CI              |
| secrets, supply-chain, scripts                                                                                        | `scripts/scan-*.mjs`, `pnpm audit`                                                                                                                            | `pnpm verify`, CI            |
| tout le reste (`[R-1]`–`[R-5]`, `[R-7]`, `[R-11]`–`[R-18]`, `[R-20]`–`[R-23]`, `[R-25]`, `[R-27]`, `[R-29]`–`[R-45]`) | **revue humaine** ; une copie de fonction (`[R-11]`) ne produit aucun import et n'est vue par aucun test                                                      | PR                           |

Seules les règles de la première partie sont imposées par une machine ; les tests qui le font
citent leur règle dans leur en-tête. Les autres sont des règles de revue, et le dire ici est ce qui
empêche de croire qu'elles sont gardées.

`pnpm verify` est la porte unique de CI ; un PR qui la casse n'est pas mergeable. Elle inclut
`pnpm test` complet, donc le projet `claude-serial` (sessions `claude` réelles, **facturées**) :
localement, un développeur lance `pnpm vitest run --project architecture --project unit` et
laisse `pnpm verify` à CI ou à l'opérateur. Une règle qui ne
peut pas encore être vérifiée est marquée comme telle dans le plan de migration, avec la date où
elle le sera.
