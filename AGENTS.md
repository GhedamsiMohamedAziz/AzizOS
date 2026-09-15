# AGENTS.md — comment travailler dans ce dépôt

Pour un développeur comme pour un agent IA. Ce fichier dit **comment** ; [`ARCHITECTURE.md`](ARCHITECTURE.md)
dit **où** et **pourquoi**. Lisez les deux avant la première ligne.

## 1. Ordre de lecture

1. `ARCHITECTURE.md` — couches, direction des dépendances, règles `[R-n]`.
2. `docs/adr/` — la décision la plus récente qui touche votre sujet ; l'ADR-0018 et l'ADR-0019
   pour la dette structurelle et l'architecture cible.
3. `docs/plans/architecture-migration.md` — ce qui est en cours de déplacement ; ne pas ajouter
   de code à un endroit que le plan est en train de vider.
4. `docs/security/threat-model.md` — avant d'ouvrir une route, une commande, une variable, un fichier.
5. Le `index.ts` du paquet que vous touchez : c'est sa surface publique, rien d'autre ne l'est.

## 2. Commandes

```
pnpm install --frozen-lockfile      # ignore-scripts=true : rien ne s'exécute à l'installation
pnpm build                          # tsc -b (références de projet)
pnpm typecheck:tests                # les tests compilent contre les interfaces qu'ils exercent
pnpm lint && pnpm format:check
pnpm vitest run --project unit --coverage.enabled=false      # rapide, gratuit, ~2 min
pnpm test                           # tout, couverture ≥ 80 % ; le projet claude-serial est FACTURÉ
pnpm verify                         # la porte unique de CI -- inclut `pnpm test`, donc claude-serial :
                                    # réservé à CI et à l'opérateur, jamais lancé par un agent de sa propre initiative
```

Les tests d'architecture sont dans `architecture/` et font partie de `pnpm test`. Ils sont
gratuits et rapides : lancez-les seuls avec `pnpm vitest run --project architecture`.

Docker doit tourner pour les suites `azizd` ; `claude` et `gh` authentifiés pour les e2e réels.
Sans eux, ces suites sont **skip**, pas rouges — sauf les quatre de `azizd` qui construisent une
image : elles échouent si le daemon est absent.

## 3. Où va mon code ? (table de décision)

| Je veux…                                                            | Ça va dans…                                                                                          |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| un contrat, un schéma, une règle sans I/O que tout le monde partage | `packages/core`                                                                                      |
| une règle d'entreprise (tâche, budget, objectif)                    | `packages/company`                                                                                   |
| quelque chose que l'agent fait pendant une session                  | `packages/agent-host` (sous-répertoire du sujet ; `runtime/` pour un collaborateur d'`AgentRuntime`) |
| lire ou écrire `$AZIZ_HOME` depuis le CLI **et** le dashboard       | `packages/fleet`                                                                                     |
| une route HTTP                                                      | `packages/web/src/routes/<domaine>.ts` + `docs/web/routes.md` + le type dans `web/src/api/`          |
| l'implémentation d'une mutation admin                               | `packages/cli/src/admin-actions/<domaine>.ts` (le port est dans `web/src/admin-actions.ts`)          |
| une commande `aziz …`                                               | `packages/cli/src/commands/<commande>.ts`, enregistrée dans `main.ts`                                |
| un écran du dashboard                                               | `packages/dashboard-ui/src/features/<domaine>/` ; types via `import type` depuis `@aziz/web/api`     |
| une fonction qu'un paquet plus bas doit aussi appeler               | **elle descend** ; jamais une copie                                                                  |

Si aucune ligne ne correspond, ce n'est pas un signal pour créer `utils/` : c'est un signal pour
écrire trois lignes dans un ADR et demander.

## 4. Ce qui fait échouer un PR (et pourquoi vous ne devez pas contourner)

- Un import qui remonte une couche (`web` → `cli`, `core` → n'importe quoi), y compris par `import()`
  ou `require.resolve()` : `package-graph.test.ts`.
  La solution est de déplacer la fonction vers le bas, pas d'ajouter une devDependency.
- Un fichier qui dépasse son budget de lignes : `size-budget.test.ts`. La solution est de
  scinder, pas d'éditer `size-budget.json` vers le haut. Baisser un budget est toujours accepté.
- Un `new DatabaseSync` hors des ouvreurs déclarés : `sqlite-openers.test.ts`.
- Un `process.env` hors des racines de composition : `env-reads.test.ts`.
- Une route absente de `docs/web/routes.md`, ou dont le rôle documenté n'est pas celui calculé :
  `routes-inventory.test.ts`.
- Un type du miroir UI qui n'est plus compatible sur le fil avec le serveur : `contract-mirror.test-d.ts` (au typecheck, pas sous vitest).
- Un mock (`vi.mock`, `vi.fn` qui remplace un service, faux serveur), un `.only`, un `TODO` laissé
  comme livraison. Un `skipIf` sur une ressource absente (Docker, `claude`, `gh`) et un `vi.spyOn`
  sur `stdout`/`stderr` sont légitimes.
- Un secret, une action non épinglée par SHA, une dépendance de moins de 7 jours.

## 5. Règles de travail

- **Un lot = une cause racine.** Le commit dit ce qui a été supprimé autant que ce qui a été
  ajouté. Style : `type(scope): sujet en français` (`fix(dashboard): …`, `docs(ADR): …`,
  `refactor(agent-host): …`).
- **Un test d'incident porte sa date** (`incident 2026-09-14 -- …`) et affirme le comportement.
- **Ne jamais toucher le vrai `~/.aziz`** depuis un test ou un script de développement ; la flotte
  réelle tourne depuis `~/aziz-release/<commit>`, l'arbre de travail n'est pas « live ».
- **Un refactor ne change aucune réponse** : si un test doit changer, c'est que le comportement a
  changé, et l'ADR le dit test par test (modèle : ADR-0018 « Tests modifiés, et pourquoi »).
- **Compatibilité des surfaces publiques** : un symbole déplacé reste réexporté depuis son ancien
  chemin pendant une version, avec un commentaire qui pointe le nouveau.
- **Français pour l'humain, anglais pour la machine** (`[R-5]`).
- **Aucun mock** (`[R-39]`). Si le vrai service coûte, le test est gated ; il n'est pas simulé.

## 6. Avant de dire « terminé »

```
pnpm build && pnpm typecheck:tests && pnpm lint && pnpm format:check
pnpm vitest run --project architecture --project unit --coverage.enabled=false
git diff --stat            # relire le diff, chercher les copies, les TODO, les `any`
```

Puis répondre par écrit, dans le message de commit ou l'ADR : quelle cause racine, quels fichiers,
ce qui a été supprimé, quels tests prouvent le comportement, ce qui reste ouvert.

## 7. Ce qu'un agent IA ne doit jamais faire seul

- Modifier `.github/workflows/ci.yml`, `pnpm-workspace.yaml`, `.npmrc`, `stack.lock.json` sans le
  dire explicitement dans le résumé.
- Supprimer un test, relâcher un seuil de couverture, ajouter une exception à un scan.
- Changer l'architecture d'authentification, le format d'un journal, ou un schéma SQLite sans ADR.
- Lancer un e2e facturé (`claude-serial`) sans que l'opérateur l'ait demandé.
- Écrire dans `~/.aziz`, relancer `aziz watch`, ou toucher la flotte réelle.
