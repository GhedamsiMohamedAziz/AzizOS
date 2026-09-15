# Plan de migration — architecture cible (ADR-0019)

**Date :** 2026-09-14. **Principe :** l'application reste fonctionnelle à chaque lot ; un lot est
un commit (ou une courte série) qui passe `pnpm verify`, ne change aucune réponse observable, et
dit ce qu'il a supprimé. Ordre = priorité : structure critique, sécurité, frontières de domaine,
dépendances, séparation d'infrastructure, tests, observabilité, nettoyage.

Légende des statuts : ✅ fait dans ce lot · 🟡 commencé · ⬜ à faire.

## M0 — Règles imposées par l'outillage ✅

| Champ              | Valeur                                                                                                                                                           |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel | règles en commentaires (`sqlite.ts`, `agents.ts`, `system.ts`…), un seul garde-fou (`web/routes-size.test.ts`)                                                   |
| Cible              | `architecture/{package-graph,size-budget,sqlite-openers,env-reads}.test.ts` + `size-budget.json` ; projet vitest `architecture` ; ESLint `no-restricted-imports` |
| Dépendances        | aucune                                                                                                                                                           |
| Risques            | faux positifs sur des chemins de test ; budget initial trop serré                                                                                                |
| Tests requis       | les tests eux-mêmes ; `pnpm test` reste vert sur l'arbre courant                                                                                                 |
| Validation         | `pnpm vitest run --project architecture` vert ; une violation artificielle est rouge avec le nom de la règle                                                     |
| Retour arrière     | supprimer le projet vitest et le répertoire ; aucun code produit n'en dépend                                                                                     |

Le cliquet part des tailles **actuelles** : il n'impose aucun découpage, il interdit de grossir.

## M1 — Contrat d'API prouvé (miroir UI) 🟡 (étapes 1 et 1b faites ; 2 ouverte)

