# Architecture AZIZ — référence technique des composants

> **Les règles d'architecture (couches, direction des dépendances, où va le code, ce qui
> fait échouer un PR) sont dans [`ARCHITECTURE.md`](../ARCHITECTURE.md) à la racine, et la
> façon de travailler dans [`AGENTS.md`](../AGENTS.md).** Ce document décrit le fonctionnement
> des composants (contrats, moteur de politique, format du journal, schéma `agent.yaml`) ; il
> a été écrit en phase 0 et corrigé le 2026-09-14 là où il ne disait plus vrai.

## Vue d'ensemble

AZIZ est un système d'exploitation pour entreprises dont les employés sont des agents IA. Le système comprend trois éléments fondamentaux :

- **CLI `aziz`** : contrôle interactif par la direction
- **Daemon `azizd`** : moteur d'exécution sur VPS, gère objectifs → projets → tâches, budgets, approbations, journal immuable
- **Agent-host** : un conteneur par agent, encapsule inbox, sessions, politique, mémoire, rythme humain

Chaque agent possède une identité complète : email, Slack, GitHub App, coffre de secrets.

## Schéma des composants

```
┌─────────────────────────────────────────────────────────────────┐
│                         azizd (daemon)                          │
│                     (company OS sur VPS)                        │
├────────────────────────────────────────────────────────────────┤
│                                                                  │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐           │
│  │  Objectives  │  │   Projects   │  │   Tasks      │ (plan)   │
│  └──────────────┘  └──────────────┘  └──────────────┘           │
│         │                │                   │                  │
│         └────────────────┴───────────────────┘                  │
│                         │                                       │
│                  ┌──────────────┐                              │
│                  │   Approval   │                              │
│                  │   & Budget   │                              │
│                  └──────────────┘                              │
│                         │                                       │
│         ┌───────────────┴───────────────┐                      │
│         │                               │                      │
│  ┌──────────────┐            ┌────────────────────┐           │
│  │ EventJournal │            │   Vault (age)      │           │
│  │  (NDJSON)    │            │  par agent         │           │
│  └──────────────┘            └────────────────────┘           │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
              │ (commandes via inbox)
              │
┌─────────────────────────────────────────────────────────────────┐
│                      agent-host (container)                     │
│              ┌─ Claude Code CLI (subscription)                  │
│              │                                                   │
│  ┌────────────────────────────────────────────┐                │
│  │      Execution Backend                     │                │
│  │  (Claude Code CLI, headless, resumable)    │                │
│  └────────────────────────────────────────────┘                │
│              │                                                   │
│  ┌────────────────────────────────────────────┐                │
│  │  Policy Engine                             │                │
│  │  (deny > ask > auto > default: ask)        │                │
│  └────────────────────────────────────────────┘                │
│              │                                                   │
│  ┌────────────────────────────────────────────┐                │
│  │  Vault                                     │                │
│  │  (age, double destinataire)                │                │
│  └────────────────────────────────────────────┘                │
│              │                                                   │
│  ┌────────────────────────────────────────────┐                │
│  │  Channel Port (Slack real adapter only)    │                │
│  │  (inbox, reactions, Block Kit)             │                │
│  └────────────────────────────────────────────┘                │
│              │                                                   │
│  ┌────────────────────────────────────────────┐                │
│  │  Memory Backend                            │                │
│  │  (people, projects, tasks, lessons)        │                │
│  └────────────────────────────────────────────┘                │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

## Principes non négociables

### Trafic sortant uniquement

Aucun port d'écoute sur l'agent ou azizd. Seul le daemon peut établir des connexions entrantes via `aziz` CLI. Les messages entrants arrivent par sondage (Slack webhook transformé en inbox).

### Un conteneur, un volume, un config-dir par agent

Chaque agent `agent-host` est isolé dans son propre conteneur. `CLAUDE_CONFIG_DIR` est unique par agent. Le modèle ne voit jamais un secret en clair.

### Aucun mock, pas de fake

Les tests unitaires et d'intégration exercent les vraies implémentations (crypto age réelle, FS réel, appels Slack Bolt réels). Pas de `slack-fake`. En phase 0, seuls les tests en mémoire de schema et policy ; les vrais appels Slack et API Anthropic arrivent en phase 1.

### Exécution via Claude Code CLI avec abonnement uniquement

Les agents s'exécutent exclusivement par `claude -p --output-format stream-json --resume`, sans clé API Anthropic. Chaque agent est un utilisateur Claude Code distinct. La directive utilisateur remplace toute spécification d'API key.

### Tout entre par l'inbox

Les canaux (Slack, email, webhooks) déposent les messages dans une inbox, traitée séquentiellement. Aucune commande ne s'exécute sans passer par l'inbox.

### Deny est non contournable

Les règles de politique avec `deny` ne peuvent pas être contournées. Un utilisateur non autorisé ne peut pas forcer une approbation ignorée et journalisée.

## Interfaces figées (packages/core/src/interfaces.ts)

### Événements et audit

#### `AuditEvent`

Événement immutable avec chaînage de hash et HMAC-SHA256. Champ `data` ne contient jamais de secret. Structure :

- `seq` : numéro monotone
- `ts` : ISO-8601
- `agent` : nom ou "azizd"
- `type` : dot-namespaced (e.g., `tool.call`, `approval.granted`)
- `data` : payload JSON signé
- `prevHash`, `hash` : chaîne tamper-evident

#### `EventJournal`

- `append()` : ajouter un événement, calcul auto seq/prevHash/hash
- `read()` : lecture avec filtres optionnels (fromSeq, limit, agent, type)
- `verify()` : vérifier la chaîne ; retourne le premier seq cassé ou null

### Coffre (Vault)

#### `Vault`

Chiffrement age, interface async pure :

- `set(key, value)` : stocker un secret
- `get(key)` : récupérer ; lève VaultKeyNotFoundError si absent
- `has(key)` : test d'existence
- `delete(key)` : supprimer
- `list()` : énumérer les clés (jamais les valeurs)

Détails de mise en œuvre :

- Fichier `secrets.age` par agent
- Double destinataire : clé agent + clé récupération opérateur
- Écriture atomique (temp + rename)
- Permissions `chmod 0600`
- Rotation documentée

### Canaux (ChannelPort)

#### `InboundMessage`

Entrée non fiable normalisée :

- `channelId`, `threadId`, `messageId`, `userId`, `text`
- `kind` : `mention`, `dm`, `thread_reply`, `action`
- `action` : optionnel, `actionId` et `value` pour composants interactifs

#### `OutboundMessage`

- `channelId`, `threadId`, `text`
- `blocks` : optionnel, payload Block Kit

#### `ChannelPort`

- `connect(handler)` : démarrer la réception, handler appelé pour chaque message
- `disconnect()` : arrêter
- `post(message)` : poster, retourne messageId
- `react()` : ajouter emoji
- `setStatus()` : présence/status si supporté

**Phase 0 :** seule interface. Aucune implémentation fake.  
**Phase 1 :** adaptateur Slack Bolt réel uniquement.

### Approbations (ApprovalGate)

#### `ApprovalRequest`

- `id`, `agent`, `tool`, `input`
- `reason` : "matched rule" ou "default"
- `requestedAt` (ISO-8601), `timeoutMs`

#### `ApprovalOutcome`

```typescript
type ApprovalOutcome =
  | { status: 'approved'; by: string; at: string }
  | { status: 'denied'; by: string; at: string; note?: string }
  | { status: 'expired'; at: string };
