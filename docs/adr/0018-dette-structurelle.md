# ADR-0018 — Dette structurelle

Statut : accepté. Les cinq chantiers du premier lot sont réalisés (§1 à §5) ;
un second lot ferme le reste (§6), et §7 dit ce qui demeure ouvert.

Ce lot vise cinq dettes identifiées comme structurelles, c'est-à-dire des
endroits où un symptôme avait été traité (une reprise, un délai, un second
format, un second verrou) au lieu de sa cause. Chaque chantier a sa section :
sa cause racine, sa conception, ce qui a été supprimé, et — quand le contrat
a réellement changé — les tests modifiés avec la raison de chacun.

---

## 1. Cycle de vie des fixtures et des composants

### Cause racine

Huit `rm(dir, { recursive, force, maxRetries, retryDelay })` s'étaient
accumulés dans les suites (`rhythm.test.ts` ×5, `cli.test.ts`,
`watch-workflows-wake.test.ts`, `runtime-enqueue-drain.test.ts`). Le
commentaire qui les accompagnait décrivait correctement le symptôme
(« `ENOTEMPTY` : l'arbre se repeuple pendant la suppression ») et se trompait
sur le remède : ce n'était pas la suppression qui était fautive, c'était le
`stop()`/`shutdown()` d'avant elle, qui rendait la main alors que le composant
écrivait encore.

Quatre composants mentaient sur leur arrêt :

- **`HostRhythm.stop()`** était synchrone. Il nettoyait ses minuteries, mais
  chaque minuterie avait lancé du travail asynchrone en « fire-and-forget »
  (`void this.beat()`, `void this.onScheduleFire(...)`,
  `void this.onWatcherEvent(...)`) — un `append` au journal HMAC, une écriture
  dans l'inbox sqlite — dont personne ne tenait la promesse.
- **`GitHubWatchers.stop()`** effaçait son `setTimeout` sans attendre le
  sondage déjà parti, qui continuait d'appeler `onEvent`.
- **`AgentRuntime.shutdown()`** fermait sqlite sans attendre `drainChain`,
  alors que `enqueueSystem` déclenche un drain que personne n'attend
  (incident 2026-09-10). Pire, `drainQueue` continuait de **réclamer de
  nouvelles lignes** pendant l'arrêt : la marche ne s'arrêtait que quand la
  file se vidait.
- **`stopAgentHost`** (`aziz stop`) envoyait un SIGTERM et rendait la main
  immédiatement. « Arrêté » y voulait dire « signalé », pas « mort ».

Un cinquième défaut, découvert en corrigeant les précédents : `main.ts`
installait ses gestionnaires `SIGINT`/`SIGTERM` **après** `runtime.start()` et
`rhythm.start()`, alors que `deployLocal` écrit `state/host.pid` depuis le
parent avant même que l'enfant démarre. Un SIGTERM reçu dans cette fenêtre
tombait sur la disposition par défaut : le process mourait sans effacer son
pidfile, et `aziz status` déclarait ensuite vivant un agent mort.

### Conception

Un seul principe, appliqué quatre fois : **un arrêt ne rend la main que
lorsque plus rien n'écrit.**

- `HostRhythm` tient un `Set` des promesses lancées par ses minuteries
  (`track()`), et `stop()` est devenu `Promise<void>` : minuteries effacées,
  sondage des watchers attendu, puis attente du `Set` jusqu'à ce qu'il soit
  vide.
- `GitHubWatchers.stop()` est devenu `Promise<void>` et attend `inFlight`, le
  sondage en cours. Le test « rien n'arrive après `stop()` » n'énonce plus
  « au plus deux requêtes de plus », il énonce l'égalité stricte.
- `AgentRuntime` expose `interruptSessions()` — première moitié de l'arrêt,
  bornée par un signal (SIGINT puis SIGKILL après le délai de grâce du
  backend) et non par le modèle. `drainQueue` reçoit un prédicat
  `stopClaiming` et cesse de réclamer de nouvelles lignes pendant l'arrêt (la
  file est durable : ce qui reste sera exécuté par l'hôte suivant).
  `shutdown()` interrompt, attend `drainChain`, puis ferme.
- `stopAgentHost` attend que le pid ait réellement disparu
  (`HOST_STOP_TIMEOUT_MS`, `HostStillAliveError` sinon). `aziz restart` avait
  déjà cette attente en double : elle a été supprimée de `restart.ts`, qui
  s'appuie désormais sur la garantie de `stopAgentHost`.
- `main.ts` câble son arrêt **en premier**, avant tout ce qui est lent, avec
  `runtime`/`rhythm`/`company` optionnels ; l'arrêt est une liste d'étapes
  ordonnées dont chacune s'exécute même si la précédente a échoué, et chaque
  échec est nommé sur stderr (donc dans `state/host.log`) au lieu d'être
  avalé. L'effacement du pidfile est la dernière étape, inconditionnelle.

Côté fixtures, `packages/agent-host/test/temp-home.ts` porte le cycle de vie,
une fois pour toutes : `TempHome.open(prefix)` / `home.onClose(...)` /
`home.close()` (fermeture en ordre inverse d'enregistrement, puis suppression
**sans reprise**), et `withTempHome(prefix, body)` pour les suites dont la
fixture tient dans un seul test. `makeAgent` accepte désormais
`extra.agentDir`, de sorte qu'une suite a **un** répertoire à supprimer et non
un home plus un `aziz-runtime-*` égaré à côté.

### Ce qui a été supprimé

Les huit `maxRetries`/`retryDelay`, `waitForHostDead` et sa constante
`STOP_TIMEOUT_MS` dans `restart.ts`, la borne « au plus deux ticks de plus »
de `watchers.test.ts`, et les fixtures locales dupliquées des quatre `describe`
de `rhythm.test.ts`. Aucun `maxRetries` ne subsiste dans le dépôt.

---

## 2. Un seul module de verrous

### Cause racine

Cinq implémentations de « verrou par fichier » coexistaient, et **six**
lecteurs de pidfile, chacun avec sa propre notion de propriété — donc sa propre
notion d'orphelin :

| verrou                            | forme                                          | orphelin décidé par                                     |
| --------------------------------- | ---------------------------------------------- | ------------------------------------------------------- |
| `deploy.lock`                     | répertoire (`mkdir`)                           | **l'âge** (60 s), plus une danse de `rename` contre M11 |
| `dashboard.lock`                  | répertoire + fichier `pid` dedans              | `kill(pid, 0)` seul, sans âge                           |
| `watch.pid`                       | fichier `O_EXCL\|O_NOFOLLOW`, entier nu        | `kill(pid, 0)`                                          |
| `host.pid`                        | fichier, entier nu, **aucune exclusion**       | comparaison de l'entier à son propre pid                |
| verrou de build d'image (`azizd`) | `openSync(..., 'wx')` synchrone, `os.tmpdir()` | `kill(pid, 0)` **et** un âge (15 min)                   |

La cause commune est que **le pid ne prouve rien**. Un pid est réattribué :
entre la mort d'un détenteur et le regard d'un candidat, le système peut avoir
donné ce numéro à un processus sans rapport. `kill(pid, 0)` répond alors
« vivant » pour un verrou qui n'a plus de détenteur, et le verrou se bloque
jusqu'à un `rm` manuel — un risque que le commentaire de `dashboard.lock`
nommait explicitement, faute de savoir le fermer. Les péremptions par âge
bouchaient ce trou de biais : elles ne disaient pas « le détenteur est mort »,
elles disaient « ça fait longtemps ». C'est une autre affirmation, fausse pour
un dashboard qui tourne trois jours, et vraie trop tard pour un déploiement qui
a planté en deux secondes.

Le même éparpillement du côté des LECTEURS : `isHostAlive` (`status.ts`),
`hostAlive` (`web/src/server/disk-read.ts`), `hostAlive` (`workflows/draft.ts`),
`processAlive` (`azizd/backend.ts`, `azizd/agent-image-build.ts`) refaisaient
tous `parseInt(readFile(...))` + `kill(pid, 0)`. Deux d'entre eux avaient déjà
divergé : celui du dashboard perdait le pid périmé que celui du CLI conservait
pour l'afficher.

### Conception

`packages/core/src/locks.ts`, une seule fois pour tout le produit.

**Le format** est un fichier JSON d'une ligne, écrit en `O_NOFOLLOW` (M15) et
en mode 0600 :

```json
{ "version": 1, "pid": 4242, "startedAt": "2026-09-10T11:19:01.000Z", "token": "…" }
```

**La propriété** est prouvée par le couple `(pid, heure de démarrage)`.
`processStartedAt(pid)` lit cette heure de façon vérifiable : `/proc/<pid>/stat`
(champ `starttime` + `btime`) sur Linux, où c'est un simple `read` — ce qui
compte, parce que les routes du dashboard lisent des verrous à chaque requête —
et `ps -o lstart= -p <pid>` sur macOS, atteint seulement pour un pid qui répond
déjà à `kill(pid, 0)`. Les deux normalisent vers une date murale à la seconde,
comparée à ±2 s (`LOCK_START_TOLERANCE_MS`), l'arrondi de chacune des deux
sources. Un verrou est **vivant** si son pid existe **et** que l'heure
correspond ; sinon il est orphelin, réattribution de pid comprise.

**La publication est atomique, contenu compris.** Un `open(O_CREAT|O_EXCL)`
suivi d'un `write` publie le CHEMIN avant le CONTENU : entre les deux, le
fichier existe et il est vide. Un vide n'est ni un détenteur vivant ni un
format connu, donc il tombe dans le chemin « orphelin » — un rival réclamerait
le verrou que le gagnant vient de prendre, et un simple lecteur déclarerait mort
un hôte vivant. Le contenu est donc écrit dans un temporaire du même
répertoire, puis rattaché par `link()` (prise exclusive : atomique, `EEXIST` si
quelque chose est déjà là) ou `rename()` (déclaration). La fenêtre ne dure que
quelques microsecondes, et c'est précisément pourquoi elle est fermée par
construction et non par un essai de plus : un verrou dont la justesse dépend de
la largeur d'une fenêtre n'est pas un verrou.

**La réclamation d'un orphelin** passe par `rename` vers
`<verrou>.orphan.<pid>.<uuid>` : de deux réclamants qui ont observé le même
orphelin, un seul peut renommer le chemin source, le perdant échoue en `ENOENT`.
C'est la propriété que `rm` puis re-création n'a pas — le défaut M11 que
`deploy.lock` corrigeait à la main, pour lui seul.

**`release()` exige le jeton.** Un détenteur qui s'arrête tard n'efface jamais
le verrou d'un successeur (incident 2026-09-07, course 2). Comparer les pids,
ce que faisait `clearPidFileIfOwnedBySelf`, ne suffisait pas : deux hôtes
successifs peuvent porter le même numéro.

**Deux formes de pose, un seul concept.** `acquireLock` prend en exclusion
mutuelle ; `writeLock` DÉCLARE — c'est ce dont `host.pid` a besoin, parce que
`deployLocal` écrit le verrou de l'hôte qu'il vient de lancer (un autre pid que
le sien) alors qu'il tient déjà `deploy.lock`, qui est l'exclusion mutuelle.

**Un seul lecteur** : `readLock(path)`, et sa projection `lockLiveness(path)`
(`{ alive, pid }`), qui remplacent les six copies. Plus aucun
`parseInt(readFile(...))` de pidfile dans le dépôt.

**Migration** : un fichier contenant un entier nu est encore lu comme
`{ pid, startedAt: null }` (vivant si le pid existe). C'est une tolérance de
LECTURE, limitée à une version ; l'écriture est toujours au nouveau format.
`aziz watch` journalise `lock.legacy_format` la première fois qu'il rencontre un
tel fichier : le superviseur voit tous les verrous de la flotte à chaque tour et
possède déjà un journal dont il est l'unique écrivain. Tant que cet événement
apparaît, la tolérance ne peut pas être retirée.

### Ce qui a été supprimé

`DEPLOY_LOCK_STALE_MS` et les 90 lignes de `mkdir`/`stat`/`rename`/re-`stat`
d'`acquireDeployLock` ; `releaseDeployLock` ; `acquireDashboardLock`/
`releaseDashboardLock` et le couple `dashboard.lock/pid` ; `openGuardedExclusive`
et le corps d'`acquireWatchPidfile` ; `releaseWatchPidfile` ;
`clearPidFileIfOwnedBySelf` ; `STALE_LOCK_MS`, `clearIfStale()`, `sleepSync()`
et `processAlive` locaux d'`agent-image-build.ts` ; `readPid`/`processAlive` de
`azizd/backend.ts` ; `hostAlive` de `web/src/server/disk-read.ts` ; `hostAlive`
de `cli/src/workflows/draft.ts` ; `isHostAlive` de `cli/src/commands/status.ts`.
Dans `backup/inventory.ts`, `rest.includes('.lock/')` — qui visait le contenu
des anciens verrous en répertoire — est remplacé par une règle nommée sur les
temporaires que `locks.ts` peut laisser derrière un processus tué.

`host.pid` est désormais écrit au **premier instant** du processus hôte
(`claimHostPidFile`), pour la même raison que le gestionnaire d'arrêt est câblé
en premier : un SIGTERM reçu dans cette fenêtre doit trouver un verrou
effaçable. Sa présence dit donc « le processus existe », et non « il a fini de
démarrer » — ce qu'elle n'a d'ailleurs jamais voulu dire sous `aziz deploy`, où
le parent l'écrit avant que l'enfant n'ait exécuté une ligne.

### Tests modifiés, et pourquoi

Le contrat a changé (un fichier JSON au lieu d'un répertoire ou d'un entier nu),
donc les tests qui écrivaient l'ancienne forme changent :

- `deploy.test.ts` — « lockdir vieux de plus de `DEPLOY_LOCK_STALE_MS` » et
  « lockdir frais » écrivaient un `mkdir` + un `utimes` reculé ; ils écrivent
  maintenant un vrai verrou nommant un détenteur mort, puis vivant. Le mode
  attendu passe de 0700 (répertoire) à 0600 (fichier).
- `main.test.ts` — `clearPidFileIfOwnedBySelf` n'existe plus ; les trois cas
  deviennent ceux de `claimHostPidFile`, et « un successeur l'a repris » se
  prouve par un JETON différent au lieu d'un pid différent (deux hôtes
  successifs peuvent porter le même pid, ce que l'ancien test ne pouvait pas
  distinguer).