| Champ                           | Valeur                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel              | `dashboard-ui/src/api/types.ts` (miroir manuel), types serveur dispersés dans `web/src/admin-actions.ts` et `web/src/routes/*.ts`                                                                                                                                                                                                      |
| Cible (étape 1, ✅)             | `web/src/api/contract-mirror.test-d.ts` : compatibilité sur le fil (réponses : serveur → UI ; requêtes : UI → serveur), exécutée par `pnpm typecheck:tests`                                                                                                                                                                            |
| Cible (étape 1b, ✅ 2026-09-15) | les routes `audit`, `users` et `evals` déclarent leur type de réponse (`AdminAuditApiResponse`, `AdminUsersApiResponse`, `EvalSuiteReport`), `AdminDiffBlock` est nommé, et les 35 types UI restants sont appariés explicitement à leur type serveur (préfixe `Admin`, suffixe `View`/`ApiResponse`) : 170 types sous contrat, 0 écart |
| Cible (étape 2, ⬜)             | `web/src/api/` types purs, export `@aziz/web/api`, `dashboard-ui` en `import type`, suppression du miroir et du test                                                                                                                                                                                                                   |
| Dépendances                     | M0 (le budget de taille de `types.ts` empêche qu'il regrossisse en attendant l'étape 2)                                                                                                                                                                                                                                                |
| Risques                         | des écarts réels déjà présents entre serveur et miroir (le test les révèle : c'est le but)                                                                                                                                                                                                                                             |
| Tests requis                    | le test de typage ; `dashboard-ui` `tsc --noEmit` ; Playwright `admin-flows` inchangé                                                                                                                                                                                                                                                  |
| Validation                      | `pnpm typecheck:tests` rouge sur un champ renommé d'un seul côté                                                                                                                                                                                                                                                                       |
| Retour arrière                  | étape 1 : supprimer le test ; étape 2 : réintroduire le miroir depuis l'historique                                                                                                                                                                                                                                                     |

## M2 — Paquet `@aziz/fleet` ✅

| Champ              | Valeur                                                                                                                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel | `cli/src/home.ts` (layout, `config.json`), `cli/src/company-store.ts`, `cli/src/commands/approvals.ts::defaultSendHostFrame`, `cli/src/commands/status.ts::hostState`, `cli/src/commands/journal.ts` (fils), `web/src/{agents,host-socket-client,journal-threads}.ts`, `web/src/routes/system.ts` (seuils), `azizd/src/backend.ts` (copies) |
| Cible              | `packages/fleet/src/{home,config,agents,host-status,host-socket,journal-threads,company-store}.ts` ; `cli`, `web`, `azizd` importent ; anciens chemins réexportent                                                                                                                                                                          |
| Ordre interne      | (a) `agents` + `host-socket` + seuils de santé (les copies pures, sans état) ; (b) `home`/`config.json` avec schéma zod ; (c) `journal-threads` ; (d) `company-store`                                                                                                                                                                       |
| Dépendances        | M0 (le test de graphe autorise `fleet` avant qu'il existe)                                                                                                                                                                                                                                                                                  |
| Risques            | `home.ts` importe des types d'`agent-host` (`AlertsConfig`) : `fleet` dépend d'`agent-host`, ce qui est permis ; cycle si `agent-host` venait à importer `fleet` (interdit par M0) ; chemins de test qui importent `../home.js` directement                                                                                                 |
| Tests requis       | suites existantes de `cli` (`cli.test.ts`, `status`, `journal`, `approvals`), de `web` (`agents`, `journal-threads`, `dashboard-server`), d'`azizd` (`backend`) ; nouveaux tests dans `fleet` = les anciens, déplacés                                                                                                                       |
| Validation         | aucun commentaire « copied/re-implemented rather than imported » ni « keep in sync by hand » ne subsiste dans `packages/*/src` (hors la note historique de `fleet/src/index.ts`) ; `pnpm verify` vert                                                                                                                                       |
| Retour arrière     | par étape : chaque étape est un commit qui ne supprime l'ancien module qu'après que tous ses appelants sont passés au nouveau                                                                                                                                                                                                               |

Fait le 2026-09-14 : (a) — `packages/fleet` créé avec `agents.ts`, `host-socket.ts`, `host-health.ts` ; `pathExists` unique dans `core` ; les copies de `web/src/{agents,host-socket-client}.ts`, `web/src/routes/system.ts`, `azizd/src/backend.ts`, `azizd/src/container-backend.ts`, `cli/src/commands/{status,approvals,watch}.ts` supprimées, les anciens chemins réexportent. (b) fait le 2026-09-14 : `fleet/src/home.ts` (résolution de `$AZIZ_HOME`, `AgentPaths`, `config.json`), `cli/src/home.ts` réduit à un réexport. (c) fait le 2026-09-14 : `fleet/src/journal-verify.ts` et `journal-threads.ts` (avec leurs tests) ; `web` réexporte nommément, `cli` (journal, backup verify/restore) lit désormais `@aziz/fleet` et non `@aziz/web` pour ces lecteurs. (d) fait le 2026-09-14 : `fleet/src/company-store.ts` (`openCompany`, clé HMAC, `humanActor`), `cli/src/company-store.ts` réduit à un réexport. **M2 terminé** ; le schéma zod de `config.json` reste le lot M5.

## M3 — Décomposition d'`AgentRuntime` ✅

| Champ              | Valeur                                                                                                                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel | `agent-host/src/runtime.ts` (5 427 lignes à `HEAD`)                                                                                                                                                                                           |
| Cible              | `agent-host/src/runtime/*.ts` (tableau de l'ADR-0019 §3) ; `runtime.ts` = coordinateur + tour                                                                                                                                                 |
| Ordre interne      | (1) `AccountRequests`, `PendingAsks` (état sur fichier, sans dépendance au runtime) ; (2) `SessionEnvironment` ; (3) `MemoryCoordinator` ; (4) `ApprovalNotifier` ; (5) `RateLimitSuspension` ; (6) `StandupRetro` ; (7) `HostSocketHandlers` |
| Dépendances        | M0 (budget de `runtime.ts` fixé à sa taille actuelle, puis abaissé à chaque étape)                                                                                                                                                            |
| Risques            | état partagé implicite entre méthodes (champs privés lus par plusieurs sujets) ; ordre d'initialisation dans `start()` ; réexports manqués (`export *` dans `index.ts`)                                                                       |
| Tests requis       | les 64 suites d'`agent-host` **inchangées** ; les suites `claude-serial` gated ne sont pas relancées par le lot (coût), mais leur typecheck l'est                                                                                             |
| Validation         | `pnpm vitest run --project unit` vert sans modification d'un test existant ; budget de `runtime.ts` abaissé dans `size-budget.json`                                                                                                           |
| Retour arrière     | par étape : chaque collaborateur est un commit ; `git revert` d'un seul restaure l'état précédent                                                                                                                                             |

Fait le 2026-09-14 : (1) `runtime/account-requests.ts` (`AccountRequestWindow`) et `runtime/pending-asks.ts` (`PendingAskStore`) ; (2) `runtime/session-environment.ts` (`SessionEnvironment`). `runtime.ts` : 5 427 (`HEAD`) → 4 972 lignes, budget abaissé d'autant, 0 test existant modifié par ce lot (les trois `*.test.ts` modifiés dans l'arbre sont le correctif d'incident en cours, pas ce lot), 709 tests d'`agent-host` verts. (3) `runtime/memory-coordinator.ts` (`MemoryCoordinator` : ouverture/fermeture des deux bases, digest, rappel, recherche, consolidation, compteur de notes) ; `runtime.ts` 4 972 → 4 750. (4) `runtime/approval-notifier.ts` (`ApprovalNotifier` : Block Kit par DM ou en fil, courrier pour un agent sans Slack, console en mode chat, et le clic qui résout la porte) ; `runtime.ts` 4 750 → 4 491. (5) `runtime/rate-limit-suspension.ts` (`RateLimitSuspension` : miroir de `state/suspended.json`, détection → suspension, reprise pilotée par le battement) ; `runtime.ts` 4 491 → 4 360. (6) `runtime/standup-retro.ts` (`StandupRetro` : standup depuis le journal, rétro nocturne derrière un seul point de spawn du runtime, `runRetroSession`) ; `runtime.ts` 4 360 → 4 312. (7) `runtime/host-handlers.ts` (`HostRequestHandlers` : une méthode par trame du socket hôte, table construite par `build()` ; `runtime/journal-safe.ts` pour `safeToolInput`/`truncateForJournal`) ; `runtime.ts` 4 312 → 3 254. (8) `runtime/handlers/{approval,channel,company,mail,memory,skills,workflow}-handlers.ts` + `shared.ts` (une classe par domaine, même `HostRequestHandlersDeps`) ; `host-handlers.ts` n'est plus que la table (64 lignes), son plafond hérité retiré ; aucun module > 240 lignes. **M3 terminé** : `runtime.ts` 5 427 → 3 254 ; ce qui y reste est le tour lui-même (`runTurn`, `ambientTurn`, `drain`), le cycle de vie et la livraison lintée. (9) le 2026-09-15 : `runtime/budget-gate.ts` (`BudgetGate` : plafond par tâche, refus jour/mois/tâche, `budget.exceeded`, ledger et seuils après un tour) ; `runtime.ts` 3 254 → 3 051. (10) le même jour : les fonctions pures de tête de fichier passent dans `runtime/prompts.ts` (prompts, historique de fil, juge ambiant, détecteurs) et `runtime/queue.ts` (voies, tier, `drainQueue`), réexportées ; `runtime.ts` 3 051 → 2 512, **sous la cible de 3 000 de l'ADR**. Ce qui y reste est la classe seule : cycle de vie, `drain`/`runTurn`/`ambientTurn`, livraison lintée.

## M4 — `cli/src/admin-actions.ts` et `dashboard-server.test.ts` par domaine ✅

Fait le 2026-09-14 (première moitié) : `cli/src/admin-actions/{agents,policy,memory,persona,company,skills-integrations,budget,system,users,workflows}.ts` + `config.ts` (gouvernance, `writeAgentConfig`) + `shared.ts`, composés par `admin-actions/index.ts` ; l'ancien chemin réexporte ; aucun module > 460 lignes ; 871 tests cli+web verts. Seconde moitié, le même jour : `web/src/dashboard-server.test.ts` (7 160 lignes) devient onze suites `dashboard-server-<domaine>.test.ts` sur un harnais partagé `web/test/dashboard-harness.ts` ; 196 `it` et 60 `describe` avant comme après, corps inchangés, 362 tests web verts. **M4 terminé.**

| Champ              | Valeur                                                                                                                                              |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel | `cli/src/admin-actions.ts` (1 584 lignes, un objet) ; `web/src/dashboard-server.test.ts` (7 160 lignes)                                             |
| Cible              | `cli/src/admin-actions/<domaine>.ts` composés par `buildAdminActions` ; `web/src/routes/<domaine>.test.ts` avec fixtures partagées dans `web/test/` |
| Dépendances        | M2 (les implémentations lisent `fleet`)                                                                                                             |
| Risques            | ordre d'exécution des suites (verrou d'instance du dashboard) ; helpers de test dupliqués pendant la scission                                       |
| Tests requis       | aucun test modifié dans son contenu ; seulement déplacé                                                                                             |
| Validation         | nombre de tests identique avant/après (`vitest --reporter=json`)                                                                                    |
| Retour arrière     | `git revert` ; aucun code produit ne change                                                                                                         |

## M5 — `config.json` : un schéma, un lecteur ✅

Fait le 2026-09-14, dans `@aziz/core` et non dans `fleet` : `agent-host` (L2) et `core` (L0) lisent aussi ce fichier, et une flèche ne remonte pas. `core/src/global-config.ts` porte les six sections (`alerts`, `budgets`, `backup`, `workflows`, `otel`, `watch`), la racine lâche (`z.looseObject`, une clé inconnue survit à une relecture-réécriture), `readGlobalConfigDocument` (seul `JSON.parse` du fichier dans le dépôt) et `readGlobalConfigSection` qui ne lève jamais ; chaque lecteur garde sa politique (fermé pour `otel`/`alerts`, ouvert pour `budgets`/`watch`, fermé et bruyant pour `backup`). `fleet`'s `AzizGlobalConfig` est le type inféré du schéma. Tolérance par champ là où le lecteur l'avait (`otel.*`, `budgets.workflows_month_usd` en `.catch(undefined)` : une valeur mal typée se lit comme absente et n'invalide pas la section). `readGlobalConfig` (`fleet`) rend le document **tel que lu**, jamais la valeur parsée — une section parsée perd ses clés inconnues et matérialise ses défauts, ce qu'une relecture-réécriture ne doit pas faire — et relance l'erreur d'origine (`code` compris) sur un fichier illisible.

| Champ              | Valeur                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Emplacement actuel | `cli/src/home.ts` (interface non validée), `agent-host/src/host-config.ts` (section `otel` à la main), `core/src/watch-config.ts`, `agent-host` (zod pour `alerts`/`budgets`)    |
| Cible              | livré dans `core/src/global-config.ts` (voir ci-dessous) : un schéma avec sections, un seul `JSON.parse` du fichier, tolérance par section et par champ là où le lecteur l'avait |
| Dépendances        | M2 (b)                                                                                                                                                                           |
| Risques            | un `config.json` réel avec une clé inconnue devient une erreur : prévoir `passthrough` sur la racine pendant une version, avec avertissement                                     |
| Tests requis       | tests actuels de chaque lecteur, plus un test de compatibilité sur les `config.json` des templates                                                                               |
| Validation         | un seul `JSON.parse(... 'config.json')` dans le dépôt                                                                                                                            |
| Retour arrière     | les lecteurs actuels restent en place jusqu'au dernier commit du lot                                                                                                             |

## M6 — `workflows/engine.ts` et `company.ts` ✅

Fait le 2026-09-15. `company.ts` (1 849 → 1 393) : `company-types.ts`, `company-schema.ts` (DDL +
migrations en fonctions sur `DatabaseSync`), `company-rules.ts` (transitions, validation,
identifiants) ; l'accès par acteur reste dans `company.ts` avec les opérations qu'il garde (il ne
se lit pas seul). `engine.ts` (2 625 → 1 019) : `engine-ports.ts` (ports et options),
`engine-shared.ts` (constantes, helpers purs), et trois collaborateurs derrière
`EngineInternals` — `StepDispatcher` (`engine-dispatch.ts`, 766), `WaitPoller`
(`engine-waits.ts`), `RunGuards` (`engine-guards.ts` : budget, délai, suspension, disjoncteur) ;
l'engine garde le tick, le registre, cron et événements, la création de runs, `advanceRuns`,
`step`/`settle`, la clôture d'étape et le dry-run. Ports et schéma inchangés ; 243 tests
workflows/cli/web verts.

## M7 — Place du superviseur ⬜ (décision de phase 7)

`cli/src/commands/watch.ts` + `cli/src/workflows/*` sont un daemon dans un paquet d'interface.
Deux issues, à trancher **avec** la décision 2 de la phase 7 : (i) `azizd` devient le seul
superviseur et `watch` son client ; (ii) un paquet `@aziz/supervisor` (L3) porte la boucle, `cli`
et `azizd` la lancent. Ne pas commencer avant la décision.

## M8 — Journal d'exploitation structuré ✅

Fait le 2026-09-15 : `core/src/oplog.ts` (`createOplog(process)` → `info|warn|error|fatal`, une ligne `<process>: <niveau>: <message> (champ=valeur, …)` sur stderr, passée par `redactSecretMaterial`). Branché dans `aziz-agent-host` (`main.ts`, alertes, OTel, Slack, watchers), les trois serveurs MCP, `azizd`, le dashboard (`aziz dashboard`) et le moteur de workflows (`WorkflowEngineOptions.log`, `aziz watch`). La forme `<process>: fatal: <message>` des coquilles est conservée à l'identique. Deux changements de contrat assumés : `watchers.test.ts` observait `console.warn`, il observe la ligne d'oplog sur stderr ; la ligne « alertes Slack non configurées » d'`aziz alerts` passait sur stdout, elle est sur stderr avec les autres diagnostics. Sur `error` et `fatal`, la pile de l'erreur suit sur des lignes indentées ; le rendu d'un champ ne lève jamais. La redaction couvre aussi `xapp-`, `sk-ant-` et les identifiants dans une URL ; le test « never logging or journaling them » du dashboard observe stderr en plus de `console.*`. Le CLI garde `console.log` pour sa sortie utilisateur, comme prévu.

Un module `core/src/oplog.ts` (`info|warn|error|fatal`, préfixe processus, une ligne, jamais de
secret via `redactSecretMaterial`) remplace les `process.stderr.write` et `console.error` des
processus (`agent-host/main.ts`, serveurs MCP, `azizd/main.ts`, `dashboard-server.ts`). Le CLI
garde `console.log` pour sa sortie utilisateur. Validation : un test lit `state/host.log` et
vérifie forme et absence de secret (déjà prévu par la phase 7, T7-4).

## M9 — Nettoyage ✅ (avec deux constats)

Fait le 2026-09-15 : les scopes mémoire sont déclarés une fois (`MEMORY_SCOPES` dans `core`, dérivés dans `memory`, le serveur MCP et le protocole hôte) ; la ligne « phase 7 » du README dit son état réel. Deux constats de l'audit se sont révélés sans objet ou à conserver : les « 10 `any` » étaient des occurrences du mot dans des commentaires, le code n'en contient aucun ; le `?token=` accepté par le serveur est ce qui permet la page de connexion (l'UI le capture puis le retire de l'adresse), il reste tant que `aziz dashboard` et `aziz users add` impriment une URL — retirer côté serveur d'abord casserait l'arrivée.

Les 10 `any` ; le `?token=` accepté par le serveur ; `docs/ARCHITECTURE.md` (réduit à la
référence technique, ce qui est fait ici) ; la table des phases du README ; les scopes mémoire en
trois exemplaires (`MEMORY_SCOPES` exporté par `core`, importé par `memory` et les serveurs MCP).

## Ce que le plan ne fait pas

Il ne déplace aucun fichier de `$AZIZ_HOME`, ne change aucun schéma SQLite, aucun format de
journal, aucune route, aucune commande. Une flotte déployée depuis `~/aziz-release/<commit>` peut
passer à n'importe quel commit de ce plan sans migration.
