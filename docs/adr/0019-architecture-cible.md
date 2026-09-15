# ADR-0019 — Architecture cible : couches nommées, paquet `fleet`, décomposition du runtime, contrat d'API typé, règles imposées par l'outillage

Statut : accepté le 2026-09-14. Constat de départ :
[`docs/architecture/audit-2026-09-14.md`](../architecture/audit-2026-09-14.md). Mise en œuvre :
[`docs/plans/architecture-migration.md`](../plans/architecture-migration.md). Règles résultantes :
[`ARCHITECTURE.md`](../../ARCHITECTURE.md).

## Contexte

Le dépôt a été construit en une semaine, avec des contrats (`@aziz/core`), une politique « aucun
mock », un modèle de menaces et dix-huit ADR — mais **sans architecture écrite comme règles ni
imposée par l'outillage**. L'audit du 2026-09-14 retient quatre défauts de structure :

- **A1** `AgentRuntime` : 5 427 lignes à `HEAD` (5 463 avec le correctif d'incident en cours), treize responsabilités, tous les incidents récents corrigés
  dedans ;
- **A2** `@aziz/cli` est à la fois racine de composition et bibliothèque ; `web` et `azizd`
  **recopient** cinq de ses fonctions pour ne pas remonter la flèche ;
- **A3** le contrat HTTP est recopié à la main dans `dashboard-ui` (1 634 lignes) sans vérification ;
- **A4** aucune règle inter-paquets, aucune borne de taille hors `packages/web`, aucune règle sur
  les ouvreurs SQLite ni `process.env` — ce que le code affirme en commentaire n'est vérifié nulle part.

L'ADR-0017 a montré la méthode qui marche ici : un découpage sans changer une réponse, un
garde-fou automatisé, une doc prouvée par un test. Cet ADR la généralise au dépôt entier.

## Décision

### 1. Les couches sont les paquets, et la direction est vérifiée

Pas de réorganisation en `domain/application/infrastructure` : les paquets existants **sont** les
modules, et leur granularité est bonne. On nomme quatre couches (L0 `core` ; L1 `company`,
`memory`, `workflows` ; L2 `agent-host` ; L3 `fleet`, `azizd`, `evals` ; L4 `web`, `cli`,
`dashboard-ui`) — une flèche va vers une couche inférieure ou égale, jamais supérieure, et le
graphe reste acyclique, on écrit le tableau des imports permis (`architecture/layers.json`, une seule copie lue par le
test et par ESLint), et on le vérifie depuis les `package.json` **et** depuis chaque import du
source, trouvé sur l'AST (statique, `import()`, `require`, `require.resolve`). Un `devDependency`
n'exempte que les fichiers de test, et au plus d'une couche vers le haut.

Écarté : la fusion de `company`/`memory`/`workflows` en un seul paquet « domaine » (ils n'ont
aucune raison de se connaître) ; des micro-services (un seul opérateur, une machine, aucun port
entrant — rien à distribuer).

### 2. Un paquet `@aziz/fleet` sous `cli`, `web` et `azizd`

Cause racine d'A2 : les lectures et écritures de `$AZIZ_HOME` qui ne sont pas celles d'un agent
(layout, `config.json`, liste des agents, état d'un hôte, socket hôte côté client, fils de
journal, `company.sqlite` côté opérateur) n'avaient **pas de paquet** ; elles étaient nées dans le
CLI et y sont restées quand le dashboard et `azizd` en ont eu besoin. `fleet` est ce paquet. Il
dépend de `core`, `company`, `memory`, `workflows` et `agent-host` ; il ne connaît ni commande ni
route. Les cinq copies documentées disparaissent ; `cli` réexporte les symboles déplacés depuis
leurs anciens chemins pendant une version.

Écarté : mettre ces fonctions dans `core` (il deviendrait le fourre-tout qu'il n'est pas :
`core` ne doit pas connaître le layout de `$AZIZ_HOME` au-delà de sa validation) ; les mettre dans
`agent-host` (un hôte n'a pas à connaître la flotte).

### 3. `AgentRuntime` devient un coordinateur de collaborateurs

L'API publique de `AgentRuntime` (constructeur, `start`, `shutdown`, `handleInbound`,
`drainInbox`, `enqueueSystem`, `runStandup`, `autonomyTick`, `resumeFromSuspension`, etc.) **ne
change pas** ; les 64 suites qui l'exercent ne sont pas modifiées. Ce qui change est l'intérieur :
chaque sujet devient un module de `packages/agent-host/src/runtime/` avec une interface
explicite, construit par le runtime et testé seul quand il est pur :

| Collaborateur         | Ce qu'il sort de `runtime.ts`                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SessionEnvironment`  | `sessionCredentials`, `gitIdentityEnv`, `sessionChildEnv`, `claudeTokenDelivery`, `mcpServerEnv`, `buildMcpConfig`, `writeMcpConfig`                                                                                                                                                                                                                           |
| `MemoryCoordinator`   | digest, rappel contextuel, consolidation, mémoire d'équipe, `memorySources`                                                                                                                                                                                                                                                                                    |
| `ApprovalNotifier`    | `notifyApproval`, `notifyApprovalByMail`, `handleApprovalClick`, boutons Slack                                                                                                                                                                                                                                                                                 |
| `AccountRequests`     | fenêtre glissante des `account_request` (fichier `account-requests.json`)                                                                                                                                                                                                                                                                                      |
| `PendingAsks`         | `rememberPendingAsk` / `consumePendingAsk`, répertoires de réponses de workflow                                                                                                                                                                                                                                                                                |
| `RateLimitSuspension` | `suspendForRateLimit`, `suspendTurnForRateLimit`, `resumeFromSuspension`, `isSuspendedNow`                                                                                                                                                                                                                                                                     |
| `StandupRetro`        | `standupNow`, `standupPath`, la rétro nocturne                                                                                                                                                                                                                                                                                                                 |
| `HostRequestHandlers` | `buildHandlers` devient une table de composition (`runtime/host-handlers.ts`, 64 lignes) sur **sept classes de domaine** (`runtime/handlers/{approval,channel,company,mail,memory,skills,workflow}-handlers.ts`, un `HostRequestHandlersDeps` commun) — le socket hôte est un protocole par familles de trames, comme les routes du dashboard sont par domaine |

Le tour lui-même (`runTurn`, `ambientTurn`, `drain`) reste dans `runtime.ts` jusqu'à ce que les
collaborateurs l'aient dégonflé ; il est le dernier à bouger, pas le premier.

Écarté : réécrire le runtime. Il porte trente incidents datés et leurs tests ; on déplace du code
vérifié, on n'en produit pas de nouveau.

### 4. Le contrat HTTP est un module de types purs, importé par l'UI

Cible : `packages/web/src/api/` regroupe les `*ApiResponse`, `Admin*Params`/`Admin*Result`,
`ThreadSummary`, `JournalVerifyStatus` — **sans aucun import `node:`** — et `@aziz/web` l'exporte
sous le sous-chemin `./api`. `dashboard-ui` déclare `@aziz/web` en devDependency et importe en
`import type`, que Vite efface : rien du graphe Node n'entre dans le bundle. Tant que le miroir
existe, un test de typage (`packages/web/src/api/contract-mirror.test-d.ts`, enforcé par
`pnpm typecheck:tests`, pas par vitest) prouve que les deux
copies sont **compatibles sur le fil**, dans le sens où la donnée circule : ce que le serveur
émet est lisible par l'UI (une réponse), ce que l'UI envoie est accepté par le serveur (une
requête). Pas l'identité textuelle : l'UI garde volontairement optionnels des champs qu'un
serveur plus ancien n'envoie pas, et un `?: X | undefined` en mémoire est un `?: X` en JSON.
La première exécution a trouvé 135 types communs, tous compatibles, et un seul écart réel
(`AdminCreateUserParams.createdBy`, tamponné par la route depuis le principal — documenté dans le
test). 39 types de l'UI (tout le domaine workflows, l'audit, les utilisateurs) n'ont **pas** de
type serveur nommé à comparer — leurs routes écrivent du JSON ad hoc — et restent hors contrat
jusqu'à ce que ces routes déclarent leur type de réponse (plan M1 étape 1b). Le test disparaît
avec le miroir.