- `watch.test.ts` — `releaseWatchPidfile` n'existe plus ; les deux cas qui
  écrivaient un entier nu sont conservés TELS QUELS et valent désormais aussi
  comme preuve de la tolérance de lecture.
- `dashboard-server.test.ts` — « verrou orphelin » créait `dashboard.lock/` +
  `pid` ; il écrit maintenant un verrou fichier nommant un vrai pid mort.
- `cli.test.ts` — « rejette un pidfile corrompu » attendait une exception. Un
  verrou dont le contenu n'est ni un entier nu ni un JSON ne DÉSIGNE personne :
  il n'y a rien à arrêter, comme pour un pidfile absent. Refuser tout
  `aziz stop` au motif que le fichier est abîmé bloquait l'opérateur sur la
  seule commande qui aurait pu réparer la situation.
- `agent-image.test.ts` — le pidfile n'est plus un entier nu ; le test vérifie
  le pid qu'il DÉSIGNE, pas la forme du fichier.
- `watch.test.ts`, `azizd-cli.test.ts`, `agent-image.test.ts` — trois tests
  prenaient « `host.pid` existe » pour « l'hôte a fini de démarrer ». Ce n'a
  jamais été vrai sous `aziz deploy`, et ça ne l'est plus nulle part : ils
  attendent maintenant la ligne `host.started` du journal, qui est le fait
  qu'ils voulaient réellement.
