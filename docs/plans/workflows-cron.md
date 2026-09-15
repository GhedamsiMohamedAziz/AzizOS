# Plan : workflows planifiés (« cron workflows »)

Statut : **clos (2026-09-08). Les quatre lots sont livrés.** Voir « État de livraison »
en fin de document pour ce qui est en place, les écarts assumés, et le bilan des quatre lots.

## 1. L'idée, développée

Aujourd'hui AZIZ sait faire **trois choses dans le temps**, chacune bornée à un agent :

| Existant                     | Ce que c'est                                              | Limite                                                      |
| ---------------------------- | --------------------------------------------------------- | ----------------------------------------------------------- |
| `rhythm.schedule` (cron)     | Un texte `do` enfilé chez **un** agent à une heure donnée | Pas d'état, pas d'enchaînement, pas de résultat consultable |
| `memory.nightly_retro`       | La rétro nocturne d'**un** agent                          | Cas particulier codé en dur                                 |
| Playbooks (`playbooks/*.md`) | Une **méthode** qu'un agent suit pour **une** tâche       | Ne coordonne pas plusieurs agents, ne déclenche rien        |

Ce qui manque, c'est la couche au-dessus : **un workflow = une chaîne d'étapes, réparties
entre plusieurs agents (et des humains), déclenchée par un horaire ou un événement, avec un
état persistant, un historique, un coût, et les mêmes garde-fous que tout le reste.**

C'est ce qui transforme « des agents qui répondent » en « une entreprise qui tourne toute
seule » : le lundi le backlog se prépare, chaque matin les PR sont revues, chaque vendredi le
rapport de coût part par mail, et quand la CI casse quelqu'un s'en occupe — sans qu'un humain
ait à lancer quoi que ce soit, mais avec un humain dans la boucle exactement là où on l'a
décidé.

### Cas d'usage concrets (ceux qu'on livrera en exemples)

1. **Rapport hebdomadaire** (vendredi 17:00) : `leo` calcule le coût (`aziz cost --verify`),
   `abedaziz` rédige la synthèse (tâches faites, PR fusionnées, leçons), un humain approuve,
   le mail part et un message Slack est posté.
2. **Revue de PR quotidienne** (09:00, jours ouvrés) : pour chaque PR ouverte sans revue
   depuis 24 h, une tâche de revue est créée et assignée au pair de l'auteur ; si CI rouge,
   une tâche `fix-ci` est créée pour l'auteur.
3. **Backlog du lundi** (lundi 08:30) : `leo` propose 5 tâches priorisées (playbook
   existant), un humain approuve la liste, les tâches sont créées dans le projet courant.
4. **Triage mail du matin** (08:00) : les mails reçus depuis la veille sont triés
   (répondre / créer une tâche / ignorer) ; les réponses passent par approbation.
5. **Réaction à un événement** : `pr.merged` → tâche de vérification post-déploiement ;
   `alert.critical` répétée → tâche d'investigation pour l'agent ops ; `budget.threshold`
   0.8 → rapport de dépenses à l'admin.