Les deux règles serveur recopiées dans l'UI (motif de nom d'agent, rôle requis par action) sont
remplacées par une réponse du serveur (`/api/me` porte déjà les permissions) ou par l'export du
`const` depuis `@aziz/web/api`.

### 5. L'architecture est imposée par des tests et par ESLint

Un projet vitest `architecture` (répertoire `architecture/` à la racine, dans `pnpm test`, jamais
gated) porte : le graphe des paquets (`package.json` + imports source), le cliquet de taille
(`size-budget.json`, valeurs de départ = tailles actuelles, ne peuvent que baisser), les ouvreurs
SQLite autorisés, les lectures de `process.env` autorisées. ESLint ajoute `no-restricted-imports`
par paquet pour le retour immédiat dans l'éditeur. Chaque test d'architecture cite la règle
`[R-n]` qu'il vérifie ; les règles sans test sont dites telles dans `ARCHITECTURE.md` §5.

Écarté : `dependency-cruiser` ou `eslint-plugin-boundaries` — une dépendance de plus dans la
chaîne d'approvisionnement verrouillée (7 jours de quarantaine) pour un besoin que quatre-vingts
lignes de test couvrent avec des primitives Node.

## Conséquences

- Onze paquets ; `cli` n'est plus importé par personne en runtime ; les commentaires « copied
  rather than imported » disparaissent avec les copies.
- `runtime.ts` est passé de 5 427 à 2 512 lignes (huit collaborateurs le 2026-09-14, la porte
  de budget et les fonctions pures de prompts et de file le 2026-09-15) : la cible « sous 3 000 »
  est atteinte ; ce qui reste est la classe seule — cycle de vie, `drain`/`runTurn`/`ambientTurn`,
  livraison lintée. Son budget ne remonte pas (`architecture/size-ratchet.test.ts`).
- Un PR qui remonte une flèche, grossit un fichier au-delà de son budget, ouvre SQLite à la main
  ou lit `process.env` hors racine est **rouge**, avec le nom de la règle dans le message.
- Ce que cet ADR ne fait pas : il ne déplace pas le superviseur (`aziz watch`) hors du CLI — c'est
  la décision 2 de la phase 7 (`azizd` comme cible) qui dira où il vit ; il ne change aucun
  format de journal, aucun schéma SQLite, aucune route.
