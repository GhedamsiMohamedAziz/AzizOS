# ADR-0010 — Workflows : une définition déclarative, un moteur dans le superviseur, aucun code utilisateur

## Statut

Accepté, **clos** : les quatre lots de `docs/plans/workflows-cron.md` sont livrés. Étend la phase 3 (Company OS, rythme cron) et la phase 8 (superviseur `watch`) ; ne remplace aucun ADR.

Ce que couvre le **lot 1** : le paquet pur `@aziz/workflows` (schéma, validation sémantique, substitution, machine à états, base sqlite des runs, registre des définitions, arithmétique cron) et la surface CLI de lecture (`aziz workflow validate|list|show|import|enable|disable`).

Ce que couvre le **lot 4** (sections 28 à 33) : la page Workflows du dashboard — liste, éditeur YAML validé en direct, historique versionné avec diff et restauration, DAG statique et DAG vivant, approbation in situ, rôles et audit, plus les deux cartes de la Vue d'ensemble.

Ce que couvre le lot **« Prompt → Workflow »** (sections 34 et 35) : « Décrire un workflow » — une phrase en français rédigée en définition YAML par un **vrai agent de la flotte**, montrée pour relecture (YAML, DAG, explication, questions ouvertes), puis enregistrée sur un clic d'admin ; route `POST /api/admin/workflows/draft`, commande `aziz workflow draft`.

