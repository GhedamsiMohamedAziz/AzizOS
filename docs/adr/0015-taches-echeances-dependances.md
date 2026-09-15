# ADR-0015 — Échéances et dépendances des tâches

Statut : accepté. Lot « Tâches ++ ».

## Contexte

Une tâche de la company OS portait jusqu'ici une `priority` entière et rien
d'autre pour dire _quand_ ni _dans quel ordre_. Deux manques en découlaient :

- **Aucune date.** « Le rapport doit partir vendredi » ne s'écrivait nulle
  part : ni sur la carte, ni dans `aziz task list`, ni pour l'autonomie. La
  seule façon de faire monter une tâche datée était de gonfler sa priorité,
  ce qui détruit le classement humain qu'elle exprime.
- **Aucun ordre.** Une tâche qui attend le résultat d'une autre était
  éligible à l'autonomie comme n'importe quelle autre : l'agent la prenait,
  dépensait une vraie session pour découvrir que le travail dont elle dépend
  n'existe pas encore, et la reposait.

## Décision

### 1. `due_at` sur la tâche, `overdue_at` à côté

Deux colonnes ajoutées à `tasks` par une migration idempotente (`ALTER TABLE`
gardé par `PRAGMA table_info`, exécuté à chaque ouverture) — et volontairement
**absentes du `CREATE TABLE`** : une base neuve et une base existante suivent
alors le même chemin de code, au lieu d'un chemin testé et d'un chemin qui ne
tourne que chez l'exploitant.

`due_at` est normalisée en ISO-8601 UTC à l'écriture, ce qui rend `due_at < ?`
en SQL une comparaison de chaînes qui veut dire ce qu'elle a l'air de vouloir
dire.

`overdue_at` est l'estampille « on l'a déjà annoncé ». `setTaskDueAt` la
remet à `NULL` : une échéance qui bouge est une **nouvelle** échéance, et elle
mérite son propre événement quand elle sera ratée à son tour.

### 2. `task.overdue` est émis par le superviseur, exactement une fois

Rien dans `Company` ne regarde l'horloge de lui-même. C'est `aziz watch` qui,
à chaque tick, balaie les tâches dont l'échéance est passée
(`sweepOverdueTasks`) et appelle `markTaskOverdue`, dont l'`UPDATE` est gardé
par `overdue_at IS NULL` et n'émet l'événement **que** si l'estampille a
vraiment été posée. Deux superviseurs qui balaient au même instant produisent
un événement à eux deux, pas un chacun.

Le balayage est **borné** (`OVERDUE_SWEEP_LIMIT`), pour la même raison que
tous les autres pollers du superviseur : un `$AZIZ_HOME` laissé un mois sans
supervision ne doit pas inonder le journal — ni tous les workflows abonnés —
en un seul tick.

L'événement atterrit dans `company-audit.ndjson` et le bus d'événements des
workflows le traduit en `task.overdue`, exactement comme il traduit déjà
`task.done`. Aucune nouvelle plomberie : une ligne de journal de plus.

### 3. Les dépendances sont un DAG, validé à l'écriture

Table `task_deps (task_id, blocked_by)`. `blockTask` refuse une arête qui
fermerait un cycle, par un DFS sur la table — au moment où l'exploitant est
encore devant son formulaire, pas plus tard. Un cycle ici veut dire un
ensemble de tâches dont aucune n'est jamais éligible ; le tolérer et le
détecter après coup n'aiderait personne.

Une dépendance est **réglée** quand elle est `done` **ou** `cancelled` : une
tâche qui n'existera jamais ne doit pas retenir ses dépendantes à vie.

Quand la **dernière** dépendance d'une tâche est réglée, `company.task.unblocked`
est journalisé et une note automatique est écrite sur la tâche : la personne
(ou l'agent) qui l'ouvre ensuite doit lire _pourquoi_ elle s'est remise à
bouger sans que personne n'y touche. Retirer une arête à la main
(`unblockTask`) n'émet rien : c'est une décision de planification, pas « le
travail que tu attendais est fini ».

### 4. L'autonomie filtre, puis départage

Deux effets, et un seul est un classement :

- une tâche encore bloquée n'est **pas** un candidat (`companyCandidates` la
  filtre) ; elle le redevient au tick suivant la levée du dernier blocage,
  sans état à réinitialiser puisque l'éligibilité est recalculée à chaque
  fois ;
- **à priorité égale**, une tâche en retard passe avant une tâche à l'heure.

Le départage est délibérément **sous** la priorité. La priorité est le
classement d'un humain ; une échéance est un fait sur une tâche, pas une
licence pour réordonner le plan de quelqu'un d'autre.

## Conséquences

- `company.sqlite` d'une version antérieure s'ouvre sans dump/restore.
- `GET /api/company` porte `dueAt` et `blockedBy` sur chaque tâche : le badge
  « en retard » et « bloquée par … » sont lisibles par un `viewer`, sans
  passer par une route d'administration.
- Deux nouveaux noms dans `WORKFLOW_EVENTS` (`task.overdue`,
  `task.unblocked`), utilisables comme déclencheur `event:`.
- Le tri par défaut des colonnes du tableau devient l'échéance (les tâches
  sans date en dernier), et non plus `updated_at`.
