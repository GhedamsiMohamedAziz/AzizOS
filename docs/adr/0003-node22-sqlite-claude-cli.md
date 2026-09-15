# ADR-0003 — Node ≥ 22.5, `node:sqlite`, backend d'exécution par CLI `claude`

## Statut

Accepté (phase 1).

## Contexte

La phase 1 introduit l'inbox persistante et le routeur fil → session d'`agent-host`, ainsi que le backend d'exécution. Deux directives utilisateur s'imposent : aucun mock, et exécution uniquement via Claude Code avec abonnement.

## Décision

1. **Node ≥ 22.5** (au lieu de ≥ 20) : `node:sqlite` est intégré au runtime depuis Node 22.5, ce qui donne une inbox SQLite sans dépendance native (better-sqlite3) ni compilation. Matrice CI : 22 et 26.
2. **`ClaudeCliBackend`** implémente `ExecutionBackend` en pilotant le binaire `claude` (2.1.261 vérifié localement) en mode headless : `claude -p --output-format stream-json --input-format stream-json`, session par `--session-id`/`--resume`, politique traduite en `--settings`, serveurs MCP par `--mcp-config` + `--strict-mcp-config`, approbations par `--permission-prompt-tool`. Authentification par abonnement via `CLAUDE_CONFIG_DIR` isolé par agent — jamais d'`ANTHROPIC_API_KEY`.
3. **Pont MCP ↔ hôte** : le CLI spawne lui-même les serveurs MCP ; le serveur MCP d'AZIZ est donc un exécutable stdio qui relaie vers le processus hôte par socket Unix 0600 (`AZIZ_HOST_SOCKET`), en NDJSON corrélé par id (`packages/agent-host/src/protocol.ts`).
4. **Tests d'intégration réels** : le backend est testé contre le vrai CLI local (abonnement, petits prompts, `--max-turns` bas). Les suites nécessitant des identifiants absents (Slack) sont _gated_ par détection d'environnement avec un skip bruyant et motivé — jamais simulées.

## Conséquences

- Le produit exige Node 22.5+ chez les clients (acceptable : Docker en phase 2 fige le runtime).
- La version du CLI `claude` devient une dépendance de la chaîne d'approvisionnement, épinglée et surveillée dans `stack.lock.json` ; tout flag utilisé doit exister dans `claude --help` de la version installée.
- La consommation des tests d'intégration s'impute sur l'abonnement du poste — les prompts de test restent minimaux.

## Révision 2 (revue critique phase 1)

- **Node ≥ 24** (et non 22.5) : sur la branche 22.x, `node:sqlite` reste derrière `--experimental-sqlite` ; il est utilisable sans flag à partir de 23.4, donc 24 est le plancher sûr. CI : 24 + 26.
- **Contrat `ExecutionBackend` amendé** : `permission_request`/`respondPermission` supprimés. Les approbations sont hors-bande : CLI → outil MCP `aziz_approve` → socket Unix authentifié (jeton de session, répertoire 0700, socket 0600) → `ApprovalGate` hôte → Block Kit Slack. Le flux stream-json est de l'observabilité ; l'application de la politique n'en dépend jamais. Fail-closed prouvé par test réel (socket coupé → `ask` refusé).
- **Verrouillage du CLI** : `--setting-sources` restreint, `--strict-mcp-config`, `--permission-mode default`, `mcp__aziz__*` en allow (anti-récursion), `--bare` et `--dangerously-skip-permissions` interdits (assertions de test) ; `--permission-prompt-tool`/`--max-turns` sont masqués du help → smoke test d'existence au démarrage de l'hôte.
