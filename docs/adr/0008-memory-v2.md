# ADR-0008 — Mémoire v2 : signaux d'usage FTS5 plutôt qu'embeddings

## Statut

Accepté (lot « Mémoire v2 »). Étend ADR-0004, ne le remplace pas : `builtin-sqlite` reste le backend par défaut et `claude-mem` reste `planned`.

## Contexte

ADR-0004 a livré une mémoire persistante par agent (`memory.sqlite`, FTS5, `note`/`recall`/`digest`). Un an d'exploitation en a montré les trois limites :

1. **Elle est écrite mais presque jamais lue.** Le seul chemin de lecture est le digest de début de session : cinq leçons plus cinquante entrées récentes, injectées identiquement quel que soit le message auquel l'agent répond. Un agent qui a noté « Ana préfère les revues courtes » il y a trois mois ne le retrouve pas quand Ana lui écrit — la note existe, elle n'est simplement pas devant lui au bon moment. `recall()` existait dans le contrat mais aucun outil ne l'exposait au modèle.
2. **Elle grossit sans fin.** Rien ne supprime jamais une entrée. La rétro nocturne écrit une à trois leçons par jour et par agent ; au bout de six mois le scope `lessons` dit dix fois la même chose en dix formulations différentes, et le digest dépense son budget de tokens en répétitions.
3. **Rien n'est partagé.** Chaque agent apprend seul. Une décision d'entreprise (« les revues d'équipe se tiennent le mardi ») doit être répétée à chacun, et chacun peut en garder une version divergente.

Deux familles de réponses pour le problème de rappel (point 1) :

- **A. Embeddings.** Indexer chaque note par un vecteur, chercher par similarité cosinus. C'est l'état de l'art de la recherche sémantique, et cela retrouverait « revues courtes » à partir de « relecture rapide ».
- **B. Signaux d'usage.** Garder la recherche lexicale FTS5 déjà en place et la pondérer par ce que le système observe réellement : la fraîcheur d'une note, le nombre de fois qu'elle a été utile, et l'épinglage explicite d'un humain.

## Décision

**Option B.** La mémoire v2 est entièrement bâtie sur FTS5 plus des signaux d'usage, sans aucun embedding.

1. **Colonnes de signaux, migration idempotente et sans perte.** `entries` gagne `created_at`, `last_recalled_at`, `recall_count`, `source` (`agent|retro|system`) et `pinned`. Une base v1 est migrée à l'ouverture : `ALTER TABLE ADD COLUMN` pour chaque colonne absente, `created_at` rétro-rempli depuis `updated_at` (la seule valeur honnête disponible), et — pour le scope `team`, que la contrainte `CHECK` d'origine refuse — reconstruction de la table avec ses `rowid` préservés puis `INSERT INTO entries_fts VALUES('rebuild')`. Aucune ligne n'est perdue, et rouvrir une base déjà migrée ne fait rien.

2. **Classement mixte, comparable entre bases.** `search()` combine `-bm25` (pertinence), `1 / (1 + âgeEnJours)` (fraîcheur, décroissance bornée et monotone) et `ln(1 + recall_count)` (utilité prouvée, sous-linéaire : une note rappelée cent fois est utile, pas cent fois plus utile qu'une note rappelée une fois). `pinned` n'entre PAS dans le score : c'est une étape de tri à part, pour qu'une décision humaine ne puisse jamais être noyée par une accumulation de signaux machine. Le score étant borné et sans état global, il est comparable d'une base à l'autre — fusionner la mémoire propre et la mémoire d'équipe est un simple tri.

3. **Trois chemins de lecture, pas un.** L'outil MCP `memory_recall` (rappel explicite, borné à 10 entrées et 200 caractères de requête), le rappel contextuel automatique injecté à chaque tour (`memory.context_recall`, désactivable, plafonné en entrées et en tokens), et le digest de début de session — désormais ordonné épinglées, puis leçons les plus rappelées, puis entrées récentes.

4. **Seul le rappel EXPLICITE compte.** Le rappel contextuel automatique n'incrémente jamais `recall_count`. Compter une injection automatique rendrait auto-renforçante toute note qui contient des mots fréquents : le classement convergerait vers ce qui est déjà injecté plutôt que vers ce qui s'est révélé utile. C'est la décision la plus contre-intuitive de cet ADR et la plus importante.

5. **Consolidation nocturne déterministe, sans LLM.** Après la rétro : fusion des doublons de contenu (normalisation minuscules / ponctuation / espaces) en gardant la survivante épinglée ou la plus récente — qui hérite du `recall_count` total du groupe —, puis éviction au-delà de `memory.max_entries_per_scope` (défaut 200) : jamais une épinglée, le `recall_count` le plus faible d'abord, puis les plus anciennes. Aucun modèle, donc aucun coût, aucune non-déterminisme, et une preuve possible contre un vrai fichier.

6. **Oubli asymétrique.** `memory_forget` est offert à l'agent, mais une note épinglée par un humain lui est refusée (seul `aziz memory unpin` rouvre cette porte), et le scope `team` lui est refusé entièrement.

7. **Mémoire d'équipe sous approbation.** Le scope `team` vit dans `$AZIZ_HOME/memory/team.sqlite`, partagé. La LECTURE est libre (rappel, digest, `memory_recall`, préfixe `[team]`). L'ÉCRITURE passe par le gate d'approbation, exactement comme `mail_send` : une note d'équipe est lue par tous les collègues au début de chaque session, donc la conclusion erronée d'un agent deviendrait la prémisse de toute l'entreprise. Fail-closed sans gate. L'indisponibilité du fichier partagé est journalisée (`memory.team.unavailable`) et jamais fatale : l'agent continue avec sa mémoire propre.

## Pourquoi pas les embeddings

Le meilleur rapport efficacité/coût, **ici et maintenant**, penche nettement du côté des signaux d'usage :

- **Contrainte de projet dirimante.** AZIZ n'appelle aucun service externe et n'utilise jamais de clé d'API : un embedding distant est exclu par construction. Un embedding local implique de télécharger et d'exécuter un modèle (des centaines de Mo, une inférence par écriture ET par recherche) — c'est une dépendance lourde dans le chemin critique de chaque tour, exactement ce qu'ADR-0004 a refusé pour `claude-mem`.
- **Le problème observé n'était pas la pertinence lexicale.** Les notes sont écrites par le même agent qui les relira, dans son propre vocabulaire, sur son propre domaine : le recouvrement lexical entre une question et la note qui y répond est élevé. Ce qui manquait n'était pas « trouver la note malgré des mots différents », c'était **chercher tout court**, au bon moment, et **oublier** ce qui ne sert plus. Un index vectoriel n'aurait résolu ni le point 2 ni le point 3.
- **Coût marginal quasi nul.** Cinq colonnes, un tri en mémoire sur au plus quelques dizaines de candidats, zéro token, zéro dépendance ajoutée à `stack.lock.json`. Un index vectoriel demanderait un stockage parallèle, une reconstruction à chaque écriture et une stratégie de ré-indexation à chaque changement de modèle.
- **Les signaux d'usage sont explicables.** Un opérateur peut lire `recall_count`, `last_recalled_at` et `pinned` dans le dashboard et comprendre pourquoi une note est remontée. Une distance cosinus ne se débogue pas depuis une interface d'exploitation.

## Ce qui déclencherait l'ajout d'embeddings locaux

Cet ADR n'est pas un refus définitif. Trois signaux, mesurables sur le journal, justifieraient d'y revenir :

1. **Des échecs de rappel lexicaux répétés** : des `memory.recall` avec `count: 0` suivis d'un `memory_note` qui réécrit une note déjà présente sous d'autres mots. Le rapport « rappels vides / rappels totaux » est calculable depuis le journal d'audit sans instrumentation supplémentaire.
2. **Un corpus au-delà de ce que bm25 discrimine** : plusieurs milliers d'entrées par agent, où la moitié des requêtes ramènent le plafond de 10 résultats — signe que le classement lexical ne sépare plus.
3. **Du multilingue réel** : des notes écrites en français rappelées depuis des messages en anglais (ou l'inverse). FTS5 ne fait aucun lien entre « réunion » et « meeting », et aucun réglage de pondération ne le fera.

Le jour venu, l'ajout est additif : une colonne d'embedding, un modèle local pinné dans `stack.lock.json`, et un quatrième terme dans `blendScore`. Le contrat `MemoryBackend` et les trois chemins de lecture ne changent pas.

## Conséquences

- **Le contrat `MemoryBackend` reste tenu.** Les nouveaux champs de `MemoryEntry` sont tous optionnels : une implémentation antérieure (un futur `ClaudeMemBackend`) le satisfait toujours. Les capacités v2 (`search`, `forget`, `setPinned`, `consolidate`, `stats`) vivent sur la classe concrète `SqliteMemoryBackend`, pas sur l'interface figée.
- **`MemoryScope` gagne `'team'`** — extension additive, chaque scope existant garde son sens et son stockage.
- **Le prompt de tour grandit d'un bloc borné** (`<memory_context>`, 600 tokens par défaut). C'est le coût assumé du point 1 ; il est configurable et désactivable par agent.
- **La rétro passe de 3 à 6 tours** : vérifier qu'une leçon existe déjà coûte un tour, et une rétro à court de tours écrirait précisément les doublons que la vérification évite.
- **La mémoire d'équipe n'est PAS consolidée par la rétro nocturne** : elle est partagée, et chaque hôte lançant son propre cron sur le même fichier les ferait s'évincer mutuellement. Un humain la consolide explicitement (`aziz memory consolidate team`).
- **Le contenu d'une note n'entre jamais dans le journal ni dans l'audit admin** : seuls la portée, la clé et des compteurs. Une note peut citer du texte écrit par un tiers.
