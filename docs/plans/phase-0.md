# Phase 0 — Fondations et pile

## Objectif

Un monorepo vert (`pnpm verify`), le paquet `core` complet (schéma, politique, coffre, événements, interfaces), le faux Slack, la CI, et le socle documentaire (ARCHITECTURE, ADR 0001/0002, `stack.lock.json`).

## Décisions d'architecture (tranchées ici, détaillées en ADR)

1. **Monorepo pnpm workspaces**, TypeScript strict, ESM pur (`"type": "module"`), Node >= 20 (`engines`), build par `tsc -b` (project references). Pas de bundler en phase 0.
2. **Validation de schéma : zod v4** (types inférés, messages d'erreur exploitables, zéro codegen). `agent.yaml` parsé par `yaml`, validé par zod, exposé en type `AgentConfig`.
3. **Politique** : moteur de correspondance de motifs compatible avec la sémantique des règles de permission Claude Code (`Tool`, `Tool(cmd:*)`, glob sur arguments), ordre d'évaluation **deny > ask > auto > défaut(ask)**. Le défaut est `ask`, jamais `allow`. 40+ cas de test.
4. **Coffre** : chiffrement **age** via la lib TypeScript `age-encryption` (pas de binaire externe requis pour les tests) ; format : un fichier `secrets.age` par agent + clé d'identité sur disque hors repo. Interface `Vault` pour permettre un backend différent plus tard.
5. **Journal d'événements** : append-only, NDJSON signé par chaînage de hash (`prev_hash`), interface `EventJournal` ; backend fichier en phase 0, SQLite en phase 2.
6. **Interfaces** (contrats écrits avant toute implémentation) : `AccountBroker`, `ExecutionBackend`, `ChannelPort`, `MemoryBackend`, `Vault`, `EventJournal`.
7. **slack-fake** : implémentation en mémoire de `ChannelPort` + petit serveur d'inspection pour les tests e2e ; API modelée sur les besoins réels (post, thread, reactions, Block Kit actions), pas sur l'API Slack complète.
8. **`pnpm verify`** = `tsc -b` + eslint + prettier check + vitest + build + gitleaks (si binaire présent, sinon scan regex de secours + avertissement) + `scripts/scan-skills.mjs` (squelette en phase 0, brancher SkillSpector en phase 4).
9. **CI GitHub Actions** : job unique `verify` sur push/PR + job `docker-build` (squelette, images en phase 2).
10. **stack.lock.json** : liste des dépôts tiers retenus, version/commit, licence, statut de scan. En phase 0, seuls les dépôts effectivement consommés y figurent (`epinglés`), les autres sont `planned`.

## Découpage (fan-out)

| Lot     | Contenu                                                                                                                                                | Dépend de          |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| A (moi) | Scaffold racine : package.json, workspaces, tsconfig base, eslint, prettier, vitest, scripts verify/scan-skills, CI, .gitignore, squelettes de paquets | —                  |
| B       | `core` : schéma `agent.yaml` v2 (zod) + tests                                                                                                          | A                  |
| C       | `core` : moteur de politique + 40 cas de test                                                                                                          | A                  |
| D       | `core` : coffre age, journal d'événements, interfaces                                                                                                  | A                  |
| E       | `slack-fake` + tests                                                                                                                                   | A, interfaces de D |
| F       | Docs : ARCHITECTURE.md, ADR-0001, ADR-0002, stack.lock.json, SECURITY.md squelette                                                                     | —                  |

B, C, D, E, F en parallèle après A. Contrat d'interfaces écrit dans A (fichier `packages/core/src/interfaces.ts` avec signatures figées) pour éviter les conflits.

## Critères de fin

- `pnpm verify` vert en local.
- CI définie (verte au premier push).
- `stack.lock.json` présent avec licences.
- Revue en deux étapes (conformité au plan, puis qualité) par un sous-agent n'ayant pas écrit le code.
- `state.json` et `lessons.md` mis à jour ; commit sur `main`.

## Révision 2 (après revue critique + directive utilisateur)

**Directive utilisateur (prioritaire sur la spec) : « on ne mocke rien ».** Le paquet `slack-fake` est **supprimé** du plan. Les tests unitaires exercent les vraies implémentations (crypto age réelle, FS réel) ; les tests d'intégration Slack/GitHub/Anthropic exigeront de vrais jetons, demandés groupés en phase 1. Le lot E est retiré ; `ChannelPort` reste, sa seule implémentation sera le vrai adaptateur Slack Bolt (phase 1).

Corrections exigées par la revue, intégrées :

1. **`verify` unifié** : `build → lint → format:check → test → scan:secrets → scan:skills`. `scan:secrets` = gitleaks ; le fallback regex est refusé en CI (`process.env.CI` → exit 1) ; la CI installe gitleaks épinglé.
2. **Politique — sémantique complète** : précédence inter-tier deny > ask > auto > défaut **ask** ; intra-tier : toute correspondance deny gagne, sinon toute correspondance ask, sinon auto (l'ordre de déclaration est indifférent). **Décomposition shell** pour `Bash(...)` : la commande est découpée sur `&&`, `||`, `;`, `|` et chaque segment est évalué — la décision finale est la plus restrictive ; toute substitution (`$(...)`, backticks, saut de ligne) force au minimum `ask`, et `deny` si un motif deny correspond à n'importe quel fragment. Tests adverses obligatoires (`git status && rm -rf /`, `echo $(rm -rf /)`, etc.).
3. **Contrat `ask`** : interface `ApprovalGate` figée dans `interfaces.ts` — demande → canal d'approbation, `timeout` configurable, **deny à l'expiration**, approbation d'un utilisateur non autorisé ignorée et journalisée.
4. **Journal** : le chaînage de hash est complété d'un **HMAC-SHA256 par entrée** (clé tirée du coffre), tête de chaîne persistée dans un fichier séparé, écriture `O_APPEND` + fsync, récupération de ligne tronquée au démarrage, redaction : aucun secret dans `data`.
5. **Coffre** : API entièrement async (age-encryption est async), écriture atomique (temp + rename), `chmod 0600`, **deux destinataires** (clé de l'agent + clé de récupération opérateur), procédure de rotation documentée.
6. **Schéma** : zod `.strict()` (fail-closed sur clé inconnue) + champ `version: 2` explicite.
7. **Critères de fin** : matrice de tests table-driven couvrant chaque tier + cas de contournement ; « CI verte » devient un critère post-push ; versions `zod` et `age-encryption` épinglées en exact dans `stack.lock.json` ; couverture ≥ 80 % sur `core`.
8. **CI** : matrice Node 20 + 26.

## Risques

- API `age-encryption` ou zod v4 différente de mémoire → lire les types dans `node_modules` avant usage (règle 5.8).
- gitleaks absent de la machine → fallback + doc d'installation.
