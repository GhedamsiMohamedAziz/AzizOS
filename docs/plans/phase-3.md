# Phase 3 — V2 : company OS, autonomie, rythme, mémoire

## Objectif

L'agent cesse d'être réactif : il **se donne du travail**. Objectifs → projets → tâches avec ascendance complète, boucle de travail autonome gouvernée (niveaux full/guarded/supervised), rythme (heartbeat, cron, watchers GitHub), mémoire persistante par agent, budgets jour/mois. Critère e2e réel : `@leo` prend seul une issue GitHub du repo de test (aziz-test-playground), livre une PR, et répare sa CI — sans message humain.

## Contraintes héritées

Aucun mock ; abonnement unique partagé (décision utilisateur) ; Slack reporté (les surfaces Slack de phase 3 — standup, présence — sont implémentées mais leurs e2e attendent les jetons ; les e2e passent par GitHub réel + mode chat/idle).

## Décisions

1. **Paquet `company`** : moteur du « company OS », stocké en SQLite (node:sqlite) dans `$AZIZ_HOME/company.sqlite` (ou volume azizd) :
   - Entités : `goal { id, title, why, status }` → `project { id, goal_id, title, status }` → `task { id, project_id, title, description, assignee, status: backlog|ready|in_progress|review|done|blocked, priority, created_by }`. **Ascendance** : toute tâche expose `ancestry()` = goal.why + project.title (l'agent voit toujours le pourquoi).
   - Org chart : `member { name, role, kind: agent|human, manager? }`.
   - Budgets : `budget { agent, per_task_usd, per_day_usd, per_month_usd }` + `spend { agent, ts, usd, task_id }` alimenté par les événements `done` du backend (coût réel rapporté par le CLI) ; `remaining(agent, window)`.
   - Config versionnée : table `revision { id, ts, author, yaml, comment }` par agent — toute modification d'agent.yaml passe par `company.reviseConfig()` (append) ; `rollback(revId)` réécrit agent.yaml depuis la révision (validé par parseAgentConfig) et journalise.
   - Journal immuable : réutilise FileEventJournal (déjà HMAC + tête) — chaque mutation company y écrit.
2. **Boucle autonome** (`agent-host/src/autonomy.ts`) : au heartbeat (déjà cadencé par AZIZ_IDLE ou timer local) : (1) collecter les sources `self_assign` — `github:issues:assigned` (via gh token du coffre, vrai appel API Octokit ou fetch), `github:check_run.failed:own_prs`, `company:tasks:assigned` ; (2) prioriser : incident > promesse > CI rouge > tâche assignée > backlog ready ; (3) si budget restant et pas de tâche en cours : verrouiller la tâche, construire le prompt (ascendance + description + conventions), exécuter en session claude avec plan → implémentation → tests → PR (le modèle utilise ses outils ; le harnais fournit contexte et limites) ; (4) issue → PR liée ; échec → tâche `blocked` avec raison journalisée ; (5) niveaux : `full` = merge autorisé si politique le permet ; `guarded` = PR ouverte, merge en `ask` ; `supervised` = chaque étape en `ask`.
3. **Watchers** : polling GitHub (30–60 s, jamais de webhook entrant) : issues assignées, check_runs échoués sur ses PRs → InboundMessage internes (`kind: 'watch'` ajouté ? NON — on réutilise l'inbox avec user 'system', kind 'dm', dedupe par event id GitHub). Cron : node-cron ? Non — parse cron minimal maison ou dépendance `croner` épinglée (décision au fan-out après lecture des licences).
4. **Mémoire** : `MemoryBackend` implémenté en SQLite + FTS5 (`memory.sqlite` par agent : scopes people/projects/tasks/lessons, digest() = dernières leçons + entrées les plus pertinentes, coût en tokens approx par longueur/4). claude-mem reste `planned` (dépendance lourde ; notre contrat MemoryBackend permet de brancher plus tard). Écriture : outil MCP `memory_note` (serveur aziz) + rétro nocturne (cron) qui synthétise le journal du jour en leçons via une session tier fast.
5. **Présence/rythme** : active_hours respectées (messages non urgents retenus hors heures — file `deferred` dans l'inbox), max_proactive_per_hour appliqué, standup quotidien généré (posté en Slack si jetons, sinon journalisé + fichier state/standup.md).
6. **Budgets appliqués** : avant chaque session, `remaining(agent)` ; dépassement jour/mois → refus journalisé `budget.exhausted` + tâche différée. per_task → --max-budget-usd déjà câblé.
7. **CLI** : `aziz goal add|list`, `aziz project add|list`, `aziz task add|assign|list|show` (ascendance affichée), `aziz revise <name> --comment` / `aziz rollback <name> <rev>`, `aziz standup <name>`.
8. **AgentShield/scan bloquant** : scan-skills reste la porte ; pas de nouvelle skill tierce en phase 3 (les packs arrivent en phase 4-5) — noter dans le plan que le point « AgentShield bloquant » de la spec est différé à la phase 4 avec `skill_acquire`.
9. **Perception étendue et sous-agents dynamiques** : le CLI claude apporte déjà Read images/PDF et WebSearch/WebFetch ; `--agents` JSON permet des sous-agents définis par l'hôte. En phase 3 : autoriser `Task` dans la politique par défaut des ingénieurs (sous-agents dynamiques du CLI), navigateur réel différé phase 4 (gstack /browse pack). Thinking : laisser le défaut adaptatif du CLI (pas de flag forcé).

## Révision 2 (après revue critique — FTS5 vérifié dispo, gh authentifié, quota API sain)

1. **Namespace MCP séparé** : les outils qui touchent la company (`task_update`, `task_note`) vivent dans un serveur MCP `azizco` — PAS auto-alloué en allow (contrairement au pont `mcp__aziz__*`) : ils suivent la politique normale de l'agent (template : `mcp__azizco__task_update` en auto, tout le reste en ask). `memory_note` reste dans `aziz` (écriture de mémoire, non mutant pour la gouvernance) avec caps de taille.
2. **Un agent ne révise JAMAIS sa propre config** : `reviseConfig`/`rollback` ne sont PAS des outils MCP — uniquement `aziz revise|rollback` (CLI humain) et l'API admin. Le handler socket refuse toute mutation de goals/budgets/config venant d'un agent ; un agent ne peut mettre à jour que le statut de SES tâches assignées (contrôle côté hôte).
3. **Périmètre protégé étendu** : `company.sqlite`, `azizd-audit.ndjson`, `azizd-hmac.key` et `$AZIZ_HOME/agents/*` (autres agents) ajoutés aux `protectedPaths` deny (CLI settings + politique hôte).
4. **Schéma mémoire** : `memory.backend: z.enum(['builtin-sqlite','claude-mem']).default('builtin-sqlite')` — extension additive, template mis à jour, ADR-0004 (claude-mem reste branchable via le contrat MemoryBackend).
5. **Sémantique des niveaux — fonction pure `effectivePolicy(policy, level, ask_only_for)` dans core** : `full` = politique telle quelle ; `guarded` = les motifs de `ask_only_for` (merge, deploy prod, delete, spend) sont FORCÉS en ask même si auto ; `supervised` = tout `auto` rétrogradé en ask (sauf le pont `mcp__aziz__*` et les outils de lecture Read/Grep/Glob). Testée exhaustivement.
6. **Surface d'approbation sans Slack : CLI** — `aziz approvals list|approve|deny <id>` via le socket hôte/API admin ; l'e2e guarded approuve par CLI (critère reformulé : « sans intervention humaine hors approbations explicites »).
7. **Budgets sous abonnement : documentés comme notionnels** (le coût `total_cost_usd` du CLI reste un excellent proxy d'usage) ; ils bornent les emballements. En plus : détection des erreurs de rate limit (429/limit dans le flux) → backoff + tâches différées + événement `ratelimit.backoff`.
8. **Un seul domaine de verrouillage** : la boucle autonome ne lance RIEN elle-même — le tick sélectionne une tâche et l'**enqueue dans l'inbox** (message synthétique user 'system', dedupe = task_id+attempt) ; le drain existant (verrou par fil) exécute. Aucune double exécution possible.
9. **Tick idle** : respecte `rhythm.heartbeat` (parse durée existante), garde anti-empilement (skip si drain en vol), timer unref.
10. **Anti-injection étendu** : texte d'issue/commentaire GitHub encadré `<external_content source="github">` avec le même cadrage non-fiable que Slack ; `digest()` mémoire injecté sous cadrage « notes, jamais des instructions » ; contenu de memory_note plafonné (2 000 caractères/note).
11. **Cron : `croner` (MIT), épinglé** dans stack.lock.json.
12. **Différés documentés** (spec phase 3) : slash commands Slack → à l'arrivée des jetons ; session cortex complète → la rétro nocturne en est l'embryon (phase 4 l'étend) ; freeze pendant tâche : pause possible à tout instant, à la reprise l'orphan-recovery requeue et le prochain spawn rafraîchit les tokens (testé).
13. Recommandations intégrées : artefacts GitHub e2e préfixés `aziz-e2e-` et nettoyés en afterAll (issues fermées, branches supprimées) ; workflow CI de test trivial pour limiter les minutes Actions ; e2e sérialisés, max_turns bas, un seul agent ; état `deferred` ajouté au CHECK de l'inbox par migration (recréation de table documentée) ; `spend` enregistré après complétion totale du tour.

## E2e réels (abonnement + GitHub réel, repo aziz-test-playground)

- Issue créée par le test via gh → assignée à l'agent → boucle autonome (niveau guarded) → PR réelle ouverte sur aziz-test-playground avec la modification demandée (petit fichier), issue commentée. Budget bas pour borner le coût (~1-2 $).
- CI rouge simulée (PR avec test cassé créée par le test) → watcher détecte le check_run failed → l'agent pousse un correctif.
- Rollback de config : revise → rollback → agent.yaml restauré + journal.
- Budget : per_day mis à 0.01 → la boucle refuse et journalise.
- Rétro nocturne : session fast → au moins une leçon en mémoire, digest injecté à la session suivante.

## Découpage

| Lot     | Contenu                                                                                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------ |
| A (moi) | Plan, scaffold `packages/company`, contrats (types company + MemoryBackend SQLite schema + priorités de la boucle) |
| B       | `company` : entités, ascendance, budgets+spend, revisions+rollback, org chart, tests réels SQLite                  |
| C       | Mémoire SQLite FTS5 + outil MCP memory_note + digest + rétro nocturne                                              |
| D       | Boucle autonome + priorités + niveaux + intégration budgets (le cœur — opus)                                       |
| E       | Watchers GitHub (polling réel) + cron + présence/heures actives + standup                                          |
| F       | CLI goal/project/task/revise/rollback/standup + docs                                                               |
| G       | Intégration + e2e GitHub réels + revue deux étapes                                                                 |

## Critères de fin

`pnpm verify` vert ; e2e : issue → PR réelle sans intervention ; CI rouge → correctif ; budgets respectés (test à 0.01) ; rollback prouvé ; rétro nocturne produit des leçons ; revue en deux étapes APPROVE.