- `ops.test.ts`, `azizd-cli.test.ts`, `cli.test.ts`, `watch.test.ts` — les
  `parseInt(readFile(hostPid))` de lecture passent par `readLock`.
- `agent-image.test.ts`, `container-backend.test.ts` — `ensureAgentImage()` est
  devenue asynchrone, donc attendue.

Les tests qui ne portaient pas sur le format n'ont pas bougé : la trentaine de
suites qui écrivent un `host.pid`/`watch.pid` à l'entier nu pour simuler un hôte
vivant passent inchangées, par la tolérance de lecture.

Tests réels du module (`packages/core/src/locks.test.ts`, 17 cas, aucun
simulacre) : deux processus enfants réels en concurrence sur 20 itérations avec
barrière stdin (un seul gagnant, le gagnant restant vivant — la première version
du test le faisait sortir aussitôt et les DEUX gagnaient, à bon droit : un
détenteur mort rend son verrou orphelin) ; orphelin par pid réattribué (heure de
démarrage d'un enfant mort réécrite sous le pid vivant du test) ; lien
symbolique refusé en `ELOOP` avec leurre vérifié intact (M15) ; `release`
étranger refusé ; lecture du format hérité, vivant et mort ; `processStartedAt`
sur le process courant (croisé avec `process.uptime()`) et sur un enfant réel,
avant et après sa mort.

## 3. Lectures SQLite hors de la boucle d'événements du dashboard

### Cause racine

`node:sqlite` est **synchrone**. Un `db.prepare(...).all()` ne rend pas la main
tant que SQLite n'a pas répondu, et dans un serveur à un seul fil cela veut dire
que la boucle d'événements entière s'arrête — y compris pour les requêtes qui ne
touchent aucune base. `company.sqlite` est ouverte par jusqu'à trois hôtes, le
CLI et le dashboard : un écrivain qui prend un verrou EXCLUSIF (réinitialisation
du WAL, bascule de `journal_mode`, `locking_mode = EXCLUSIVE`) gelait donc tout
le dashboard, `/api/me` compris.

La correction précédente réglait le `busy_timeout` du lecteur à 250 ms et
traduisait le `SQLITE_BUSY` en 503 `Retry-After`. Elle était honnête sur ce
qu'elle faisait, et c'était le traitement du symptôme : le gel devenait court et
visible au lieu de disparaître. Il fallait même qu'il reste court, précisément
parce qu'il arrêtait tout — de sorte qu'une lecture qui AURAIT abouti en 300 ms
était abandonnée par principe.

### Conception

`packages/web/src/server/read-store.ts` définit `ReadStore` : les lectures
NOMMÉES dont les routes ont besoin, une par route (`spend`, `budgets`,
`companyOverview`, `agentNow`, `setupStatus`, `companyTimeline`).
`WorkerReadStore` les exécute dans UN `worker_threads` Worker
(`read-worker.ts`), protocole `{ id, query, params }` → `{ id, rows }` ou
`{ id, error: { name, message } }`.

Deux conséquences, qui sont le fond du sujet :

- le `busy_timeout` du lecteur redevient celui de tout le monde (5 s) : une
  lecture qui peut aboutir aboutit, puisque l'attente ne coûte plus qu'un fil
  dédié ;
- ce qui est borné n'est plus la durée de la LECTURE mais celle de l'ATTENTE
  D'UN CLIENT (`DASHBOARD_READ_TIMEOUT_MS`, 200 ms). Ce sont deux affirmations
  différentes, et les confondre était l'erreur. 200 ms et non 250 : c'est la
  PART de la lecture dans une réponse qui doit tenir sous 300 ms, le reste
  (accepter, router, authentifier, sérialiser) appartenant à la requête. Régler
  la part sur la totalité faisait déborder la réponse dès que la machine était
  chargée — la même erreur de raisonnement, un cran plus bas.

Les opérations sont nommées plutôt que « exécute ce SQL » : le fil principal ne
peut demander que ce que les routes lisent, et chaque lecture nommée s'exécute
sur UNE connexion — ce qui donne au tableau de bord un instantané cohérent au
lieu de quatre lectures pouvant tomber de part et d'autre d'une écriture.

`ReadTimeoutError` et `ReadQueueFullError` (file bornée à 64 lectures en vol)
portent toutes deux `retryAfterMs`, et le 503 `Retry-After` existant est
désormais **le rendu HTTP de ces erreurs**, au même endroit unique de
`DashboardServer.handle()` — pas un cas à part.

Le worker est **attendu au démarrage** (`ReadStore.ready()`, appelé par
`DashboardServer.start()` avant d'ouvrir le port). Créer un fil et y charger un
module coûte bien plus que les 250 ms qu'une lecture s'autorise : faire payer ce
démarrage à la première requête lui aurait valu un 503 « base occupée » alors
que rien ne l'était — ce que le premier test de contention a immédiatement
montré. S'il meurt, il est recréé à la lecture suivante et le fait est
journalisé `readstore.worker.restarted` dans `admin-audit.ndjson`, par un
`AdminAuditor.auditSystem` distinct d'`auditAdmin` : le contrat de ce dernier
est « une mutation demandée par un principal », et faire passer un incident
d'infrastructure par cette porte l'aurait attribué à `inconnu`, c'est-à-dire à
un humain non identifié plutôt qu'à personne.

Un `grep 'new DatabaseSync' packages/web/src` hors du worker ne rend plus que
deux fixtures de test (le script d'écrivain concurrent de
`dashboard-sqlite-contention.test.ts` et l'écriture directe de
`routes-company-plus.test.ts`). La boucle principale n'ouvre plus jamais de base
en lecture, et le dashboard n'écrit dans aucune.

### Ce qui a été supprimé

`packages/web/src/sqlite-busy.ts` (`DASHBOARD_READ_BUSY_TIMEOUT_MS`,
`DashboardDatabaseBusyError`, `rethrowIfBusy`, `writeBusyResponse`) et
`packages/web/src/server/sqlite-read.ts` (`openCompanyReadOnly`, `tableExists`,
`tableHasColumn`), avec leurs ré-exports depuis `dashboard-server.ts`. Les cinq
copies du motif `pathExists → openCompanyReadOnly → PRAGMA query_only → requêtes
→ finally close → catch rethrowIfBusy` disparaissent avec eux.

Une asymétrie est corrigée au passage : `buildCompanyTimeline` était la seule
des cinq lectures à ne PAS appeler `rethrowIfBusy`. Un `SQLITE_BUSY` y était
avalé comme « disponible mais vide », donc la frise affichait une compagnie
vide sur une base simplement occupée. Elle rejoint les quatre autres.

### Tests modifiés, et pourquoi

Les 383 tests de `packages/web` passent **inchangés** : les réponses HTTP sont
identiques, ce qui était l'exigence. Deux fichiers changent, et aucun parce
qu'il fallait le faire passer :

- `dashboard-sqlite-contention.test.ts` — le test sous verrou exclusif mesurait
  `/api/costs` PUIS `/api/me`, ce qui ne prouvait rien : `/api/me` était rapide
  parce que `/api/costs` avait déjà fini de geler la boucle. Les deux partent
  maintenant EN MÊME TEMPS et doivent toutes deux répondre sous 300 ms pendant
  qu'un vrai processus tient un verrou exclusif 3 s — `/api/me` est donc servie
  pendant que la lecture est en vol, ce qui était tout simplement impossible
  avant. Un troisième cas est ajouté : une fois le verrou rendu, `/api/costs`
  sert de nouveau les vraies données, sans quoi un `ReadStore` répondant 503
  pour toujours passerait le test précédent.
- `packages/web/src/server/read-store.test.ts` (nouveau, 6 cas) — base absente,
  lecture d'une vraie `company.sqlite` écrite par la vraie `Company`, aucun
  `-wal`/`-shm` planté à côté d'une base au repos, `ReadTimeoutError` sous un
  vrai verrou exclusif (rejeté bien avant la fin du verrou), file bornée
  (`ReadQueueFullError` au-delà du plafond, et les lectures déjà en vol
  expirent chacune la sienne), `close()` idempotent.

## 4. Audit du helper `git-credential` via l'hôte

### Cause racine

`cli/src/commands/git-credential.ts` écrivait `state/git-credential.ndjson`, un
second format d'audit à côté de la chaîne HMAC. Son commentaire nommait
correctement la contrainte — la chaîne n'a qu'UN écrivain, l'hôte vivant ; un
second processus qui y ajoute une ligne fait repartir la tête, et la ligne
suivante embarque un `prevHash` périmé, ce qui casse `journal.verify()`
(constaté sur la suite token-fd, 2026-09-10) — et se trompait de conclusion.
De « le helper ne peut pas écrire dans la chaîne » il tirait « le helper écrit
ailleurs », alors que la conclusion utile est **le helper n'écrit pas**.

Le coût de ce détour n'est pas théorique : un fait d'audit hors chaîne n'est pas
signé, pas chaîné, pas couvert par `journal.verify()`, pas rotationné, et il
oblige tout lecteur (`aziz journal tail`, la console du dashboard) à connaître
deux formats.

### Conception

Une trame **opérateur** `audit_note` sur le socket de l'hôte, dans
`protocol.ts` et `host-server.ts`. La responsabilité est renversée : l'outil
local **décrit** ce qu'il a fait, l'hôte — qui EST l'unique écrivain — l'inscrit
dans sa propre chaîne, filtres de secret et de taille compris
(`AgentRuntime.onAuditNote` est un `this.append(type, data)`).

Elle est dans `OPERATOR_FRAME_KINDS` et **pas** dans `MODEL_FRAME_KINDS` : un
modèle capable de l'émettre écrirait des faits arbitraires dans sa propre piste
d'audit — dire qu'un credential a été refusé alors qu'il a été servi, par
exemple —, et la seule trace de ses actes deviendrait sa propre narration. Le
helper s'authentifie donc avec `state/operator.token`, jamais avec
`state/host.token` : c'est ce dernier, et lui seul, que `AgentRuntime.mcpServerEnv()`
place dans l'environnement du processus `claude` (`AZIZ_HOST_TOKEN`).
`operator.token` n'entre dans aucune variable d'environnement.

Le `type` est validé **sur le transport** (`^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`),
comme le `by` d'une résolution d'approbation : c'est lui qui atterrit dans la
chaîne, et une chaîne où n'importe quelle chaîne de caractères peut servir de
type n'est plus indexable.

**Quand l'hôte est absent, l'événement est perdu — explicitement.** Une ligne
`git-credential: hôte absent, non journalisé` sur stderr, et rien d'autre. Ce
cas n'est pas l'agent au travail : c'est un humain qui lance `aziz connect check`
ou un `git` à la main, hors session. Il n'y a alors aucune action d'agent à
auditer, et rien ne justifie de faire échouer le `git push` qui attend derrière,
ni de rouvrir le second journal qu'on vient de fermer. L'attente de la trame est
plafonnée à 5 s pour la même raison : une piste d'audit ne vaut pas de faire
attendre l'opération qu'elle observe.

### Ce qui a été supprimé

`GIT_CREDENTIAL_SIDECAR`, la constante `'git-credential.ndjson'`, l'`appendFile`
qui l'alimentait, et le sidecar lui-même. `git.credential.served` n'existe plus
qu'à un seul endroit : la chaîne de l'agent.

### Tests modifiés, et pourquoi

`git-credential.test.ts` est réécrit : le fait à observer a changé de fichier.
Les trois cas d'origine (pas d'identité, PAT servi, hôte non-GitHub) sont
conservés tels quels dans leur intention, mais lisent la CHAÎNE au lieu du
sidecar, contre un vrai `HostSocketServer` sur une vraie socket Unix avec le
vrai jeton opérateur, et chacun vérifie en plus `journal.verify() === null` — ce
qu'un sidecar ne pouvait par construction pas montrer. S'y ajoutent quatre cas :
plus aucun `git-credential.ndjson` dans `state/`; la trame `audit_note`
présentée avec le jeton MODÈLE est refusée ; l'hôte absent sert quand même le
credential, perd l'événement et le dit sur stderr sans jamais y écrire le PAT ;
et un vrai `git credential fill` — c'est `git` lui-même qui lance le helper,
comme dans `state/gitconfig` — rend le credential ET laisse la chaîne
vérifiable.

Le test n'est PAS conditionné à la présence de `claude` : rien dans ce trajet
n'en a besoin. Un vrai `git`, une vraie socket et une vraie chaîne suffisent, et
le gater aurait rendu la preuve invisible sur toute machine sans abonnement.

## 5. `RhythmScheduler.start()` explicite

### Cause racine

Le test « runs multiple schedule entries independently » avait reçu une boucle
d'attente bornée à 3,5 s, avec un commentaire honnête : « sous charge CI, le
second job est enregistré quelques ms après le premier et peut basculer sur la
seconde suivante ». La boucle traitait une conséquence. La cause est que
`start()` ne rendait rien : il n'existait aucun instant après lequel un tick
manqué soit un défaut, donc la seule façon de savoir si le planificateur
tournait était de sonder un déclenchement.

### Conception

`start()` retourne `Promise<void>`, résolue quand **chaque entrée est armée**,
c'est-à-dire quand croner a calculé sa première échéance — que `nextRuns()`
rapporte désormais (`{ cron, do, nextRun }` dans l'ordre du `schedule`, liste
vide à l'arrêt). Une entrée qui se parse mais n'a aucune occurrence à venir
(un 30 février) est une erreur d'`agent.yaml` au même titre qu'un motif
invalide : `start()` rejette avec `UnreachableScheduleEntryError` et ne laisse
rien d'armé derrière. `HostRhythm.start()` attend les deux planificateurs.

Côté tests, chaque attente est devenue l'attente de l'événement correspondant :
une promesse par entrée résolue par son propre `onFire` pour le test des deux
entrées, un compteur de déclenchements pour les autres. L'idempotence de
`start()` se prouve maintenant directement (`nextRuns()` en contient une, pas
deux) au lieu de compter des déclenchements sur une fenêtre devinée.

### Ce qui a été supprimé

La boucle `while (Date.now() < deadline)` de 3,5 s, les trois `setTimeout` de
1,1 s / 2,5 s qui servaient à la fois de borne et d'échantillon, et l'assertion
approximative `toBeLessThanOrEqual(2)`. Le seul délai restant du fichier est
celui qui prouve un **négatif** (rien ne se déclenche après `stop()`), pour
lequel une fenêtre est le mécanisme correct.

---

## 6. Le reste de la dette (second lot, 2026-09-11)

Les cinq chantiers ci-dessus ont laissé quatre bouts derrière eux : trois
endroits où le principe posé n'était pas appliqué jusqu'au bout, et un test
gated qui s'était silencieusement décroché de la surface qu'il décrit.

### 6.1 `aziz stop` jugeait sur le seul pid

`waitForPidGone` (`cli/src/commands/deploy.ts`) était le dernier
`kill(pid, 0)` nu du code de production. §2 a passé tout le reste du produit à
la preuve `(pid, heure de démarrage)` et a laissé celui-ci, alors que c'est
l'endroit du dépôt où le trou est le plus ouvert : `stop` attend PENDANT la
fenêtre où le système est libre de réattribuer le numéro qu'il surveille. Un
pid resservi — à n'importe quoi, un `ls` de l'opérateur — faisait répondre
« toujours vivant » jusqu'au bout de `HOST_STOP_TIMEOUT_MS`, puis lever
`HostStillAliveError` sur un hôte parfaitement mort, donc refuser un
redéploiement légitime.

La question posée était aussi la mauvaise. `aziz stop` ne demande pas « le
numéro 4242 existe-t-il ? », il demande « l'hôte de cet agent écrit-il encore
dans son répertoire d'état ? ». Les deux attentes de `deploy.ts` — l'hôte
apparaît, l'hôte disparaît — passent désormais par une seule fonction,
`waitForLockHolder`, qui interroge `lockLiveness`. Il ne reste aucun
`kill(pid, 0)` hors de `locks.ts` dans le code de production (les tests en
gardent, pour observer leurs propres enfants).

Tests réels : un `state/host.pid` portant le pid du process de test — aussi
vivant qu'un pid peut l'être — et une heure de démarrage fausse est jugé
arrêté ; le worker vitest ne reçoit aucun SIGTERM, et sa survie jusqu'à
l'assertion suivante EST la preuve. Un second cas signale un vrai enfant et
vérifie qu'il est mort quand `stopAgentHost` rend la main.

### 6.2 Les temporaires de verrou n'étaient ramassés par personne

`publishLock` et `reclaimOrphan` retirent chacun leur temporaire dans un
`finally`, mais un processus tué entre deux appels système (SIGKILL, coupure)
en laisse un derrière lui. Rien ne les ramassait ensuite : ils s'accumulaient
dans `state/` jusqu'à un `rm` manuel, et §2 avait appris à la SAUVEGARDE à les
ignorer (`inventory.ts`, `LOCK_DEBRIS`) — c'est-à-dire traité le symptôme.

`acquireLock` balaie maintenant, à la prise, les temporaires de SON verrou dont
le fabricant n'existe plus. Deux bornes, et elles sont le fond du sujet :

- **jamais un balayage global.** Un temporaire appartient à un verrou ;
  effacer celui d'un voisin reviendrait à décider pour un autre concept, dans
  un répertoire (`state/`) que cinq composants se partagent ;
- **la même preuve que pour le verrou.** Un temporaire dont le fabricant est
  VIVANT est en train d'être publié à cet instant : l'effacer ferait échouer
  son `link()` en `ENOENT`, donc casserait la prise de verrou d'un rival
  légitime. Le pid seul ne permet pas de le savoir, exactement comme pour le
  verrou lui-même.

L'identité du fabricant entre donc dans le NOM du temporaire :
`<verrou>.<new|orphan>.<pid>-<secondes epoch du démarrage>.<uuid>`, `-x` quand
le système refuse de dire l'heure (le temporaire est alors jugé sur son seul
pid, comme un verrou au format hérité — donc plutôt conservé que balayé).
L'heure de démarrage du processus courant est mise en cache au passage : elle
ne change jamais, et la lire coûte un `fork`+`exec` de `ps` sur macOS à chaque
prise de verrou.

La règle de `inventory.ts` reste : une sauvegarde peut être prise avant la
prochaine acquisition, ou pendant qu'un temporaire légitime est en vol.

Tests réels : un enfant réel tué, sa vraie heure de démarrage, ses deux
temporaires balayés ; ceux d'un vivant et ceux d'un verrou voisin intacts ; et
le cas du pid réattribué — pid vivant, heure fausse — balayé lui aussi.

### 6.3 La mort du fil de lecture n'était ni nommée ni éprouvée

§3 a sorti les lectures SQLite de la boucle d'événements et prévu la mort du
worker (`readstore.worker.restarted`), mais ce chemin portait trois défauts :

1. **Une lecture perdue avec son fil sortait en 500.** Elle était rejetée avec
   une `Error` anonyme, donc rendue comme une panne du serveur, alors que la
   bonne réponse tient en un rechargement — le worker suivant est créé à la
   lecture d'après. `ReadWorkerGoneError` la nomme et rejoint
   `isReadOverloadError`, donc le même 503 `Retry-After` que l'expiration et la
   file pleine. C'est la même erreur de raisonnement que §3 corrige ailleurs :
   confondre l'indisponibilité momentanée d'une ressource avec la panne du
   tout.
2. **Une mort était comptée deux fois.** Un fil qui meurt sur une exception
   émet `'error'` PUIS `'exit'` ; les deux passaient dans `onWorkerGone`, ce
   qui écrivait deux `readstore.worker.restarted` dans `admin-audit.ndjson`
   pour un seul incident. Les constats sont désormais rapportés au worker
   qu'ils concernent, et le premier gagne.
3. **Rien ne l'éprouvait**, faute de savoir tuer un worker sans simulacre. Le
   protocole est volontairement étroit — six lectures nommées, et une requête
   inconnue y est une réponse d'erreur, pas un crash —, donc aucune entrée ne
   fait tomber le fil. Ajouter une requête `__crash` aurait été une porte
   dérobée, et un drapeau d'environnement aussi.

`WorkerReadStore.restart()` est la réponse : `worker.terminate()` est un VRAI
arrêt externe du fil, pas un simulacre, et il emprunte exactement la suite
`'exit'` → rejet des lectures en vol → `readstore.worker.restarted` →
recréation. Elle est `@internal` et rien de plus : pas de route HTTP, pas de
variable d'environnement. Une route `POST /api/admin/system/readstore/restart`
a été écartée parce qu'elle n'a pas de sens produit — un worker qui meurt est
déjà remplacé tout seul, et l'opérateur n'a rien à décider. Le fil neuf est
attendu avant que `restart()` rende la main, pour la raison même qui fait
exister `ready()` : charger un module dans un fil neuf coûte bien plus que les
200 ms qu'une lecture s'autorise.

### 6.4 Le scénario (c) de `phase3-e2e` lisait une sortie disparue

`shows a blocked run in aziz approvals list` échouait sur `main` avec « no
approval ever appeared ». La cause n'était ni le jeton opérateur, ni le socket,
ni le drain : la trace d'un vrai tour montre `approval.requested` écrit et
l'approbation en attente pendant toute la fenêtre de 240 s. C'est l'assertion
qui s'était décrochée — elle grepait le tableau JSON brut (`"id": "…"`), que
`aziz approvals list` a cessé d'imprimer par défaut le jour où il a reçu sa
forme numérotée (`1) <id>  [<outil>]  <raison> (expire dans …)`) et mis le JSON
derrière `--json`.

Le comportement attendu a donc **réellement changé**, et dans le bon sens : un
opérateur choisit une ligne, pas un champ JSON, et c'est l'index affiché que
`approvals approve` accepte. Basculer l'assertion sur `--json` l'aurait rendue
verte en éprouvant une surface qu'aucun humain n'utilise ; elle lit donc la
ligne. Que la dérive ait pu durer tient à ce que cette suite est gated (elle
exige un `claude` et un `gh` authentifiés) : aucune CI ne la voit.

### Ce qui a été supprimé

`waitForPidAlive` et `waitForPidGone` de `deploy.ts`, remplacés par l'unique
`waitForLockHolder`. Aucun `kill(pid, 0)` ne subsiste dans le code de
production hors `locks.ts`.

---

## 7. Dette restante

Ce que ce lot **ferme** : les cinq chantiers de §1–§5, plus les quatre bouts de
§6. La dette structurelle nommée par ce dossier n'a plus d'entrée ouverte.

Ce qui reste ouvert, et qui n'est pas de la dette structurelle mais des
échéances à tenir :

- **La tolérance de lecture du format hérité** (§2) : un fichier contenant un
  entier nu est encore lu comme `{ pid, startedAt: null }`. Elle est limitée à
  UNE version, et `aziz watch` journalise `lock.legacy_format` à chaque
  rencontre. Tant que cet événement apparaît dans la flotte, la tolérance ne
  peut pas être retirée ; le jour où il disparaît, elle doit l'être.
- **Le balayage des temporaires** (§6.2) n'a lieu qu'à l'acquisition d'un
  verrou. Un verrou qui n'est plus jamais pris (un agent archivé) garde ses
  éventuels débris ; `inventory.ts` les exclut de la sauvegarde, ce qui est la
  bonne réponse pour un répertoire qu'on ne rouvre plus.
- **`phase3-e2e` et ses sœurs restent gated** (§6.4). Rien ne garantit qu'une
  autre de leurs assertions ne décrive pas une surface d'hier ; seule leur
  exécution le dit, et elle est billée. C'est une contrainte assumée, pas un
  défaut à corriger : y substituer un simulacre reviendrait à supprimer la
  seule preuve que ces chemins fonctionnent vraiment.