Ce que couvre le **lot 2** (section « Lot 2 » en fin d'ADR) : le moteur lui-même, dans `aziz watch` — cron avec fuseau et politique `missed`, étapes `command`/`task`/`wait`/`branch`, bus d'événements, reprise après redémarrage, budget réel par run et plafond mensuel global, disjoncteur, journal `workflow-audit.ndjson`, CLI `run|runs|show-run|cancel|retry` et routes web en lecture seule + `/api/admin/workflows/*`.

## Contexte

AZIZ savait déjà faire trois choses dans le temps, toutes bornées à **un** agent : `rhythm.schedule` (un texte enfilé à une heure donnée), `memory.nightly_retro` (un cas particulier codé en dur) et les playbooks (une méthode pour **une** tâche). Aucune des trois ne coordonne plusieurs agents, ne garde d'état, ne porte un coût, ni ne se reprend après un redémarrage.

Ce qui manquait est la couche au-dessus : une chaîne d'étapes réparties entre plusieurs agents **et des humains**, déclenchée par un horaire ou un événement, avec un état persistant, un historique, un coût et les mêmes garde-fous que le reste du produit.

Le risque évident de cette couche est qu'elle devienne un moteur générique (Airflow, n8n) : plugins, code utilisateur, connecteurs privilégiés. Ce serait exactement le contraire de la valeur du produit, où chaque action passe par un agent gouverné — sa politique, ses approbations, son budget, son audit.

## Décisions

### 1. Le moteur vit dans le superviseur, pas dans les hôtes

Un workflow traverse plusieurs agents ; le superviseur (`aziz watch`) est déjà le processus de flotte, déjà sous launchd/systemd, déjà l'unique écrivain de son journal. Les hôtes restent des exécutants qui **ne connaissent pas** les workflows : ils reçoivent des tâches et des messages comme aujourd'hui. Mettre le moteur dans un hôte reviendrait à donner à un agent le droit d'ordonner du travail à ses collègues sans passer par la Company.

Conséquence pour le lot 1 : `@aziz/workflows` est **pur**. Aucun `spawn`, aucune socket, aucun timer. Tout ce qui bouge est du lot 2.

### 2. Aucun code exécutable dans les définitions

`${{ … }}` n'est pas un langage : c'est une grammaire fermée de chemins (`vars.x`, `trigger.event.x`, `steps.<id>.output.<chemin>`, `item`) et quatre filtres (`json`, `lines`, `upper`, `default('…')`). `when` est une comparaison simple (`==`, `!=`, `contains`, `empty`, `not empty`). Il n'y a ni `eval`, ni `new Function`, ni moteur de template.

Les segments `__proto__`, `constructor` et `prototype` sont **refusés à l'analyse**, avant toute résolution : c'est ce qui fait que `${{ constructor.constructor('…')() }}` ne parse même pas. La résolution ne lit que des propriétés **propres** d'objets ordinaires et des éléments de tableau.

Ce qui dépasse cette grammaire devient une étape `ask`, où c'est l'agent qui décide, sous sa politique.

### 3. Une valeur absente est une erreur, pas une chaîne vide

`${{ steps.cout.output.total_usd }}` sur une étape qui n'a rien produit **lève**. Un rapport envoyé à un humain avec un blanc à la place du total est pire qu'un run qui échoue bruyamment. Le seul échappatoire est `| default('…')`, qui est une déclaration explicite que le vide est acceptable ici.

De même, une valeur non textuelle doit être écrite `| json` ou `| lines` : personne n'interpole `[object Object]` par accident.

Exception assumée : dans `when`, une valeur absente vaut la chaîne vide. C'est tout l'intérêt de `empty` / `not empty` — « l'étape précédente a-t-elle produit quelque chose ? » doit être posable sans que la question échoue.

### 4. Le graphe est un DAG, et toute référence doit être à un **ancêtre**

Les identifiants sont uniques, chaque `needs` désigne une étape existante, et il n'y a pas de cycle (plan §6 : les boucles sont interdites, pas bornées). Un ordre topologique est calculé à la validation et affiché par `aziz workflow validate`.

Plus fort : `steps.x.output` dans l'étape `y` n'est légal que si `x` est atteignable depuis `y` par `needs`. Sinon les deux étapes sont concurrentes, et la référence est une course qui résoudrait « rien » certains jours et une valeur d'autres jours. Le message d'erreur est explicite : « référence à une étape non atteinte ».

### 5. `when` faux ⇒ `skipped`, et un `skipped` **satisfait** ses dépendants

L'alternative — traiter `skipped` comme non satisfait, donc sauter toute la queue du graphe — rend impossible le motif le plus courant des exemples du plan : déclarer en ligne une étape **optionnelle** (poster un message Slack, ouvrir une tâche `fix-ci`) sans amputer le run derrière elle. Une étape qui ne doit pas tourner quand la précédente a été sautée le dit avec son propre `when`, ce qui est explicite et local.

Un `failed` ne satisfait ses dépendants que si l'étape déclarait `on_failure: continue`. Avec `on_failure: fail` (le défaut), le run échoue et tout ce qui restait est annulé.

### 6. Le coût est un budget, pas une estimation

`limits.budget_usd` **n'a pas de défaut** : une définition qui l'oublie est refusée. « Oublié » ne doit pas vouloir dire « illimité ». Le coût est cumulé sur l'étape **et** sur le run dans la même transaction sqlite, précisément parce que c'est le total du run qui sera comparé au plafond avant chaque étape (lot 2). Dépassement ⇒ run `blocked` + alerte, jamais « on finit quand même ».

`blocked` est terminal : reprendre veut dire qu'un humain relève le plafond et relance, ce qui est une décision, pas une nouvelle tentative.

### 7. `command` : liste blanche fermée, et **aucune substitution**

Une étape `command` ne peut lancer qu'un préfixe de `COMMAND_ALLOWLIST` (`aziz cost`, `aziz status`, `aziz standup`, `aziz task list|add`, `aziz goal list`, `aziz project list`, `aziz alerts list`, `aziz audit verify`, `aziz journal verify`, `aziz memory consolidate`), et la chaîne doit commencer par `aziz `. Les deux contrôles ne font pas double emploi : le second rend vraie, à la lecture du texte, l'affirmation « le moteur ne lance jamais que notre propre binaire ».

`${{ … }}` est **interdit** dans `run`. La liste blanche porte sur le texte écrit ; si une substitution pouvait réécrire la commande ensuite, le contrôle vérifierait un préfixe pendant que le moteur lancerait autre chose. Un argument calculé passe par une étape `ask`.

### 8. Idempotence : une clé par `run_id/step_id/attempt`

Chaque tentative d'étape réserve une clé de déduplication, écrite **une seule fois** (`INSERT OR IGNORE`) et relue telle quelle ensuite. C'est ce qui rend « ré-enfiler le même message système » inoffensif côté agent après un redémarrage, au lieu d'une tâche en double.

Au démarrage, `resumeAfterRestart()` remet en `ready` toute étape `running` dont le propriétaire n'est plus vivant, et **rapporte** ce qu'elle a réparé pour que l'appelant le journalise : un état incohérent se découvre au redémarrage, pas six heures plus tard par une étape qui ne finit jamais.

### 9. Concurrence : `queue` par défaut, `skip` explicite

`limits.concurrency` (1 à 5, défaut 1) borne les runs actifs d'un même workflow. À saturation, `on_concurrent: queue` (défaut) crée le run en `queued` ; `skip` **refuse explicitement**, en le disant, pour que l'appelant journalise un vrai « sauté, N déjà en cours » plutôt qu'un silence.

### 10. Un workflow ne peut pas s'abonner à son propre échec

`workflow.failed` sans filtre `workflow` correspond à tous les workflows, celui-ci compris : l'absence de filtre est donc exactement aussi auto-référentielle que le filtre explicite sur son propre nom. Les deux sont refusés à la validation.

### 11. Cron : le parseur existant, pas un de plus

`croner` (déjà épinglé, déjà utilisé par `RhythmScheduler`) évalue les expressions. Un opérateur qui a appris `'0 17 * * 5'` pour un rythme ne doit pas apprendre un second dialecte, et un second parseur serait une seconde chose à garder juste à travers les changements d'heure.

Le fuseau est **par workflow**, obligatoire, validé par `Intl.DateTimeFormat` : jamais d'UTC implicite. Un cron est une heure de **pendule** : la nuit du passage à l'heure d'hiver, `0 * * * *` déclenche 24 fois pour 25 heures réelles (02:00 revient deux fois et ne tire qu'une fois). C'est ce qu'on veut d'un rapport quotidien, et c'est testé sur `Europe/Paris` (changement d'heure) contre `Africa/Tunis` (aucun).

`missedRuns` est borné à 1000 occurrences : une machine éteinte un an ne doit pas faire tenir 500 000 dates en mémoire pour décider qu'on rattrapera **une** fois (plan §6).

### 12. Les définitions vivent dans `$AZIZ_HOME/workflows/`, versionnées

Le nom du fichier **est** le nom du workflow. Toute écriture passe par `saveDefinition`, qui valide d'abord, archive la version précédente dans `.history/<nom>/<instant>.yaml` (50 au plus), écrit dans un fichier temporaire puis renomme — un crash en cours d'écriture laisse la définition précédente intacte, pas un demi-fichier que le moteur refuserait à 08:00.

`enable`/`disable` **édite le document** (comme `withClaudeConfigDir` dans `packages/core/src/schema.ts`) au lieu de le régénérer : les commentaires d'un opérateur sont la raison pour laquelle son YAML est encore lisible six mois plus tard.

Les six exemples du plan vivent dans le dépôt (`workflows/examples/`), importables en une commande, et une suite de tests les charge et les valide tous — un exemple qui dérive casse la CI, pas le premier import d'un opérateur.

## Lot 2 — le moteur

### 13. Le moteur est instancié par `aziz watch`, et il est le seul écrivain de son journal

`WorkflowEngine` (`packages/workflows/src/engine.ts`) est **pur au sens des effets** : il décide (quel cron est dû, quelle étape est prête, si le budget autorise encore, si le run a expiré, si le disjoncteur doit s'ouvrir) et délègue **tout** effet à `WorkflowEnginePorts`, dont l'unique implémentation vit dans `packages/cli/src/workflows/`. C'est ce qui permet de l'exercer contre un vrai sqlite, un vrai registre sur disque et de vrais processus, sans jamais écrire un faux port.

Il démarre avec le superviseur, s'arrête avec lui (`stop()` attend le tick en vol ; les timers sont `unref`), et s'éteint tout seul quand `$AZIZ_HOME/workflows/` n'existe pas. `--no-workflows` le coupe explicitement.

`workflow-audit.ndjson` est chaîné et signé HMAC comme `watch-audit.ndjson`, avec **un seul écrivain**. Conséquence directe : `aziz workflow run` **ne journalise pas** — il crée une ligne de run que le superviseur ramasse au tick suivant, et c'est le superviseur qui journalise `workflow.run.created`. Ce que le dashboard a fait est dans `admin-audit.ndjson`, avec son acteur, ce qui est le registre dont un opérateur a réellement besoin.

### 14. Le tick, et pourquoi 30 s au plus

Un tick vaut l'intervalle du superviseur, **ou 30 s si celui-ci est plus long**. Sans ce plafond, un superviseur configuré à cinq minutes ferait durer un `wait: 30s` cinq minutes — l'unité déclarée dans le YAML deviendrait un mensonge.

Le cron est évalué par différence : `missedRuns(expression, fuseau, last_seen, maintenant)`, où `last_seen` est **persisté** (`engine_state` dans `workflows.sqlite`). Le même calcul sert au tick normal (une occurrence) et à la reprise après un arrêt (N occurrences). Un déclencheur jamais vu enregistre « maintenant » et ne produit rien : un workflow installé à 09:00 ne doit pas tirer pour toutes les occurrences depuis l'epoch.

Plusieurs occurrences dans un même tick ⇒ **un seul run**. L'intérêt d'un horaire est « c'est arrivé », pas « c'est arrivé quatre fois parce que le superviseur était occupé ».

### 15. Le budget est lu dans le **ledger**, avant chaque dispatch

Le coût réel d'un run est la somme des dépenses que ses tâches Company ont causées — exactement ce que l'hôte enregistre déjà en fin de tour via `Company.recordSpend(…, taskId)`. Le lien run → tâches vit dans `workflows.sqlite` (la sortie de l'étape `task` porte son `taskId`), et la tâche elle-même porte la note `workflow:<run_id>/<step_id>`.

**Écart assumé au cadrage du lot** : aucune colonne « étiquette » n'a été ajoutée au ledger. Une colonne de plus aurait été une seconde comptabilité à garder synchrone avec la première, et elle n'aurait rien su que le `task_id` déjà présent ne dise. L'étiquette existe donc là où un humain la lit (la note de la tâche), et le rattachement au run est porté par la base des runs.

Dépassement ⇒ run `blocked` (terminal), `workflow.budget.blocked` au journal, alerte `warning`. Le plafond mensuel global `budgets.workflows_month_usd` (`config.json`) est vérifié de la même façon ; **absent = pas de plafond global**, ce qui n'est jamais « illimité » puisque `limits.budget_usd` reste obligatoire par run.

### 16. Le chrono du `timeout` est suspendu quand l'agent l'est

`limits.timeout` compte le temps écoulé **moins** le temps passé à attendre un agent `suspended` pour limite d'abonnement (`state/suspended.json`). Un abonnement qui se réinitialise à 14:00 ne doit pas consommer un délai de deux heures. La suspension est échantillonnée à chaque tick : l'erreur est bornée par un tick (30 s), ce qui n'est rien face à un délai exprimé en heures, et cela évite une seconde source de vérité sur l'instant exact où une suspension a commencé.

### 17. Le disjoncteur écrit sur le disque

Trois runs `failed` consécutifs d'un même workflow ⇒ `enabled: false` **dans le fichier de définition** (via `setEnabled`, qui préserve les commentaires), alerte `critical` `workflow.circuit_open`. Un disjoncteur qui ne vivrait qu'en mémoire se refermerait à chaque redémarrage de launchd, c'est-à-dire exactement la boucle qu'il existe pour arrêter.

### 18. Les huit types d'étapes sont exécutés (lot 3)

Le lot 2 en exécutait quatre (`command`, `task`, `wait`, `branch`) et refusait les autres avec un `workflow.step.unsupported` explicite. Le lot 3 livre les quatre restants — `ask`, `approval`, `notify`, `fan_out` — sans changer une ligne des définitions écrites entretemps : c'était l'objectif de ce refus à l'exécution plutôt qu'à la validation. `workflow.step.unsupported` reste dans le code, mais plus aucun type déclarable ne l'atteint.

### 19. Le bus d'événements ne fabrique rien

`WorkflowEventBus` relit **en lecture seule** les journaux que le superviseur lit déjà, avec un curseur `seq` par journal persisté dans `workflows.sqlite`. Les neuf événements v1 sont désormais tous câblés sur une ligne qui existe réellement sur disque :

| Événement                    | Ligne journalisée                                                      |
| ---------------------------- | ---------------------------------------------------------------------- |
| `host.stopped`               | `audit.ndjson` de l'agent, `host.stopped`                              |
| `budget.threshold`           | `audit.ndjson` de l'agent, `budget.threshold`                          |
| `pr.merged`                  | `audit.ndjson` de l'agent, `task.completed_by_merge`                   |
| `task.done` / `task.blocked` | `company-audit.ndjson`, `company.task.status`                          |
| `alert.critical`             | `alerts.ndjson`, `alert.emitted` (`severity: critical`)                |
| `mail.received`              | `audit.ndjson` de l'agent, `mail.received` (enveloppe seule)           |
| `pr.ci_failed`               | `audit.ndjson` de l'agent, `autonomy.task.enqueued` (`source: ci_red`) |
| `workflow.failed`            | `workflow-audit.ndjson`, `workflow.run.failed`                         |

Trois précisions sur les ajouts du lot 3 :

- **`mail.received` était déjà journalisé.** Le lot 2 l'avait classé « non câblé » en le prenant pour un événement interne à `MailPort` ; en réalité `runtime.ts` branche le puits d'événements du port sur le journal de l'agent, et la ligne y est depuis la phase 9 — expéditeur, sujet, `messageId`, jamais de corps.
- **`pr.ci_failed` n'a pas de sondeur dédié, et c'est délibéré.** Interroger GitHub depuis le superviseur aurait été une seconde source de vérité sur la CI, non authentifiée par l'installation de l'agent et cadencée par une horloge que personne ne contrôle. La boucle d'autonomie de l'agent sonde déjà les `check runs` de ses propres PR (`autonomy.ts`, source `github_ci`) et journalise le résultat : cette ligne **est** l'événement. Conséquence assumée : il ne se déclenche que pour les agents dont `autonomy.sources` contient `github_ci`.
- **`workflow.failed` est le journal du moteur relu par le moteur.** C'est sûr parce que l'auto-abonnement est refusé deux fois : `validate.ts` refuse une définition qui s'abonne à son propre échec sans filtre `workflow` désignant un autre workflow, et `engine.ts` refuse à l'exécution un `workflow.failed` dont la charge nomme le workflow lui-même — la seconde barrière couvre un filtre édité après coup.

Au tout premier démarrage sur un `$AZIZ_HOME`, les curseurs sont posés **à la fin** de chaque journal : un workflow installé aujourd'hui ne doit pas tirer une fois par PR fusionnée depuis mars.

### 20. `retry` n'est pas une transition de la machine à états

`failed` est terminal dans `state.ts`, et doit le rester : la machine automatique ne doit jamais pouvoir ressusciter un run toute seule. `aziz workflow retry` (et son bouton dashboard) est un acte **humain**, implémenté par `WorkflowStore.retryStep` : nouvelle tentative (donc nouvelle clé d'idempotence, donc une nouvelle tâche Company et non une seconde écriture sur l'ancienne), étapes annulées remises en `pending`, run repassé en `running`.

### 21. Rôles des routes web

Lecture (`GET /api/workflows`, `/api/workflows/runs`, `/api/workflows/runs/<id>`) : `viewer+`, et ne servent que des ids, statuts, coûts et durées — jamais le texte d'une étape, la même ligne que celle du journal. `run`/`cancel`/`retry` : `operator+`. `enable`/`disable` : `admin`, parce que ce sont les deux seules qui changent ce que la flotte fait **sans que personne ne demande**, toutes les nuits.

**Précision du 2026-09-09 (modèle de menaces M17 et H2).** Le paragraphe ci-dessus décrivait l'intention, pas le code : `GET /api/workflows/<name>` servait `{yaml, path, hash}` — donc les prompts, les adresses de `notify`, les ids de canaux et les cibles d'approbation — à un `viewer`, et ses variantes `/history` faisaient de même. Décision retenue, et c'est elle qui fait foi désormais :

- `GET /api/workflows/<name>` pour un **`viewer`** rend un **résumé** : nom, hash, validité, nombre de versions, description, version, `enabled`, fuseau, budget, déclencheurs, et le DAG réduit à `{id, type, agent, needs}`. Ni `yaml`, ni `path`, ni le `summary` d'une étape, ni `vars`.
- La **source** (`yaml`), l'historique (`/history/<instant>`) et le diff exigent **`operator+`** — et non `admin` : un `operator` peut déjà _déclencher_ le workflow, lui refuser la lecture de ce qu'il déclenche protégerait un secret qu'il peut de toute façon faire exécuter. L'écriture d'une définition reste `admin` (`ADMIN_ONLY_PATHS`), inchangée.
- Le `<name>` est validé au bord de la route (`^[a-z][a-z0-9-]{0,63}$`) **et** dans `registry.ts` (`resolve(chemin)` doit commencer par `resolve(dossier) + sep`) : un nom traversant répond `400`, il n'atteint plus le système de fichiers.

`packages/web` ne dépend pas de `@aziz/workflows` : les méthodes workflow d'`AdminActions` sont **facultatives**, exactement comme la mémoire passe déjà par l'implémentation injectée. Un dashboard construit sans elle répond 404 plutôt que de prétendre qu'il n'y a pas de workflows.

### 22. `ask` : la réponse voyage par **fichier**, la question par le socket

Une étape `ask` enfile un message système chez l'agent (`workflow_ask` → `AgentRuntime.enqueueSystem`, avec l'identifiant de corrélation comme `dedupeKey`) et l'agent répond par un nouvel outil MCP, `mcp__aziz__workflow_reply`. L'hôte écrit alors la réponse dans `state/workflow-replies/<correlationId>.json` (0600, dans son répertoire d'état déjà en 0700), journalise `workflow.reply { correlationId, ok, size }` — **jamais le contenu** — et le moteur relit ce fichier à chaque tick.

Pourquoi un fichier et pas une réponse sur le socket : la réponse arrive légitimement plusieurs minutes plus tard, après un tour d'agent complet. Une réponse sur le socket aurait voulu dire que le superviseur garde une connexion ouverte pendant tout le tour, et **perde la réponse** si l'un des deux processus redémarre. Un fichier écrit une fois est encore là après les deux redémarrages. Même raisonnement pour l'issue d'une approbation portée par un agent (`state/workflow-approvals/`).

La forme de l'identifiant de corrélation est contrainte **sur le transport** (`host-server.ts` : `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, jamais `..`), parce qu'il devient un nom de fichier et que `workflow_reply` est un outil exposé au modèle.

`workflow_ask` et `workflow_approval` viennent du superviseur, pas d'un modèle : ils s'authentifient comme `aziz approvals`, avec le jeton de session de `state/host.token` — pouvoir le lire, c'est déjà être l'opérateur local.

### 23. Une réponse hors schéma est **redemandée une fois**, jamais trois

`output_schema` est validé par `output-schema.ts` : vingt lignes de `typeof` sur le sous-ensemble que le schéma autorise (objet, chaînes/nombres/booléens/tableaux de chaînes). Les clés en trop passent ; les manquements sont **des phrases françaises**, et ces phrases sont réinjectées dans la question suivante — c'est tout le mécanisme par lequel la seconde tentative fait mieux que la première.

Une seule reprise, et elle n'emprunte pas l'échelle `retries` de l'étape : `retries` existe pour les pannes de transport, alors qu'un modèle qui s'est trompé de forme deux fois ne se corrigera pas à la cinquième — et chaque tentative est un tour réellement payé.

### 24. `approval` : un gate de flotte **persistant**, et un agent qui ne fait que porter

Les demandes vivent dans `$AZIZ_HOME/workflows-approvals.json` (`@aziz/core`), écrit atomiquement en 0600. Ce fichier est **la** source de vérité de la décision, et il est dans `@aziz/core` parce que trois paquets le lisent : les adaptateurs du moteur (`packages/cli`), le dashboard (`packages/web`, qui ne dépend délibérément pas de `@aziz/workflows`) et la CLI.

- `to: admin` / `operator` → visible dans `GET /api/approvals` sous l'agent fictif `workflows:fleet`, résolu par `POST /api/admin/approvals`. Le rôle exigé est **celui de la cible** : une approbation `to: admin` est refusée (403) à un `operator`, alors que la route elle-même n'exige qu'`operator`.
- `to: user:<id>` → seul cet utilisateur peut décider, quel que soit son rôle.
- `to: slack:<Uxxxx>` / `to: mail:<adresse>` → l'étape doit déclarer `via: <agent>` (nouveau champ, additif). Le moteur envoie une frame `workflow_approval` à l'hôte de cet agent, qui ouvre une demande dans son **`HostApprovalGate` habituel** : mêmes boutons Block Kit, même repli en DM, même repli par mail. La frame revient dès que l'humain a été **prévenu** ; l'issue est écrite dans un fichier que le superviseur relit.

Le moteur ne possède aucun canal (plan §3) : joindre un humain sur Slack ou par mail, c'est toujours un agent qui parle sous sa politique, son quota et son gate.

Si l'hôte porteur est arrêté, rien n'est perdu : la demande de flotte tient, elle reste décidable depuis le dashboard, et le tick suivant retente le portage. Si personne ne répond avant `expire`, **le moteur** (qui seul connaît ce délai) écrit l'expiration et applique `on_expire`. `on_expire: continue` fait **réussir** l'étape avec `approved: false`, pas la sauter : une étape sautée ne laisse aucune sortie, et une étape suivante doit pouvoir écrire `when: steps.validation.output.approved == 'false'`.

### 25. `notify` passe par les frames existantes de l'agent

`notify` n'ouvre aucun canal : c'est la frame `slack_reply` et/ou `mail_send` de l'agent nommé, envoyée sur son socket. Donc `send_policy`, `auto_send_domains`, le quota quotidien de 50 mails, la lint de voix et `stripSelfNamePrefix` s'appliquent tels quels, sans une ligne de code en plus.

**Écart assumé** : l'envoi est **synchrone** dans le tick, borné par le `timeout` de l'étape (2 min par défaut, {@link NOTIFY_DEFAULT_TIMEOUT_MS}). Un agent dont `mail.send_policy` vaut `ask` tient la frame ouverte jusqu'à ce qu'un humain approuve : un `notify` par mail chez un tel agent échouera donc si personne ne répond dans le délai de l'étape. Le remède est déclaratif — `auto_send_domains` pour le destinataire, ou une étape `approval` explicite avant le `notify`, ce que fait `rapport-hebdo.yaml` — et non un moteur qui attendrait des heures en bloquant tous les autres runs.

### 26. `fan_out` = N `ask` en parallèle, agrégés

`for_each` doit être **exactement** une expression `${{ … }}` désignant une liste (`resolveList`), sans préfixe, sans suffixe et sans filtre : c'est ce qui rend « sur quoi est-ce que j'itère ? » lisible dans la définition. Les N questions partent au même tick (N ≤ `max` ≤ 25), l'étape passe en `waiting`, et chaque tick relit les réponses. La sortie agrégée est `steps.<id>.output.items[]`, chaque élément portant `{ index, item, output }` — ou `{ index, item, error }` quand la réponse ne respecte pas le schéma. Un élément en échec fait échouer l'étape, sauf `on_failure: continue`. Une liste vide **réussit** : « aucune PR à relire ce matin » n'est pas une panne.

### 27. Le statut du run dit ce qu'il attend

`settle` choisit le statut d'attente le plus **spécifique** que les lignes justifient : `waiting_approval` dès qu'une approbation est en cours (même si un `ask` l'est aussi), sinon `waiting_agent` pour `task`/`ask`/`fan_out`, sinon `waiting_event`. « Quelqu'un doit cliquer » est ce qu'un opérateur a besoin de voir en premier.

Le délai propre d'une étape en attente (`timeout` de l'étape) est décompté **moins** la suspension pour limite d'abonnement accumulée depuis son démarrage, exactement comme le délai global du run (§16).

### 28. La page Workflows sert le YAML, l'audit ne garde que son empreinte

Un `admin` qui peut éditer une définition peut évidemment la lire : `GET
/api/workflows/<nom>` sert le fichier tel quel, sinon l'éditeur n'existe pas.
Mais `admin-audit.ndjson` est lisible par quiconque peut lire l'audit, et une
définition porte des prompts, des adresses mail et des identifiants de canaux.
La ligne écrite est donc `admin.workflow.save {agent: <nom>, version, hash}` —
le SHA-256 des octets écrits, qui répond à « est-ce la version que j'ai
relue ? » sans en reproduire une ligne.

`restore` a sa **propre** action (`admin.workflow.restore`) plutôt que d'être
un `save` de plus : « l'opérateur est revenu à la version de mardi » est un
fait différent de « l'opérateur a modifié la définition », et une revue
d'incident cherche le premier.

### 29. La validation de l'éditeur est **celle du moteur**, pas une copie

Le champ YAML appelle `POST /api/admin/workflows/validate` (débouncé à 500 ms),
qui appelle `parseWorkflowDefinition` — exactement la fonction que le registre
appelle au chargement. Une seconde implémentation côté navigateur aurait
dérivé, et une définition que l'éditeur aurait déclarée valide aurait échoué à
17 h dans le superviseur. Le prix est une requête par demi-seconde de frappe
sur une socket locale ; le bénéfice est qu'il n'existe qu'**une** définition de
« valide » dans ce produit.

`validate` et `dry-run` n'écrivent rien et restent `operator`. Ce qui **change
une définition** — `save`, `import-example`, `restore` — rejoint `enable` et
`disable` dans `ADMIN_ONLY_PATHS` : ce sont les décisions permanentes sur ce
que la flotte fait sans que personne ne demande.

Le nom déclaré dans le YAML est vérifié contre celui de la requête. Le registre
choisit le fichier d'après le **document** ; sans cette vérification, un
enregistrement envoyé sur `demo` portant `name: autre` aurait écrit un
**second** workflow en laissant le premier intact — un renommage par accident.

### 30. Un formulaire guidé en **lecture**, un éditeur YAML en écriture

Le plan (§4) demandait « un formulaire guidé **et** un onglet YAML ». Écart
assumé : le formulaire ne réécrit pas le YAML. Un éditeur structuré qui
regénère le document perd les commentaires et la mise en page — la raison pour
laquelle le fichier d'un opérateur est encore lisible six mois plus tard — ou
demande un éditeur aller-retour pour chaque construction du schéma. L'onglet
Définition répond donc « qu'est-ce que ce workflow fait ? » en français
(déclencheurs, limites, étapes dans l'ordre topologique, résumé par étape), et
l'onglet YAML répond « comment le changer ? », validé en direct, avec les
erreurs situées.

Le résumé d'une étape ne reproduit pas son texte : une `command` montre sa
commande (elle vient d'une liste fermée, et c'est la ligne qu'un opérateur
vérifie avant d'activer), une `task` montre son titre, un `ask` montre l'agent
et les clés de son `output_schema` — jamais le prompt. Le prompt reste dans le
journal de l'agent, sous le gate de l'agent.

### 31. Le DAG est **du SVG écrit à la main**, et c'est le même des deux côtés

Aucune bibliothèque de graphes : `stack.lock.json` épingle toute la surface de
dépendances de ce produit, et un DAG de workflow est une poignée de nœuds
disposés en colonnes topologiques. La mise en page tient en quarante lignes
(nivellement par **plus long** chemin — une étape qui attend `a` (niveau 0) et
`b` (niveau 3) s'exécute après les deux, la placer au niveau 1 dessinerait une
flèche à l'envers), les arêtes sont des courbes de Bézier, les couleurs sont
des jetons du thème. Une bibliothèque aurait apporté un mégaoctet de bundle, un
arbre transitif à auditer et un second système de styles à tenir aligné avec le
thème clair/sombre, pour un zoom et une minimap que personne n'a demandés sur
huit boîtes.

Le **même** composant dessine la définition (sans statut) et le run (coloré par
statut). Deux composants auraient dérivé au premier type d'étape ajouté, et un
opérateur comparant « ce que ça fait » à « ce que ça a fait » aurait comparé
deux images différentes.

Le graphe d'un run prend ses **nœuds** dans `step_runs` (ce que ce run a
réellement fait) et ses **arêtes** dans la définition actuelle (la seule qui
déclare `needs`). Quand la version du run diffère de celle du fichier, le
bandeau « définition modifiée depuis (vN) » le dit : dessiner un graphe d'après
une définition que ce run n'a jamais exécutée sans le signaler serait un
mensonge silencieux.

### 32. Le rafraîchissement s'arrête quand il n'y a plus rien à voir

Un run non terminal est relu toutes les 5 s — c'est la seule surface du
dashboard où un humain attend qu'une couleur change pendant qu'il regarde, et
les 10 s habituelles s'y lisent comme une page figée. Dès que le statut devient
terminal, le timer s'arrête : un run fini laissé ouvert sur un écran n'est pas
une requête toutes les cinq secondes pour toujours.

`/api/workflows/runs` répond désormais une enveloppe `{runs, total, offset,
limit, truncated}` là où le lot 2 répondait un tableau nu : sans `total` ni
`truncated`, un bouton « Charger plus » ne peut pas savoir s'il lui reste
quelque chose à charger. Le bundle accepte les deux formes (`asEnvelope`, déjà
en place pour deux autres routes), donc un onglet ouvert devant un serveur de
lot 2 continue de lister les runs.

### 33. Le disjoncteur est **déduit**, pas stocké

Le moteur ouvre un circuit en **désactivant** la définition (§20) : sur disque,
un workflow disjoncté et un workflow qu'un humain a éteint sont le même
booléen. Ce qui les distingue est la raison, et cette raison est exactement la
condition sur laquelle `maybeOpenCircuit` agit — trois runs terminaux
consécutifs, tous `failed`. La liste la recalcule et affiche « disjoncté »
plutôt que « désactivé » ; une définition simplement éteinte n'est jamais
signalée comme une panne.

Ajouter une colonne « désactivé par le disjoncteur » aurait été une seconde
comptabilité à garder synchrone avec la première, sans rien savoir de neuf.

## Lot « Prompt → Workflow »

### 34. La rédaction est un **tour d'agent**, pas un appel de modèle

Le produit n'a qu'une seule façon de faire écrire du texte par un modèle : un
agent, avec son abonnement Claude Code, sa politique, son budget et son audit.
« Décrire un workflow » ne fait pas exception. La demande part sur la trame
`workflow_ask` de l'hôte de l'agent — la même que celle d'une étape `ask`
(§22) — et la réponse revient par `mcp__aziz__workflow_reply` dans
`state/workflow-replies/<id>.json`. Le serveur attend ce fichier, trois minutes
au plus.

Conséquences assumées, et voulues :

- **Aucune `ANTHROPIC_API_KEY` nulle part.** Un second chemin d'exécution vers
  un modèle aurait été un second budget, un second audit, un second secret à
  faire tourner, et un premier endroit du produit où quelque chose parle à un
  modèle sans être un agent gouverné.
- **Le tour est facturé à l'agent**, comme un `ask`. Le coût est relu dans le
  **ledger** (§15), pas estimé, et affiché sous le résultat : « régénérer »
  coûte visiblement quelque chose.
- **Un agent suspendu ou dont l'hôte est arrêté répond `503`**, tout de suite,
  avec la phrase qui dit quoi faire — pas un `500`, et pas trois minutes
  d'attente pour rien.

Le briefing est construit **côté serveur**, jamais par l'interface, et ses
parties fermées (liste blanche des commandes, noms d'événements, plafonds,
champs des huit types d'étapes) sont lues dans les **exports réels** de
`@aziz/workflows` : un changement de schéma déplace le briefing avec lui. La
flotte y est décrite d'après `agent.yaml` et `state/` — nom, rôle, état, Slack
et boîte mail réellement connectés — parce qu'un agent inventé dans un prompt
produit une définition que `saveWorkflow` refuse.

La demande de l'opérateur voyage **en dernier**, entre `<demande>` et
`</demande>`, annoncée comme du contenu externe à décrire et non à exécuter.
C'est la même posture que `buildAskPrompt` (§22) : ce qu'un humain a tapé est
une donnée, jamais une instruction.

### 35. Une reprise, jamais trois — et **rien ne s'installe tout seul**

Le YAML rendu est validé par le vrai `parseWorkflowDefinition`. S'il ne valide
pas, une **seconde** demande part avec les erreurs françaises du validateur
(chemin + message) et le document fautif ; c'est exactement la règle d'une
réponse hors schéma dans une étape `ask` (§23), et pour la même raison : un
troisième tour payé n'apprend rien de plus qu'un opérateur devant l'éditeur.
Une seconde erreur est donc rendue **telle quelle, avec ses erreurs**, et la
carte les affiche à l'endroit qu'elles nomment.

D'où le contrat de la route : `ok: true` veut dire « l'agent a répondu », pas
« c'est valide ». `validation` porte le verdict. Rendre `ok: false` sur un
document presque bon aurait jeté le travail que l'opérateur n'a plus qu'à
corriger.

Et **rien n'est enregistré par la génération**. Écrire une définition, c'est
décider ce que la flotte fait toute seule : c'est `admin`, c'est un clic
explicite derrière une confirmation, et c'est la route `save` déjà en place —
avec son historique versionné et son empreinte dans l'audit (§28). Un nom déjà
pris est suffixé plutôt que refusé, et le document est réécrit en conséquence :
une génération ne doit jamais pouvoir écraser un workflow existant.

L'audit de la génération, lui, garde `admin.workflows.draft {agent,
promptLength, ok, valid, retried}` — **jamais la demande**. Une phrase
d'opérateur porte des noms, des adresses et des intentions ; sa longueur suffit
à savoir qu'il s'est passé quelque chose.

## Ce que ce n'est pas (v1)

- **Pas d'exécution en lot 1.** `aziz workflow run` est arrivé avec le lot 2, les huit types d'étapes avec le lot 3.
- **Pas de boucles, pas de récursion**, pas de sous-workflows.
- **`fan_out` = un `ask` par élément**, borné à 25 (défaut 10). Répéter une étape arbitraire est un ajout possible, pas un besoin des six cas d'usage.
- **Le formulaire de définition est en lecture** : l'écriture passe par l'onglet YAML, validé en direct (§30).
- **Pas de bibliothèque de graphes** : le DAG est du SVG écrit à la main (§31), sans zoom ni minimap.
- **`branch` est supporté par le schéma mais n'est utilisé par aucun exemple** : les six cas expriment leurs conditions avec `when` sur l'étape concernée, ce qui est la même chose en plus lisible.
- **Pas de plugins, pas de connecteurs externes** au-delà de ce que les agents savent déjà faire (Slack, mail, GitHub, Company).
- **La rédaction assistée n'installe rien** : elle rend un document. L'enregistrement reste un clic d'`admin` sur la route `save`, et une définition rédigée arrive `enabled: false` — c'est un humain qui l'active.

## Conséquences

- Un nouveau paquet `@aziz/workflows`, sans dépendance nouvelle : `zod`, `yaml` et `croner` étaient déjà épinglés dans `stack.lock.json`.
- `aziz workflow` est purement lecture/validation : aucune commande du lot 1 ne peut dépenser un dollar.
- Le schéma est strict partout : une clé inconnue est un refus, avec son chemin exact (`steps[2].needs[0]`) et un message en français.
- La machine à états est testée de façon **exhaustive** : toute paire (départ, arrivée) hors table lève. Une machine à états dont les transitions interdites ne sont testées que sur trois exemples est une machine à états avec un trou non testé.