```

#### `ApprovalGate`

- `request()` : poser une question → outcome
- `pending()` : lister les demandes en attente

**Sémantique :**

- Réponse d'un utilisateur non autorisé : ignorée et journalisée
- Expiration : `deny` automatique
- Défaut : `ask` (jamais `allow`)

### Exécution (ExecutionBackend)

#### `ExecutionTask`

- `prompt`, `systemPrompt` (optionnel)
- `cwd`, `tier` ('high' | 'standard' | 'fast')
- `maxTurns`, `budgetUsd` (optionnels)
- `sessionId` (optionnel, pour reprendre une session)

#### `ExecutionEvent`

Flux d'événements pendant l'exécution :

- `{ kind: 'text'; text: string }` : réponse du modèle
- `{ kind: 'tool_use'; tool: string; input: object }` : appel d'outil
- `{ kind: 'tool_result'; tool: string; ok: boolean }` : résultat
- `{ kind: 'permission_request'; tool: string; input: object; requestId: string }` : demande d'approbation
- `{ kind: 'done'; sessionId: string; costUsd: number; turns: number }` : fin
- `{ kind: 'error'; message: string }` : erreur

#### `ExecutionBackend`

- `run(task, onEvent)` : exécuter, streamer les événements
- `respondPermission(requestId, allow, note)` : répondre à une demande d'approbation
- `interrupt(sessionId)` : interrompre une session

**Phase 0 :** Backend est Claude Code CLI (headless, `--output-format stream-json`, `--resume`).

### Brokers de compte (AccountBroker)

#### `ConnectedAccount`

- `app` : 'slack', 'github', etc.
- `entity` : e.g., "agent:leo"
- `status` : 'pending' | 'connected' | 'revoked'
- `connectedAt` (optionnel)

#### `AccountBroker`

- `beginConnect(entity, app)` → `{ authUrl, requestId }` : démarrer OAuth
- `checkConnect(requestId)` → `ConnectedAccount` : sonder
- `listAccounts(entity)` : énumérer
- `revoke(entity, app)` : révoquer
- `execute(entity, app, tool, args)` : appel côté broker (token ne sort jamais)

**Principe :** Les tokens restent côté broker. L'agent n'a jamais accès direct.

### Mémoire (MemoryBackend)

#### `MemoryScope`

`'people' | 'projects' | 'tasks' | 'lessons'`

#### `MemoryEntry`

- `scope`, `key`, `content`, `updatedAt`

#### `MemoryBackend`

- `note(scope, key, content)` : enregistrer
- `recall(scope, query, limit)` : recherche sémantique
- `digest(maxTokens)` → `{ text, approxTokens }` : digest compacte pour démarrage session

**Phase 0 :** pas d'implémentation.  
**Phase 3 :** `claude-mem` backend.

## Moteur de politique

### Ordre d'évaluation

Précédence inter-tier : **deny > ask > auto > défaut (ask)**

Pour chaque tier (deny, puis ask, puis auto) :

- Toute correspondance gagne (l'ordre de déclaration est indifférent)
- Les patterns sont les outils (e.g., `Bash(cmd:*)`, glob sur arguments)

### Décomposition shell

Commande Bash est découpée sur `&&`, `||`, `;`, `|` et chaque segment est évalué. La décision finale est la plus restrictive (deny > ask > auto). Toute substitution (`$(...)`, backticks) force au minimum `ask` ; `deny` si un motif deny correspond à n'importe quel fragment.

Exemples de cas adverses obligatoires :

- `git status && rm -rf /` → deny si deny(rm)
- `echo $(rm -rf /)` → ask minimum ou deny
- Saut de ligne : idem

### Défaut

Toujours `ask`. Jamais `allow`.

### Redaction du journal

Aucun secret dans le champ `data` des événements. Les appels d'outil qui reçoivent des secrets doivent les redacter avant journalisation.

## Format du journal

### NDJSON + chaînage de hash

Chaque événement est une ligne JSON. Tête de chaîne (premier event, seq=1) stockée séparément.

### HMAC-SHA256

Chaque entrée inclut un HMAC-SHA256 (clé tirée du coffre). Utilisé pour vérifier l'intégrité même si le fichier est accessible.

### Récupération

Lecture en O_APPEND + fsync. Récupération de ligne tronquée au démarrage (relecture du fichier tête de chaîne).

### Immutabilité

Aucune suppression. Aucune modification. Audit trail complet et vérifiable.

## Schéma agent.yaml v2

Validation zod strict (`.strict()` sur chaque objet). Clé inconnue = erreur. Champ `version: 2` explicite.

Sections clés :

- **identity** : nom, email, timezone, git (signing key optionnelle)
- **accounts** : slack, github, claude (config_dir), broker (optionnels)
- **policy** : auto, ask, deny (listes de patterns), ask_timeout (durée)
- **capabilities** : thinking, browser, code_exec, perception, subagents, workflows, skill_acquisition, account_request, self_improvement
- **limits** : max_concurrent_sessions, max_turns_per_task, budget_usd
- **rhythm** : heartbeat, schedule (cron), watch (chemins)

**Pas d'account anthropic/API-key.** Seul `claude: { config_dir }` (directive utilisateur).

## Construction et vérification

Commande uniforme : `pnpm verify`

```
build
  ↓ tsc -b (project references)
lint
  ↓ eslint flat config + typescript-eslint
format:check
  ↓ prettier
test
  ↓ vitest run (couverture ≥80% sur core)
scan:secrets
  ↓ gitleaks (fail-closed en CI si CI=1)
scan:skills
  ↓ scripts/scan-skills.mjs (SkillSpector en phase 4)
```

Fallback regex pour secrets si gitleaks absent, avec warning.

Node >=24 requis (`engines` du `package.json` racine) ; CI teste Node 24 et 26. Les tests
d'architecture (`architecture/`, projet vitest `architecture`) font partie de `pnpm test`.

## Paquets

Onze paquets, en quatre couches (tableau complet et règles dans
[`ARCHITECTURE.md`](../ARCHITECTURE.md) §2) : `core` (L0) ; `company`, `memory`, `workflows`
(L1) ; `agent-host`, `azizd` (L2) ; `fleet`, `evals` (L3) ; `web`, `cli`, `dashboard-ui` (L4).

ESM pur, TypeScript strict, aucun bundler phase 0.
