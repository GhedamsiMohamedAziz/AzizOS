# ADR-0011 — Sauvegarde, restauration et mise à jour : une archive vérifiable, un registre de migrations, aucun bouton dangereux à distance

## Statut

Accepté. Étend la phase 6 (superviseur `aziz watch`, dashboard) et la phase 8 (alertes). Ne remplace aucun ADR ; complète ADR-0002 (chaîne d'approvisionnement : aucune dépendance nouvelle) et ADR-0009 (utilisateurs et rôles, qui décide qui peut cliquer).

Couvre : `aziz backup create|verify|restore|list`, le bloc `backup:` de `config.json` exécuté par `aziz watch`, `aziz upgrade [--check] [--to] [--dry-run]`, `aziz migrations`, et les cartes « Sauvegardes » et « Version » du dashboard.

## Contexte

AZIZ tourne sur **la machine du client** (directive utilisateur, phase 7 : pas de VPS). Tout ce qui compte vit dans un seul répertoire, `$AZIZ_HOME` : les définitions d'agents, leurs coffres `age`, leurs journaux d'audit chaînés en HMAC, la base `company.sqlite` (objectifs, tâches, dépenses), les mémoires, les workflows, les comptes du dashboard.

Trois scénarios n'avaient aucune réponse :

1. **la machine meurt.** Aucune copie de `$AZIZ_HOME` n'existait, et un `tar -czf` naïf aurait produit une archive inutilisable : les bases sqlite sont en mode WAL, et les copier octet à octet pendant qu'un hôte écrit donne une base corrompue au premier `PRAGMA integrity_check`.
2. **l'opérateur se trompe.** Un `aziz agent archive` de trop, une politique écrasée, un `users.json` cassé : rien ne permettait de revenir en arrière.
3. **AZIZ est mis à jour.** Un `git pull && pnpm build` sur une flotte vivante casse les hôtes en marche, ne migre rien explicitement, et n'a aucun retour arrière si le build échoue.

## Décisions

### 1. Le format d'archive : `tar.gz` standard, écrit en interne, sans dépendance nouvelle

L'archive est un `.tar.gz` POSIX (ustar) qu'un `tar -tzf` quelconque sait lister. Elle contient `manifest.json` à la racine puis l'arbre sauvegardé sous `home/`.

Trois candidats ont été pesés :

- **une bibliothèque npm** (`tar`, `tar-stream`) : rejetée. `stack.lock.json` épingle chaque dépendance, et l'artefact dont le métier est d'être **encore lisible dans deux ans** ne doit pas dépendre d'un paquet encore installable dans deux ans.
- **le `tar` système via `execFile`** : rejeté. BSD tar (macOS, la machine de l'opérateur) et GNU tar (les conteneurs Linux visés par `install.sh`) divergent sur les options qui comptent ici (`--transform`/`-s`, `--no-recursion`, l'interaction de `-C` avec les chemins absolus). Le code aurait dû se brancher par plateforme, et **l'archive aurait différé par plateforme**.
- **un écrivain ustar interne + `node:zlib`** : retenu. Une seule implémentation, identique partout, ~200 lignes, testable jusqu'à la corruption d'un octet choisi (`packages/cli/src/backup/tar.ts`). Le résultat reste un `.tar.gz` ordinaire : aucun enfermement dans un format privé.

Portée volontairement étroite : **fichiers réguliers uniquement**. Aucun répertoire n'est stocké (la restauration les recrée en `0700`, l'invariant que `ensureAzizHome`/`ensureAgentLayout` imposent déjà — enregistrer un mode ne servirait qu'à pouvoir en restaurer un **plus faible**), et aucun lien symbolique (rien dans l'inventaire n'en est un, et une archive capable d'en matérialiser un est une archive capable d'écrire hors de la racine de restauration).

### 2. Les bases sqlite sont _photographiées_, jamais copiées

Chaque `.sqlite` est lu par une connexion en lecture seule et réécrit par `VACUUM INTO`, qui replie le WAL dans un fichier unique et cohérent. Les fichiers `-wal` / `-shm` sont donc **exclus** de l'archive : ce n'est pas un oubli, c'est la conséquence de la technique.

Un détail décide de la justesse : la connexion **ne passe pas `immutable=1`**, contrairement au lecteur du dashboard. Ce drapeau dit à SQLite que le fichier ne changera pas sous la main — ce qui lui fait **ignorer le `-wal`**. Pour un dashboard c'est exactement bien ; pour une sauvegarde cela omettrait silencieusement toutes les transactions validées depuis le dernier checkpoint, et produirait une archive périmée qui a l'air parfaitement saine (`packages/cli/src/backup/sqlite-open.ts`).

### 3. L'inventaire est exhaustif _et_ refuse de deviner

`inventory.ts` classe chaque fichier de `$AZIZ_HOME` en trois : inclus (avec une catégorie), exclu (avec une raison), ou **inconnu**. Un fichier inconnu fait échouer le test d'inventaire, qui tourne sur un `$AZIZ_HOME` réel après un scénario complet.

C'est le garde-fou : une sauvegarde qui rate silencieusement un fichier ajouté dans six mois est **pire** que pas de sauvegarde — elle restaure, elle a l'air saine, et le manque se découvre le jour où il compte. Toute nouvelle écriture dans le home casse ce test jusqu'à ce qu'un humain tranche, délibérément, de quel côté elle tombe.

Ce qui n'est **pas** sauvegardé, et pourquoi :

| Exclu                                     | Raison                                                                                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `agents/*/workspace/`                     | clone git de travail : reproductible depuis son distant, et de loin le plus gros objet du home. Ce qui n'y est pas poussé n'a jamais été durable.            |
| `cache/`                                  | reconstructible par définition (aujourd'hui : la liste des canaux Slack).                                                                                    |
| `*.pid`, `*.sock`, `*.lock`, `host.token` | artefacts de vivacité : ils décrivent les processus de la machine sauvegardée. Les restaurer ferait revendiquer à un home neuf des hôtes qui n'existent pas. |
| `*.sqlite-wal`, `*.sqlite-shm`            | voir décision 2.                                                                                                                                             |
| journaux texte (`host.log`, `watch.log`)  | sauf `--with-logs`.                                                                                                                                          |

### 4. La clé du coffre est _dans_ l'archive — donc l'archive est un secret

`agents/<nom>/identity/age.key` est l'identité age qui déchiffre `secrets.age` (jetons Slack, clé de l'App GitHub, **et la clé HMAC du journal d'audit**). Elle vit à l'intérieur de `$AZIZ_HOME`.

La sauvegarde **doit** l'inclure : `secrets.age` voyage tel quel, toujours chiffré, et sans la clé à côté le coffre est irrécupérable — la « restauration » rendrait un agent incapable de parler à quoi que ce soit et dont le journal ne serait plus vérifiable.

La conséquence est assumée et dite à chaque exécution : **une archive sans `--encrypt` est une copie en clair de tous les secrets de la flotte.** `aziz backup create --encrypt --recipient age1...` chiffre l'archive entière pour une clé publique fournie par l'humain, en réutilisant la bibliothèque `age-encryption` déjà épinglée (`packages/core/src/age-blob.ts`). Le fichier est écrit en `0600` dans les deux cas.

L'identité de déchiffrement n'est **jamais** cherchée automatiquement : elle appartient à l'opérateur qui a choisi le destinataire. Aller la chercher dans le home serait circulaire — elle est dans l'archive.

### 5. Un journal dédié, `backup-audit.ndjson`, et non `admin-audit.ndjson`

Le lot demandait de journaliser dans `admin-audit.ndjson`. C'est refusé, pour une raison de correction.

Ce fichier a **un seul écrivain légitime** et ce n'est pas celui-là : le processus `aziz dashboard` vivant garde un unique `FileEventJournal` ouvert dessus pour toute sa durée de vie (`ensureAdminJournal`), avec la tête de chaîne en mémoire. Un second processus qui appende derrière son dos laisse cette tête périmée, et la ligne d'audit suivante du dashboard part avec un `prevHash` faux — cassant silencieusement la piste dont le métier est d'être incassable. C'est exactement la forme de l'incident 2026-09-07 (deux hôtes, un journal), et `aziz journal rotate` existe parce que ce n'est **pas** réparable sur place.

Les sauvegardes ont donc leur propre journal chaîné, `$AZIZ_HOME/backup-audit.ndjson` (clé `backup-hmac.key`), écrit par une instance **neuve à chaque append** (elle relit la tête sur le disque) et sérialisé entre processus par le verrou `backup.lock`. La route du dashboard, elle, enregistre **en plus** `admin.backup.create` dans sa propre piste par son propre écrivain. Les deux pistes restent mono-écrivain et les deux restent vraies.

### 6. Vérifier, c'est quatre questions — et chacune nomme le fichier fautif

`aziz backup verify` répond séparément à :

1. **intégrité** : chaque fichier du manifeste est présent, à la bonne taille, et hache vers le sha256 enregistré. Les fichiers présents dans l'archive mais **absents** du manifeste sont signalés aussi : une archive à laquelle on a ajouté quelque chose n'est pas l'archive qui a été faite.
2. **journaux** : chaque `.ndjson` repasse par `verifyJournalLines` (`@aziz/web`) — la _même_ vérification hash + HMAC que `aziz journal verify` et le dashboard — avec la clé qui a voyagé dans l'archive. C'est ce qui sépare « les octets ont survécu » de « l'histoire n'a pas été réécrite ».
3. **sqlite** : `PRAGMA integrity_check` sur chaque photographie.
4. **version** : une archive d'un AZIZ **plus ancien** est normale et restaurable ; une archive d'un AZIZ **plus récent** est le cas qui mérite qu'on crie.

« L'archive est corrompue » n'est pas une phrase actionnable ; `agents/leo/state/audit.ndjson : sha256 différent de celui du manifeste` l'est.

### 7. Restaurer : vérifier d'abord, échanger par `rename`, revenir en arrière si ça casse

Trois règles, dans cet ordre :

1. **rien n'est restauré sur une flotte vivante.** Un hôte en marche possède son journal et ses bases ; échanger ces fichiers sous lui est la façon de casser une chaîne HMAC. Des pidfiles vivants dans le home **cible** sont un refus ; `--force` n'existe que pour l'opérateur qui a déjà tout arrêté.
2. **on vérifie avant d'échanger.** Tout est matérialisé dans un répertoire de transit _à l'intérieur_ du home cible, et chaque journal restauré est vérifié en chaîne **et** confronté à la tête enregistrée dans le manifeste, chaque base passe `integrity_check` — le tout **avant** qu'un seul fichier existant soit touché. Une archive trafiquée est refusée pendant que le home courant est encore intact.
3. **l'échange est un `rename`.** Chaque unité de restauration (un répertoire d'agent entier, un répertoire de flotte, ou un fichier de premier niveau) est déplacée en place par `rename`, atomique au sein d'un système de fichiers. L'ancien est mis de côté d'abord et n'est supprimé qu'une fois **toutes** les unités posées ; un échec en cours de route remet en place chaque unité déjà déplacée.

Le grain « une unité par agent » est ce qui rend `--agents leo` possible : remettre un employé sans toucher au reste de l'entreprise.

Restaurer `agents/leo` **remplace** ce répertoire : un fichier présent dans la cible et absent de l'archive disparaît. C'est le sens de « restaurer » — « comme c'était », pas « fusionner ». C'est aussi pourquoi les artefacts de vivacité exclus par l'inventaire ont disparu après une restauration sans une ligne de code dédiée : ils n'étaient pas dans l'archive, donc la nouvelle unité ne les contient pas, et le prochain `aziz deploy` en fabrique de neufs.

### 8. La planification vit dans `aziz watch`, pas dans un workflow

Un workflow fait travailler des agents ; il a besoin d'une flotte saine. La sauvegarde est ce qu'un opérateur veut **le plus** quand la flotte ne l'est pas — l'y adosser serait à l'envers.

`aziz watch` est déjà résident, déjà sous launchd, déjà l'unique écrivain de ses journaux, et tique déjà toutes les 15 s. Un bloc `backup:` dans `config.json` (`cron`, `keep`, `out`, `encrypt_to`, `timezone`) y ajoute une comparaison par tick et aucune pièce mobile nouvelle. Le cron passe par `croner`, **le seul** analyseur cron du dépôt (ADR-0010, décision « un seul dialecte »).

Deux choix de sûreté :

- la lecture du bloc **échoue fermée** : un cron invalide ou un `out` manquant donne « pas de planification » + une alerte `warn`, jamais une interprétation approximative. Un cron mal tapé qui deviendrait « toutes les minutes » remplirait un disque.
- `keep` est **plancher à 1**. Une rétention qui supprime la dernière sauvegarde survivante n'est pas une politique de rétention, c'est une perte de données avec un horaire.
- le premier tick après l'apparition d'un bloc `backup:` **ne déclenche pas** : il pose l'horodatage de référence. La réponse honnête à « une occurrence a-t-elle été manquée ? » quand rien n'a jamais tourné est « non ».

### 9. `aziz upgrade` : sauvegarder d'abord, migrer après le build, redémarrer un par un

L'ordre est la décision :

0. **refus si l'arbre git est sale.** Une mise à jour qui doit `checkout` par-dessus des modifications locales les perd ou échoue à mi-chemin.
1. **sauvegarde avant tout.** Chaque étape suivante devient réversible de la seule façon qui compte : depuis une archive vérifiable. L'archive est **conservée quoi qu'il arrive**, succès compris.
2. `git fetch --tags` puis `checkout` du tag (par défaut le plus récent).
3. `pnpm install --frozen-lockfile` puis `pnpm build`. `--frozen-lockfile` parce qu'une mise à jour n'est pas le moment de découvrir une dépendance flottante.
4. **migrations** (§10), après le build pour qu'elles tournent avec le **nouveau** code, avant tout redémarrage pour qu'aucun hôte n'ouvre une base à moitié migrée.
5. **redémarrage ordonné** : le superviseur, puis chaque hôte **un par un**. Jamais tous à la fois — une flotte qui redémarre simultanément est une flotte où un mauvais build fait tout tomber avant que quiconque le remarque, et où N hôtes se disputent `company.sqlite` au démarrage.
6. `aziz doctor` à la fin, **imprimé comme instruction** plutôt qu'exécuté : le verdict de doctor appartient à un humain qui le lit, pas à un code de sortie enterré dans une mise à jour.

**Rollback** : si l'install, le build ou les migrations échouent, le dépôt revient au commit précédent, est rebuild dessus, et la flotte y est redémarrée. Si le rollback lui-même échoue, la commande le dit fort et pointe l'archive : l'instruction honnête est alors `aziz backup restore`, pas une nouvelle tentative automatique.

Le dashboard n'est **pas** redémarré par la commande : c'est un serveur sans état propre, et le seul moyen de le relancer est un job launchd que l'opérateur a peut-être installé — deviner serait soit un non-événement déguisé en action, soit un `launchctl` visant un service qui surveille un **autre** `$AZIZ_HOME`.

### 10. Un registre de migrations qui _recense_ ce qui existait déjà

AZIZ se migrait déjà, implicitement : `SqliteMemoryBackend` ajoute ses colonnes v2 et reconstruit le `CHECK` de `scope` à l'ouverture, `WorkflowStore` crée `engine_state`, `users.json` porte `version: 1`. Cela marche parce que chacun de ces fichiers a un propriétaire qui l'ouvre. Cela cesse de marcher dès qu'un changement concerne un fichier que **personne** n'ouvre sur le chemin de mise à jour — et c'est invisible : un opérateur n'a aucun moyen de voir ce qui a changé dans son home.

`packages/cli/src/upgrade/migrations.ts` fait deux choses. Il **recense** les quatre migrations implicites (entrées `legacy: true`), pour que `migrations.json` décrive l'histoire complète d'un home plutôt qu'une liste qui commence vide en prétendant que rien n'a précédé. Et il donne à tout changement **futur** un seul endroit où vivre, avec les deux propriétés qui rendent une mise à jour sûre :

- **idempotent** : `run()` deux fois == `run()` une fois. Le test le prouve en passant le registre entier deux fois sur un home réel.
- **décidable** : `appliesTo()` inspecte le **home**, pas le registre. Une migration dont l'effet est déjà là répond « non applicable » même si `migrations.json` a été perdu — c'est ce qui fait du registre une trace, et non une source de vérité qui pourrait diverger du réel.

### 11. Aucune restauration ni mise à jour depuis l'interface

Le dashboard reçoit deux cartes en lecture (« Sauvegardes », « Version ») et **un seul** bouton mutant, « Sauvegarder maintenant ». Pas de bouton « Restaurer », pas de bouton « Mettre à jour ».

Ce n'est pas de la prudence décorative :

- une restauration **remplace** des répertoires entiers et exige que la flotte soit arrêtée. Un bouton distant qui fait cela dépend de la personne qui clique pour avoir déjà arrêté ce qu'il faut — une condition qu'une page web ne peut ni vérifier de façon fiable ni imposer.
- une mise à jour **arrête et relance chaque hôte**, y compris le superviseur, et peut échouer en plein milieu. La page qui l'a lancée est servie par un processus que l'opération peut faire disparaître : au moment où l'opérateur a le plus besoin de voir ce qui se passe, il n'a plus rien à regarder.
- les deux nécessitent, en cas d'échec, un accès à la machine. Offrir le déclenchement à distance sans offrir le rattrapage à distance est un piège.

Les deux cartes renvoient donc au RUNBOOK, et le disent.

## Conséquences

- Un nouveau fichier dans `$AZIZ_HOME` casse le test d'inventaire tant qu'un humain n'a pas tranché. C'est voulu et c'est le cœur du lot.
- L'archive est un secret tant qu'elle n'est pas chiffrée : la documentation, la sortie de la commande et la carte du dashboard le répètent.
- `aziz upgrade` ne sait mettre à jour qu'une installation issue d'un `git clone` (ce que fait `install.sh`). Une installation copiée à la main est refusée avec un message qui le dit.
- RPO / RTO attendus : voir la section « Sauvegarde et restauration » du RUNBOOK.

## Alternatives écartées

- **`rsync` / Time Machine du répertoire** : ne résout ni la cohérence sqlite, ni la preuve d'intégrité des journaux, ni la question de la clé age.
- **Sauvegarder en arrêtant la flotte** : correct mais inutilisable — personne ne sauvegarde une flotte qu'il faut arrêter, donc personne ne sauvegarde.
- **Chiffrement obligatoire** : rejeté. Il ferait dépendre la sauvegarde de la présence d'une clé de recouvrement le jour de l'installation, c'est-à-dire au moment où l'opérateur en a le moins. Le défaut est en clair, `0600`, avec un avertissement à chaque exécution.
- **`user_version` sqlite comme numéro de schéma** : rejeté parce qu'AZIZ ne s'en sert pas — les migrations existantes se décident par la **forme** (`PRAGMA table_info`). Le manifeste enregistre à la place une empreinte de schéma (le sha256 des `sqlite_master.sql` triés), qui est vraie.