6. **Rétro d'équipe mensuelle** (1er du mois) : chaque agent extrait ses 3 leçons, une étape
   les consolide dans la mémoire `team` (sous approbation, comme aujourd'hui).

## 2. Concepts

- **Workflow** : définition déclarative (YAML), nommée, versionnée, activable/désactivable.
- **Déclencheur** (`triggers`) : `cron` (avec fuseau), `event` (journal de la flotte), `manual`
  (dashboard/CLI). Un workflow peut en avoir plusieurs.
- **Étape** (`steps`) : une unité avec un `type`, un `agent` (ou `human`), des dépendances
  (`needs`), une condition (`when`), une politique d'échec (`on_failure`), un délai max.
- **Run** : une exécution d'un workflow ; **StepRun** : l'exécution d'une étape dans un run.
  Les deux sont persistés, reprennent après redémarrage, et portent leur coût.
- **Contexte** (`ctx`) : les sorties des étapes précédentes (`steps.<id>.output`), les données
  du déclencheur (`trigger.event`), des valeurs fixes (`vars`). Substitution `${{ }}` **sans
  évaluation de code** : uniquement des chemins et quelques filtres (`| json`, `| lines`).

### Types d'étapes (v1)

| Type       | Ce que ça fait                                                                                                               | Garde-fous appliqués                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `task`     | Crée une tâche Company (titre, description, playbook optionnel) assignée à `agent`, attend `done`/`blocked`                  | Politique de l'agent, budgets, disjoncteur par tâche, approbations existantes |
| `ask`      | Enfile un message système chez `agent` et attend sa réponse structurée (JSON validé par un schéma déclaré dans l'étape)      | Une session = un tour ; budget par run                                        |
| `approval` | Demande à un humain (dashboard / Slack / mail) ; `approve`, `reject`, ou expiration                                          | Même `HostApprovalGate` que `mail_send` ; expiration → `on_expire`            |
| `notify`   | Slack (canal/DM) ou mail via **l'agent** nommé (jamais un canal détenu par le moteur)                                        | `send_policy` de l'agent, quota 50/jour, `stripSelfNamePrefix`                |
| `command`  | Une commande **`aziz …` de la liste blanche** (`cost --verify`, `company task create`, `audit verify`, `memory consolidate`) | Liste fermée, jamais de shell libre                                           |
| `branch`   | Choisit la suite selon `when` (pas de boucle : le graphe est un DAG)                                                         | —                                                                             |
| `wait`     | Attend une durée ou un événement (`pr.merged` sur un numéro donné) avec délai max                                            | Timers `unref`, reprise après redémarrage                                     |
| `fan_out`  | Répète une sous-étape sur une liste (`for_each: ${{ steps.list.output.items }}`), max N                                      | Plafond de N (défaut 10) pour borner le coût                                  |

### Exemple

```yaml
name: rapport-hebdo
description: Synthèse et coût de la semaine, approuvée puis envoyée
version: 1
enabled: true
timezone: Africa/Tunis
triggers:
  - cron: '0 17 * * 5'
  - manual: true
limits:
  budget_usd: 3.0         # plafond du run (somme des étapes)
  timeout: 2h
  concurrency: 1          # un run à la fois ; le suivant est mis en attente (ou skip)
  missed: skip            # si le superviseur était arrêté à l'heure prévue : skip | catch_up
vars:
  destinataire: aziz@heal.dev
steps:
  - id: cout
    type: command
    agent: leo
    run: aziz cost --verify --json
  - id: synthese
    type: ask
    agent: abedaziz-darragi
    needs: [cout]
    prompt: |
      Rédige la synthèse de la semaine : tâches terminées, PR fusionnées, leçons.
      Coût vérifié : ${{ steps.cout.output.total_usd }} $.
    output_schema: { type: object, required: [title, body] }
  - id: validation
    type: approval
    needs: [synthese]
    to: admin                  # rôle dashboard, ou un utilisateur, ou un id Slack
    summary: ${{ steps.synthese.output.title }}
    body: ${{ steps.synthese.output.body }}
    expire: 24h
    on_expire: fail
  - id: envoi
    type: notify
    needs: [validation]
    agent: abedaziz-darragi
    mail: { to: ${{ vars.destinataire }}, subject: ${{ steps.synthese.output.title }}, body: ${{ steps.synthese.output.body }} }
    slack: { channel: C0C0PBUEC56, text: 'Rapport hebdo envoyé — ${{ steps.synthese.output.title }}' }
```

## 3. Architecture

```
 $AZIZ_HOME/workflows/*.yaml      définitions (validées zod, versionnées : chaque save = copie dans workflows/.history/)
 $AZIZ_HOME/workflows.sqlite      runs, step_runs, waits, idempotence (WAL, busy_timeout, comme company/memory)
 $AZIZ_HOME/workflow-audit.ndjson journal HMAC du moteur (un seul écrivain : le superviseur)

 aziz watch (superviseur, launchd)                 ← le seul processus qui fait tourner le moteur
   └─ WorkflowEngine (@aziz/workflows, pur)
        ├─ Scheduler cron (fuseau, missed policy)
        ├─ EventBus : tail des journaux d'agents + alerts.ndjson → événements normalisés
        ├─ Runner : DAG → StepRuns ; reprise idempotente au démarrage
        └─ Adapters d'étapes :
             task     → Company (sqlite partagé) + surveillance du statut
             ask      → socket hôte de l'agent (enqueueSystem + corrélation par id de run)
             approval → HostApprovalGate de l'agent porteur ou gate « flotte » du dashboard
             notify   → socket hôte (slack_reply / mail_send de l'agent)
             command  → spawn `aziz …` liste blanche, AZIZ_HOME propagé
```

Décisions structurantes :

1. **Le moteur vit dans le superviseur, pas dans les hôtes.** Un workflow traverse plusieurs
   agents ; le superviseur est déjà le processus de flotte, déjà sous launchd, déjà l'unique
   écrivain de son journal. Les hôtes restent des exécutants qui ne connaissent pas les
   workflows : ils reçoivent des tâches et des messages comme aujourd'hui.
2. **Un nouveau paquet `@aziz/workflows` pur** (parse, validation, DAG, machine à états,
   substitution) testé sans processus ; les adaptateurs (Company, socket, spawn) sont testés
   contre de vrais hôtes sur un `AZIZ_HOME` temporaire, comme les suites existantes.
3. **Idempotence partout** : chaque StepRun a une clé (`run_id/step_id/attempt`) transmise
   comme `dedupeKey` à `enqueueSystem` et comme note sur la tâche Company ; au redémarrage,
   le moteur relit la base et ne recrée jamais une étape déjà lancée.
4. **Pas de code exécutable dans les définitions** : `${{ }}` n'est pas un langage ; `when`
   est une comparaison simple (`==`, `!=`, `contains`, `empty`). Ce qui dépasse devient une
   étape `ask` où c'est l'agent qui décide, sous sa politique.
5. **Le coût est un budget, pas une estimation** : `limits.budget_usd` est vérifié avant
   chaque étape avec le ledger réel ; dépassé → run `blocked` + alerte, jamais « on finit
   quand même ».

### Garde-fous hérités (rien de nouveau à inventer)

- **Politique et approbations** : les étapes `task`/`ask` tournent dans l'agent → sa
  politique, ses `deny` protégés, ses approbations s'appliquent telles quelles.
- **Présence** (`active_hours`, `max_proactive_per_hour`) : une étape proactive est différée
  comme aujourd'hui, jamais supprimée ; le run reste `waiting`.
- **Suspension d'abonnement** : agent suspendu → StepRun `waiting(reason: rate_limited)`,
  reprise automatique au reset (le run ne meurt pas, le délai global est suspendu aussi).
- **Disjoncteur** : 3 échecs consécutifs d'un même workflow → désactivé + alerte `critical`.
- **Rôles** : `viewer` lit ; `operator` lance/annule un run ; `admin` crée/modifie/active.
- **Audit** : chaque création, activation, lancement manuel, annulation, approbation est
  dans `admin-audit.ndjson` avec l'acteur ; le moteur journalise dans `workflow-audit.ndjson`.

### Événements disponibles (v1)

`pr.merged`, `pr.ci_failed`, `task.done`, `task.blocked`, `mail.received`, `alert.critical`,
`budget.threshold`, `host.stopped`, `workflow.failed` (méta, pour escalade). Filtres par
`agent`, `repo`, `sender`, `severity`. Source : les journaux existants (déjà lus par `watch`).

## 4. Dashboard et CLI

- **Page Workflows** : liste (nom, état, déclencheurs, prochain passage, dernier run et son
  résultat, coût 30 j), activer/désactiver, « Lancer maintenant » (operator+).
- **Éditeur** : formulaire guidé (déclencheurs, étapes en liste ordonnée avec `needs`) **et**
  onglet YAML avec validation en direct et diff contre la version précédente ; historique
  des versions avec restauration (même mécanique que les versions de prompt).
- **Run** : vue DAG (étapes colorées : attente / en cours / ok / échec / approbation en
  attente), journal de l'étape, coût par étape, sortie structurée, boutons « Relancer cette
  étape », « Annuler le run », « Approuver / Refuser » in situ.
- **Vue d'ensemble** : bloc « Prochains passages » + « Runs en attente d'un humain ».
- **CLI** : `aziz workflow list|validate <file>|enable|disable|run <name>|runs [--name]|show <run>|cancel <run>|retry <run> <step>`.

## 5. Lots de livraison (chacun : tests réels, ADR/RUNBOOK, CI verte, démo sur le live)

| Lot | Contenu                                                                                                                              | Résultat démontrable                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 1   | `@aziz/workflows` pur : schéma, validation, DAG, substitution, machine à états, sqlite runs ; CLI `validate`/`list`                  | `aziz workflow validate` sur les 6 exemples                              |
| 2   | Moteur dans `aziz watch` : cron + fuseau + missed, `command`, `task`, `wait`, reprise après redémarrage, budget par run, disjoncteur | Rapport de coût hebdo tourne seul (étapes `command` + `task`)            |
| 3   | `ask` (réponse structurée), `approval` (dashboard + Slack + mail), `notify`, `branch`, `fan_out`, EventBus                           | Rapport hebdo complet avec approbation humaine ; revue de PR quotidienne |
| 4   | Dashboard (liste, éditeur, runs, DAG, approbation in situ) + rôles + audit ; bloc Vue d'ensemble                                     | Création et suivi d'un workflow sans toucher au terminal                 |

Ordre de grandeur : lot 1 et 2 sont le cœur (~2 exécuteurs Opus chacun) ; lot 3 le plus
délicat (corrélation socket, approbations multi-canal) ; lot 4 essentiellement front.

## 6. Risques et décisions à prendre

| Question                              | Proposition                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Où vivent les définitions ?           | `$AZIZ_HOME/workflows/` (données d'exploitation, éditables dans l'UI) ; les 6 exemples dans le repo `workflows/examples/` importables en un clic |
| Qui édite ?                           | `admin` crée/modifie ; `operator` lance/annule ; comme les règles `deny`                                                                         |
| Horaire manqué (superviseur arrêté) ? | `missed: skip` par défaut ; `catch_up` exécute **une** fois, jamais N rattrapages                                                                |
| Boucles / récursion ?                 | Interdites : DAG strict, un workflow ne peut pas se déclencher lui-même (`workflow.failed` exclu de ses propres triggers)                        |
| Concurrence entre runs ?              | `concurrency: 1` par défaut ; `queue` ou `skip`                                                                                                  |
| Plafond global ?                      | `budgets.workflows_month_usd` dans `config.json`, en plus du plafond par run                                                                     |
| Sécurité des `${{ }}` ?               | Substitution textuelle uniquement, sortie des étapes `ask` validée par schéma, jamais de code                                                    |
| Fuseau                                | Par workflow, défaut = fuseau de `config.json` (à ajouter), jamais UTC implicite                                                                 |
| Mode `dry-run`                        | `aziz workflow run <name> --dry-run` : construit le plan et les substitutions, n'exécute rien                                                    |

## 7. Ce que ce n'est pas

Pas un moteur générique type Airflow/n8n : pas de plugins, pas de code utilisateur, pas de
connecteurs externes au-delà de ce que les agents savent déjà faire (Slack, mail, GitHub,
Company). La valeur est précisément que chaque étape passe par un agent gouverné — la même
politique, le même audit, le même budget — et non par un exécuteur privilégié.

## 8. État de livraison

### Lot 1 — livré (2026-09-08)

| Élément du lot                        | Où                                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| Paquet pur `@aziz/workflows`          | `packages/workflows/`                                                              |
| Schéma zod strict                     | `packages/workflows/src/schema.ts`                                                 |
| Validation sémantique (DAG, `when`)   | `packages/workflows/src/validate.ts`                                               |
| Substitution `${{ }}` sans eval       | `packages/workflows/src/template.ts`                                               |
| Machine à états Run / StepRun         | `packages/workflows/src/state.ts`                                                  |
| Store sqlite (`workflows.sqlite`)     | `packages/workflows/src/store.ts`                                                  |
| Registre des définitions + historique | `packages/workflows/src/registry.ts`                                               |
| Cron + fuseau + `missed`              | `packages/workflows/src/cron.ts` (réutilise `croner`, comme `RhythmScheduler`)     |
| CLI                                   | `packages/cli/src/commands/workflow.ts`                                            |
| Les 6 exemples, tous valides          | `workflows/examples/*.yaml`, chargés par `packages/workflows/src/examples.test.ts` |
| ADR                                   | `docs/adr/0010-workflows.md`                                                       |
| Exploitation                          | `docs/RUNBOOK.md`, section « Workflows (lot 1) »                                   |

La CLI livrée est `aziz workflow validate|list|show|import|enable|disable`. Le
tableau du §4 annonçait aussi `run|runs|cancel|retry` : ces quatre commandes
supposent un moteur, elles appartiennent donc au lot 2.

### Écarts assumés au plan

1. **`fan_out` v1 = un `ask` par élément.** Le §2 dit « répète une sous-étape
   sur une liste ». Répéter une étape _arbitraire_ demande un graphe imbriqué
   qu'aucun des six cas d'usage n'utilise ; v1 déclare donc `for_each`,
   `prompt`, `output_schema?` et `max` (≤ 25, défaut 10), c'est-à-dire un `ask`
   par élément. Étendre plus tard est additif.
2. **`item` est dans la grammaire `${{ }}`.** Le §2 liste `vars`,
   `trigger.event` et `steps.<id>.output`. Un `fan_out` n'avait alors aucun
   moyen de nommer l'élément courant ; `item` (et `item.<chemin>`) est ajouté à
   la grammaire fermée, et à rien d'autre.
3. **`| upper` et `| default('…')` en plus de `| json` / `| lines`.** `default`
   est ce qui rend tenable la règle « valeur absente = erreur » (§3, décision 4) ; `upper` était déjà demandé par le cadrage du lot.
4. **`${{ }}` interdit dans `command.run`.** Le §2 ne le disait pas. La liste
   blanche porte sur le texte écrit : si une substitution pouvait réécrire la
   commande ensuite, le contrôle vérifierait un préfixe pendant que le moteur
   lancerait autre chose. Un argument calculé passe par une étape `ask`.
5. **Liste blanche alignée sur les vraies sous-commandes.** Le §2 cite
   `company task create` ; la commande réelle de ce CLI est `aziz task add`. La
   liste retenue est `aziz cost|status|standup|task list|task add|goal list|project list|alerts list|audit verify|journal verify|memory consolidate`.
6. **`limits.budget_usd` est obligatoire.** L'exemple du §2 le déclare, le plan
   ne dit pas qu'il est requis. Un défaut aurait voulu dire « oublié =
   illimité », ce que la décision 5 du §3 interdit.
7. **`branch` n'est utilisé par aucun exemple.** Le type est supporté par le
   schéma ; les six cas d'usage expriment leurs conditions avec `when` sur
   l'étape concernée, ce qui est la même chose en plus lisible.
8. **`aziz workflow validate <file>` ne connaît pas `$AZIZ_HOME`.** C'est
   volontaire : valider un fichier avant de l'installer doit marcher sur une
   machine où rien n'est encore installé.
9. **`missedRuns` est borné à 1000 occurrences.** Le §6 impose « `catch_up`
   exécute UNE fois » ; la borne évite qu'une machine éteinte un an fasse tenir
   500 000 dates en mémoire pour arriver à cette conclusion.
10. **Le plafond global `budgets.workflows_month_usd` (§6) n'est pas encore
    implémenté** : c'est une vérification que seul le moteur peut faire, donc
    lot 2. Le plafond **par run** (`limits.budget_usd`) est, lui, déjà porté par
    le schéma et cumulé par le store.

### Lot 2 — livré (2026-09-08)

| Élément du lot                                 | Où                                                                                       |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Moteur (décisions pures + ports)               | `packages/workflows/src/engine.ts`                                                       |
| Adaptateurs réels (processus, Company, ledger) | `packages/cli/src/workflows/ports.ts`                                                    |
| Bus d'événements (curseurs persistés)          | `packages/cli/src/workflows/event-bus.ts`                                                |
| Journal HMAC du moteur                         | `packages/cli/src/workflows/journal.ts` → `$AZIZ_HOME/workflow-audit.ndjson`             |
| Câblage + `--no-workflows`                     | `packages/cli/src/workflows/engine.ts`, `packages/cli/src/commands/watch.ts`             |
| État durable du moteur                         | table `engine_state` dans `packages/workflows/src/store.ts`                              |
| `retry` opérateur                              | `WorkflowStore.retryStep` (délibérément hors machine à états)                            |
| CLI `run\|runs\|show-run\|cancel\|retry`       | `packages/cli/src/commands/workflow.ts`                                                  |
| `aziz cost --json`                             | `packages/cli/src/commands/cost.ts` (sortie lisible par une étape `command`)             |
| Routes web (lecture + admin)                   | `packages/web/src/dashboard-server.ts`, contrat dans `packages/web/src/admin-actions.ts` |
| Implémentation des routes                      | `packages/cli/src/admin-actions.ts`                                                      |
| Libellés dashboard                             | `packages/dashboard-ui/src/lib/describe-event.ts`                                        |
| Exemple exécutable de bout en bout             | `workflows/examples/cout-hebdo.yaml`                                                     |
| Preuve réelle (11 tests, aucun mock)           | `packages/cli/src/workflows-e2e.test.ts`                                                 |
| Routes web (6 tests)                           | `packages/web/src/dashboard-server.test.ts`, bloc « workflows (lot 2) »                  |
| ADR / exploitation                             | `docs/adr/0010-workflows.md` §13-21, `docs/RUNBOOK.md` « Workflows (lot 2) »             |

### Écarts assumés au lot 2

11. **`fan_out` part avec `ask`, au lot 3.** Le cadrage demandait « `fan_out`
    limité à des sous-étapes `task`/`command` ». Mais l'écart n°1 du lot 1 a
    défini `fan_out` comme **un `ask` par élément** : il déclare `prompt` et
    `output_schema`, pas `run` ni `title`. Le supporter en lot 2 aurait voulu
    dire étendre le schéma — changer le format avant même d'avoir livré le
    moteur qui l'exécute. Les quatre types livrés sont donc `command`, `task`,
    `wait`, `branch`.
12. **Pas de colonne « étiquette » dans le ledger.** Le cadrage suggérait
    d'étiqueter les dépenses `workflow:<run_id>`. Le coût réel d'un run est
    déjà exactement calculable : l'hôte enregistre `recordSpend(…, taskId)` en
    fin de tour, et le lien run → tâches vit dans `workflows.sqlite`. Une
    colonne de plus aurait été une seconde comptabilité à garder synchrone avec
    la première sans rien savoir de neuf. L'étiquette existe là où un humain la
    lit : la note `workflow:<run_id>/<step_id>` sur la tâche.
13. **Trois des neuf événements ne sont pas câblés**, et c'est documenté plutôt
    que simulé : `pr.ci_failed` n'a aucun émetteur, `mail.received` est un
    événement de `MailPort` qui n'atteint pas le journal de l'agent, et
    `workflow.failed` supposerait que le moteur s'abonne à son propre journal
    (cas d'escalade du lot 3). `pr.merged` est câblé sur
    `task.completed_by_merge`, la seule ligne « une PR a fusionné » qui existe.
14. **`aziz cost` gagne `--json`.** Le premier exemple du plan (§2) écrit
    `run: aziz cost --verify --json` et lit `${{ steps.cout.output.total_usd }}`,
    mais la commande n'avait pas de sortie machine. Ajout additif : même
    ledger, même `--verify`, seulement pas aligné en colonnes.
15. **Les tâches d'un workflow vivent sous un objectif/projet « Workflows ».**
    `Company.createTask` exige un projet ; le plan ne disait pas lequel. Créé
    une fois, réutilisé ensuite, pour que ce travail ait la même ascendance que
    tout le reste.
16. **`aziz workflow run` ne journalise pas.** `workflow-audit.ndjson` a un
    seul écrivain, le superviseur (§3). La commande crée la ligne de run ; le
    superviseur journalise `workflow.run.created` en la ramassant. Ce que le
    dashboard a fait est dans `admin-audit.ndjson`, avec son acteur.
17. **Le plafond global est absent par défaut.** `budgets.workflows_month_usd`
    (§6) est facultatif : absent = pas de plafond global. Ce n'est jamais
    « illimité », `limits.budget_usd` restant obligatoire par run.
18. **Les méthodes workflow d'`AdminActions` sont facultatives.**
    `packages/web` ne dépend pas de `@aziz/workflows` (comme il ne dépend pas
    de `@aziz/memory`) : le contrat est déclaré optionnel et implémenté côté
    CLI. Un dashboard sans implémentation répond 404 plutôt que « aucun
    workflow ».

### Lot 3 — livré (2026-09-08)

| Élément du lot                                                      | Où                                                                                         |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `ask` : question, corrélation, schéma, reprise unique               | `packages/workflows/src/engine.ts`, `packages/workflows/src/output-schema.ts`              |
| Frames hôte `workflow_ask` / `workflow_reply` / `workflow_approval` | `packages/agent-host/src/protocol.ts`, `host-server.ts`, `runtime.ts`                      |
| Outil MCP `workflow_reply`                                          | `packages/agent-host/src/mcp/server-main.ts`                                               |
| Gate d'approbation de flotte, persistant                            | `packages/core/src/workflow-approvals.ts` → `$AZIZ_HOME/workflows-approvals.json`          |
| `approval` (rôle / utilisateur / Slack / mail)                      | `packages/workflows/src/engine.ts`, `packages/cli/src/workflows/ports.ts`                  |
| `notify` (Slack et mail via l'agent)                                | `packages/cli/src/workflows/ports.ts` (frames `slack_reply` / `mail_send`)                 |
| `fan_out` (N `ask`, agrégation `output.items[]`)                    | `packages/workflows/src/engine.ts`, `resolveList` dans `template.ts`                       |
| Client socket du superviseur                                        | `packages/cli/src/workflows/host-client.ts`                                                |
| Événements `mail.received`, `pr.ci_failed`, `workflow.failed`       | `packages/cli/src/workflows/event-bus.ts`                                                  |
| Approbations dans la page Approbations                              | `packages/web/src/dashboard-server.ts` (`GET /api/approvals`, `POST /api/admin/approvals`) |
| Libellés dashboard                                                  | `packages/dashboard-ui/src/lib/describe-event.ts`                                          |
| Exemples exécutables                                                | `workflows/examples/rapport-hebdo.yaml`, `revue-pr-quotidienne.yaml`, `triage-mail.yaml`   |
| Preuve réelle (10 tests, vrai hôte, aucun mock)                     | `packages/cli/src/workflows-lot3-e2e.test.ts`                                              |
| Preuve réelle (approbations web, 4 tests)                           | `packages/web/src/dashboard-server.test.ts`, bloc « approbations de workflow (lot 3) »     |
| Preuve réelle (mail, GreenMail Docker, 2 tests)                     | `packages/agent-host/src/mail/mail-runtime-e2e.test.ts`                                    |
| ADR / exploitation                                                  | `docs/adr/0010-workflows.md` §18-19 et §22-27, `docs/RUNBOOK.md` « Workflows (lot 3) »     |

### Écarts assumés au lot 3

19. **La réponse d'un `ask` voyage par FICHIER, pas par le socket.** Le plan
    (§3) écrivait « `ask` → socket hôte de l'agent (`enqueueSystem` +
    corrélation) », ce qui est vrai pour la QUESTION. Pour la réponse, un
    aller-retour socket aurait voulu dire que le superviseur garde une
    connexion ouverte pendant tout le tour de l'agent, et perde la réponse si
    l'un des deux processus redémarre. L'hôte écrit donc
    `state/workflow-replies/<correlationId>.json` (0600) et le moteur le relit
    à chaque tick. Même choix pour l'issue d'une approbation portée par un
    agent (`state/workflow-approvals/`).
20. **`approval` gagne `via: <agent>`, et `to:` gagne `mail:<adresse>`.** Le
    §2 disait « demande à un humain (dashboard / Slack / mail) » sans dire par
    quel canal ni par qui. Comme le moteur ne possède aucun canal (§3,
    décision 1), joindre un humain sur Slack ou par mail est nécessairement un
    agent : `via` est donc obligatoire pour ces deux cibles, et refusé pour les
    autres. Les deux ajouts sont additifs : aucune définition du lot 1 ne
    cesse d'être valide.
21. **Une réponse hors schéma est redemandée UNE fois, hors échelle
    `retries`.** Le cadrage disait « retry une fois puis `failed` » ; c'est
    implémenté comme un compteur distinct (`ask.schema_retry` dans
    `engine_state`), parce que `retries` existe pour les pannes de transport et
    qu'un modèle qui s'est trompé de forme deux fois ne se corrigera pas à la
    cinquième — chaque tentative étant un tour réellement payé.
22. **`notify` est synchrone, borné par le `timeout` de l'étape.** Un agent en
    `mail.send_policy: ask` tient la frame ouverte jusqu'à l'approbation d'un
    humain ; attendre aurait bloqué le tick, et donc tous les autres runs. Le
    remède est déclaratif (`auto_send_domains`, ou une étape `approval` avant
    le `notify`), pas un moteur qui attend des heures.
23. **`pr.ci_failed` n'a pas de sondeur `gh` dans le superviseur.** Le cadrage
    envisageait un poll borné avec cache. La boucle d'autonomie de l'agent
    sonde déjà les `check runs` de ses propres PR (source `github_ci`) et
    journalise `autonomy.task.enqueued` avec `source: ci_red` : cette ligne EST
    l'événement. Un second sondeur aurait été une seconde source de vérité sur
    la CI, non authentifiée par l'installation de l'agent. Conséquence assumée
    et documentée : l'événement ne se déclenche que pour les agents ayant
    `github_ci`.
24. **`mail.received` était déjà journalisé.** L'écart n°13 du lot 2 le disait
    « non câblé, événement de `MailPort` » ; en réalité `runtime.ts` branche le
    puits d'événements du port sur le journal de l'agent depuis la phase 9. Le
    bus lit cette ligne telle quelle, enveloppe seule.
25. **Les approbations de workflow réutilisent la page Approbations
    existante.** Elles sont projetées dans la même forme, sous l'agent fictif
    `workflows:fleet`, avec l'outil `workflow`. Une vue dédiée (DAG, boutons in
    situ) reste le lot 4.
26. **Le rôle exigé est celui de `to:`, pas celui de la route.**
    `POST /api/admin/approvals` est `operator+` pour tout le monde ; une
    approbation `to: admin` est refusée (403) à un `operator`. Sans cela,
    « un admin doit signer » n'aurait rien voulu dire.

### Lot 4 — livré (2026-09-08)

| Élément du lot                                        | Où                                                                                         |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Contrat des routes (lecture + écriture)               | `packages/web/src/admin-actions.ts`                                                        |
| Routes web                                            | `packages/web/src/dashboard-server.ts` (`routeWorkflows`, `routeAdminWorkflows`)           |
| Implémentation (registre, store, journal, exemples)   | `packages/cli/src/workflows/admin.ts`, câblée dans `packages/cli/src/admin-actions.ts`     |
| Page `#/workflows` (liste, détail, run)               | `packages/dashboard-ui/src/pages/workflows-page.tsx`                                       |
| Liste, « Nouveau », « Importer un exemple »           | `features/workflows/{workflow-list,new-workflow-dialog}.tsx`                               |
| Onglets Définition / YAML / Versions / Runs / Aperçu  | `features/workflows/{workflow-detail,definition-tab,yaml-tab,versions-tab,runs-table}.tsx` |
| DAG SVG maison (statique **et** vivant)               | `features/workflows/dag.tsx`                                                               |
| Détail d'un run, panneau d'étape, approbation in situ | `features/workflows/run-detail.tsx`                                                        |
| Vue d'ensemble + pastille de navigation               | `features/workflows/overview-cards.tsx`, `features/shell/app-shell.tsx`                    |
| Lien « voir le run » depuis les approbations          | `features/approvals/pending-approvals.tsx`                                                 |
| Vocabulaire français                                  | `features/workflows/labels.ts`                                                             |
| Preuve réelle (19 tests, vrai moteur, aucun mock)     | `packages/web/src/dashboard-workflows.test.ts`                                             |
| Preuve réelle (Playwright, vrai dashboard jetable)    | `packages/web/e2e/admin-flows.spec.ts`, bloc « lot 4 « workflows » »                       |
| Preuve réelle (live, lecture seule)                   | `packages/web/e2e/live-smoke.spec.ts`, deux tests dont le non-débordement à 390 px         |
| ADR / exploitation                                    | `docs/adr/0010-workflows.md` §28-33, `docs/RUNBOOK.md` « Workflows (lot 4) »               |

### Écarts assumés au lot 4

27. **Le formulaire guidé est en LECTURE ; l'écriture passe par le YAML.**
    Le §4 demandait « un formulaire guidé (déclencheurs, étapes en liste
    ordonnée avec `needs`) **et** un onglet YAML ». Les deux existent, mais le
    formulaire ne réécrit pas le document : un éditeur structuré qui regénère
    le YAML perd les commentaires et la mise en page — la raison pour laquelle
    le fichier d'un opérateur est encore lisible six mois plus tard. L'onglet
    Définition répond « qu'est-ce que ce workflow fait ? », l'onglet YAML
    répond « comment le changer ? », validé en direct par le moteur lui-même,
    avec les erreurs situées au chemin exact.

28. **`GET /api/workflows/runs` répond une enveloppe, plus un tableau nu.**
    Le lot 2 répondait un tableau ; le §4 du lot 4 demande `truncated`, et un
    bouton « Charger plus » ne peut pas savoir s'il lui reste quelque chose
    sans `total`. La forme est donc `{runs, total, offset, limit, truncated}`.
    Ce n'est pas purement additif : le bundle accepte **les deux** formes
    (`asEnvelope`, déjà en place pour deux autres routes), donc un onglet
    ouvert devant un serveur de lot 2 continue de lister les runs.

29. **Le disjoncteur est déduit, pas stocké.** Le moteur ouvre un circuit en
    désactivant la définition (lot 2, point 5) : sur disque, « disjoncté » et
    « éteint par un humain » sont le même booléen. La liste recalcule la
    condition exacte de `maybeOpenCircuit` — trois runs terminaux consécutifs,
    tous `failed` — plutôt que d'ajouter une colonne à tenir synchrone.

30. **Le journal d'un run est une lecture bornée de la queue du fichier.**
    `workflow-audit.ndjson` grandit pour la vie de l'installation ; la timeline
    lit les 2000 dernières lignes et filtre sur le `run_id`, en disant quand
    elle n'a pas pu remonter assez loin. Un run très ancien peut donc n'avoir
    aucune ligne affichée — et c'est dit, pas caché.

31. **`upcoming` et `examples` sont des mots réservés sous `/api/workflows`.**
    Ils sont appariés avant `<nom>`. Le schéma autoriserait un workflow qui
    porterait un de ces noms ; il serait masqué par la route. L'ordre de
    dispatch est ce qui décide, et il est documenté plutôt que contraint dans
    le schéma — contraindre le schéma aurait fait dépendre `@aziz/workflows`
    d'un détail de routage HTTP.

32. **La sortie d'une étape est servie, bornée à 20 Ko.** Le contrat du lot 2
    disait « jamais le texte d'une étape ». La sortie **structurée** d'un `ask`
    est exactement ce pour quoi `output_schema` existe, et la première chose
    qu'un opérateur ouvre un run pour lire ; elle est donc servie, fencée et
    bornée. Le prompt, lui, ne l'est toujours pas : il reste dans le journal de
    l'agent, sous le gate de l'agent.

## 9. Bilan des quatre lots

| Lot | Ce qui a été livré                                                                                                     | Preuve                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 1   | `@aziz/workflows` pur : schéma, validation, DAG, substitution, machine à états, sqlite, registre, cron ; CLI           | `validate` sur les 7 exemples ; suites unitaires du paquet          |
| 2   | Le moteur dans `aziz watch` : cron + fuseau + `missed`, `command`/`task`/`wait`/`branch`, reprise, budget, disjoncteur | `workflows-e2e.test.ts` (11 tests, vrai moteur, vrais processus)    |
| 3   | `ask`, `approval`, `notify`, `fan_out`, bus d'événements, gate de flotte persistant                                    | `workflows-lot3-e2e.test.ts` (10 tests, vrai hôte)                  |
| 4   | La page Workflows : liste, éditeur validé, versions, DAG statique et vivant, approbation in situ, rôles, audit         | `dashboard-workflows.test.ts` (19 tests) + Playwright `admin-flows` |

Ce que le plan promettait au §5 pour le lot 4 — « création et suivi d'un
workflow sans toucher au terminal » — est tenu : la suite Playwright importe un
exemple, l'édite (erreur affichée, puis version valide), l'enregistre, consulte
le diff de la version précédente, le lance, ouvre le run, lit son graphe et
l'annule, sans qu'une seule commande soit tapée.

Trois choses restent hors périmètre, et le sont volontairement : les boucles et
les sous-workflows (§7), un `fan_out` sur une étape arbitraire (écart n°1), et
le sondeur `gh` de `pr.ci_failed` (écart n°23). Aucune n'est bloquée par ce qui
a été construit ; toutes seraient additives.
