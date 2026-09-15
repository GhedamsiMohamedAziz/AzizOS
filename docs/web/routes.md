# Les routes du dashboard

Toutes les routes servies par `packages/web`, leur rôle minimum et le module
qui les sert. **Ce document ne dérive pas** : `routes-inventory.test.ts`
compare la table ci-dessous, ligne par ligne, à l'inventaire que les modules
de `src/routes/` déclarent, et vérifie pour chacune que le rôle documenté est
bien celui que `requiredRole` calcule.

Un `<paramètre>` entre chevrons est un segment de chemin (`<agent>`, `<id>`),
jamais une chaîne de requête ; les filtres en `?…` sont documentés dans
l'en-tête du module qui sert la route.

## Comment une requête est servie

L'ordre est fixe, et chaque étape peut refuser :

1. **En-tête `Host`** — `127.0.0.1[:port]` ou `localhost[:port]`, sinon
   `403 { error: 'Host invalide' }`. Anti DNS-rebinding, indépendant du jeton.
2. **`GET /healthz`** — répond ici, avant tout le reste (voir ci-dessous).
3. **Jeton** — `?token=` ou l'en-tête `x-aziz-token`, comparé en temps
   constant contre `dashboard.token` (le compte `root`) puis contre les lignes
   actives de `users.json`. Sinon `401`. Deux exceptions publiques : `GET /` et
   `GET /assets/*` (du CODE public, et la page de connexion doit pouvoir
   s'afficher sans jeton).
4. **Rôle** — `requiredRole(segments, method)`, avant le dispatch et
   fail-closed : une route ajoutée demain hérite du défaut (`viewer` pour
   lire, `operator` pour muter) au lieu d'être ouverte par omission. Sinon
   `403`, journalisé.
5. **Dispatch** — `server/router.ts` parcourt les domaines et remet la requête
   au premier dont le `matches()` répond `true`. Aucun ne répond :
   `404 { error: 'route inconnue' }`.

Une lecture SQLite qui trouve la base occupée remonte en
`503 { retryAfterMs }` avec un `Retry-After` — traduit en un seul endroit, le
`catch` de `DashboardServer.handle`, pour qu'une route ajoutée demain en
hérite.

## Avant authentification

| Méthode        | Chemin              | Pourquoi                                                                                                                                                                                                                                                                                                                                   |
| -------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /healthz` | l'état de la flotte | Un moniteur local qui sonde la vivacité ne doit pas avoir besoin du jeton du dashboard. Il reste protégé par la liaison `127.0.0.1` et la vérification du `Host`, et sa réponse est minimale par construction : des compteurs, jamais un nom de fichier, un contenu de journal ou un nom d'agent. Répond `503` quand la flotte est `down`. |

## Les rôles

| Rôle       | Ce qu'il peut                                                                                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `viewer`   | toutes les lectures, sauf la console d'un agent et les deux chemins ci-dessous                                                                                                       |
| `operator` | + toutes les mutations, sauf celles réservées à `admin`                                                                                                                              |
| `admin`    | + gérer les comptes, archiver un agent, consolider la mémoire d'équipe, activer/écrire un workflow, sauvegarder, faire tourner le jeton racine, et les règles `deny` d'une politique |

Deux exceptions se lisent mal dans la table et méritent d'être dites :

- `/api/admin/users*` et `/api/admin/backups` sont `admin` **dans les deux
  sens**, lectures comprises : la première nomme chaque humain qui a un accès,
  la seconde dit où les secrets de la flotte sont posés en clair.
- `GET /api/agents/<agent>/console*` est `operator`, pas `viewer` : la console
  est la chose elle-même (le texte brut, les entrées d'outil, la stderr de
  l'hôte), pas une projection.

Et une qui ne se lit pas du tout dans le chemin : `POST /api/admin/policy` est
`operator`, **sauf** quand le corps touche `deny` — alors `admin`, refusé en
`403` par `handlePatchPolicy`. Le chemin est le même, la décision est dans le
corps.

## La table

132 routes.

| Méthode  | Chemin                                    | Rôle       | Domaine        | Gestionnaire                  |
| -------- | ----------------------------------------- | ---------- | -------------- | ----------------------------- |
| `GET`    | `/api/me`                                 | `viewer`   | `system`       | `me`                          |
| `GET`    | `/`                                       | `viewer`   | `system`       | `serveBundleIndex`            |
| `GET`    | `/assets/<file>`                          | `viewer`   | `system`       | `serveBundleAsset`            |
| `GET`    | `/api/evals`                              | `viewer`   | `system`       | `buildEvals`                  |
| `GET`    | `/api/setup-status`                       | `viewer`   | `system`       | `buildSetupStatus`            |
| `GET`    | `/api/claude`                             | `viewer`   | `system`       | `buildClaudeStatus`           |
| `POST`   | `/api/admin/dashboard/rotate-token`       | `admin`    | `system`       | `handleRotateToken`           |
| `GET`    | `/api/agents`                             | `viewer`   | `agents`       | `buildAgentSummary`           |
| `GET`    | `/api/agents/<agent>/now`                 | `viewer`   | `agents`       | `buildAgentNow`               |
| `GET`    | `/api/agents/<agent>/avatar`              | `viewer`   | `agents`       | `serveAvatar`                 |
| `GET`    | `/api/config-summary`                     | `viewer`   | `agents`       | `buildConfigSummary`          |
| `GET`    | `/api/workflows`                          | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/upcoming`                 | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/examples`                 | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/runs`                     | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/runs/<id>`                | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/runs/<id>/events`         | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/<name>`                   | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/<name>/history`           | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/<name>/history/<at>`      | `viewer`   | `workflows`    | `routeWorkflows`              |
| `GET`    | `/api/workflows/<name>/history/<at>/diff` | `viewer`   | `workflows`    | `routeWorkflows`              |
| `POST`   | `/api/admin/workflows/run`                | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/cancel`             | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/retry`              | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/validate`           | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/draft`              | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/dry-run`            | `operator` | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/enable`             | `admin`    | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/disable`            | `admin`    | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/save`               | `admin`    | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/import-example`     | `admin`    | `workflows`    | `routeAdminWorkflows`         |
| `POST`   | `/api/admin/workflows/restore`            | `admin`    | `workflows`    | `routeAdminWorkflows`         |
| `GET`    | `/api/agents/<agent>/console`             | `operator` | `console`      | `routeAgentConsole`           |
| `GET`    | `/api/agents/<agent>/console/stream`      | `operator` | `console`      | `streamAgentConsole`          |
| `GET`    | `/api/agents/<agent>/console/export`      | `operator` | `console`      | `routeAgentConsole`           |
| `GET`    | `/api/costs`                              | `viewer`   | `costs`        | `buildCosts`                  |
| `GET`    | `/api/budgets`                            | `viewer`   | `costs`        | `buildBudgets`                |
| `POST`   | `/api/admin/budget`                       | `operator` | `costs`        | `handleBudgetAction`          |
| `POST`   | `/api/admin/budget/<action>`              | `operator` | `costs`        | `handleBudgetAction`          |
| `GET`    | `/api/alerts`                             | `viewer`   | `alerts`       | `buildAlerts`                 |
| `POST`   | `/api/admin/alerts/ack`                   | `operator` | `alerts`       | `handleAckAlerts`             |
| `GET`    | `/api/journal/search`                     | `viewer`   | `journal`      | `buildJournalSearch`          |
| `GET`    | `/api/threads`                            | `viewer`   | `journal`      | `buildThreadsApi`             |
| `GET`    | `/api/threads/detail`                     | `viewer`   | `journal`      | `buildThreadDetailApi`        |
| `GET`    | `/api/threads/export`                     | `viewer`   | `journal`      | `buildThreadExport`           |
| `GET`    | `/api/timeline`                           | `viewer`   | `journal`      | `buildTimelineApi`            |
| `GET`    | `/api/journal/<agent>`                    | `viewer`   | `journal`      | `buildJournalPage`            |
| `GET`    | `/api/approvals`                          | `viewer`   | `approvals`    | `buildApprovals`              |
| `GET`    | `/api/approvals/history`                  | `viewer`   | `approvals`    | `buildApprovalsHistory`       |
| `POST`   | `/api/admin/approvals`                    | `operator` | `approvals`    | `handleResolveApproval`       |
| `GET`    | `/api/company`                            | `viewer`   | `company`      | `buildCompanyOverview`        |
| `GET`    | `/api/company/timeline`                   | `viewer`   | `company`      | `routeCompanyPlus`            |
| `GET`    | `/api/company/report-weekly`              | `viewer`   | `company`      | `routeCompanyPlus`            |
| `GET`    | `/api/admin/company/task`                 | `viewer`   | `company`      | `handleGetTask`               |
| `POST`   | `/api/admin/company/task`                 | `operator` | `company`      | `handleCreateTask`            |
| `POST`   | `/api/admin/company/goal`                 | `operator` | `company`      | `handleCreateGoal`            |
| `POST`   | `/api/admin/company/project`              | `operator` | `company`      | `handleCreateProject`         |
| `POST`   | `/api/admin/company/task-status`          | `operator` | `company`      | `handleSetTaskStatus`         |
| `POST`   | `/api/admin/company/task-assign`          | `operator` | `company`      | `handleAssignTask`            |
| `POST`   | `/api/admin/company/task-priority`        | `operator` | `company`      | `handleSetTaskPriority`       |
| `POST`   | `/api/admin/company/task-note`            | `operator` | `company`      | `handleAddTaskNote`           |
| `POST`   | `/api/admin/company/goal-update`          | `operator` | `company`      | `handleUpdateGoal`            |
| `POST`   | `/api/admin/company/project-update`       | `operator` | `company`      | `handleUpdateProject`         |
| `POST`   | `/api/admin/company/task-update`          | `operator` | `company`      | `handleUpdateTask`            |
| `POST`   | `/api/admin/company/goal-cancel`          | `operator` | `company`      | `handleCancelGoal`            |
| `POST`   | `/api/admin/company/project-cancel`       | `operator` | `company`      | `handleCancelProject`         |
| `POST`   | `/api/admin/company/task-cancel`          | `operator` | `company`      | `handleCancelTask`            |
| `POST`   | `/api/admin/company/goal-reopen`          | `operator` | `company`      | `handleReopenGoal`            |
| `POST`   | `/api/admin/company/project-reopen`       | `operator` | `company`      | `handleReopenProject`         |
| `POST`   | `/api/admin/company/task-reopen`          | `operator` | `company`      | `handleReopenTask`            |
| `POST`   | `/api/admin/company/task-due`             | `operator` | `company`      | `routeCompanyPlus`            |
| `POST`   | `/api/admin/company/task-block`           | `operator` | `company`      | `routeCompanyPlus`            |
| `POST`   | `/api/admin/company/task-unblock`         | `operator` | `company`      | `routeCompanyPlus`            |
| `GET`    | `/api/github/prs`                         | `viewer`   | `github`       | `buildGithubPrs`              |
| `POST`   | `/api/admin/slack`                        | `operator` | `integrations` | `handleConnectSlack`          |
| `POST`   | `/api/admin/mail/settings`                | `operator` | `integrations` | `handleSetMailSettings`       |
| `GET`    | `/api/admin/integrations`                 | `viewer`   | `integrations` | `handleListIntegrations`      |
| `POST`   | `/api/admin/integrations/github`          | `operator` | `integrations` | `handleConnectGithub`         |
| `POST`   | `/api/admin/integrations/mail`            | `operator` | `integrations` | `handleConnectMail`           |
| `POST`   | `/api/admin/integrations/disconnect`      | `operator` | `integrations` | `handleDisconnectIntegration` |
| `POST`   | `/api/admin/integrations/check`           | `operator` | `integrations` | `handleCheckIntegration`      |
| `GET`    | `/api/watch`                              | `viewer`   | `supervision`  | `buildWatchSummary`           |
| `POST`   | `/api/admin/watch/start`                  | `operator` | `supervision`  | `handleWatchControl`          |
| `POST`   | `/api/admin/watch/stop`                   | `operator` | `supervision`  | `handleWatchControl`          |
| `POST`   | `/api/admin/watch/restart`                | `operator` | `supervision`  | `handleWatchControl`          |
| `POST`   | `/api/admin/watch/interval`               | `operator` | `supervision`  | `handleSetWatchInterval`      |
| `POST`   | `/api/admin/agents`                       | `operator` | `lifecycle`    | `handleCreateAgent`           |
| `POST`   | `/api/admin/agents/archive`               | `admin`    | `lifecycle`    | `handleArchiveAgent`          |
| `GET`    | `/api/admin/agents/archived`              | `viewer`   | `lifecycle`    | `handleListArchived`          |
| `POST`   | `/api/admin/agents/restore`               | `operator` | `lifecycle`    | `handleRestoreAgent`          |
| `POST`   | `/api/admin/agents/duplicate`             | `operator` | `lifecycle`    | `handleDuplicateAgent`        |
| `POST`   | `/api/admin/identity`                     | `operator` | `lifecycle`    | `handleUpdateIdentity`        |
| `POST`   | `/api/admin/avatar`                       | `operator` | `lifecycle`    | `handleRegenerateAvatar`      |
| `GET`    | `/api/admin/config`                       | `viewer`   | `lifecycle`    | `handleGetConfig`             |
| `PUT`    | `/api/admin/config`                       | `operator` | `lifecycle`    | `handleSetConfig`             |
| `POST`   | `/api/admin/deploy`                       | `operator` | `lifecycle`    | `handleDeploy`                |
| `POST`   | `/api/admin/stop`                         | `operator` | `lifecycle`    | `handleStop`                  |
| `POST`   | `/api/admin/restart`                      | `operator` | `lifecycle`    | `handleRestart`               |
| `POST`   | `/api/admin/policy`                       | `operator` | `policy`       | `handlePatchPolicy`           |
| `GET`    | `/api/admin/policy/test`                  | `viewer`   | `policy`       | `handleTestPolicy`            |
| `GET`    | `/api/admin/persona`                      | `viewer`   | `policy`       | `handleGetPersona`            |
| `PUT`    | `/api/admin/persona`                      | `operator` | `policy`       | `handleSetPersona`            |
| `GET`    | `/api/admin/persona/preview`              | `viewer`   | `policy`       | `handlePreviewPersona`        |
| `GET`    | `/api/admin/persona/history`              | `viewer`   | `policy`       | `handleListPersonaHistory`    |
| `GET`    | `/api/admin/persona/history/detail`       | `viewer`   | `policy`       | `handlePersonaVersion`        |
| `GET`    | `/api/admin/persona/history/diff`         | `viewer`   | `policy`       | `handlePersonaVersion`        |
| `POST`   | `/api/admin/persona/restore`              | `operator` | `policy`       | `handleRestorePersona`        |
| `POST`   | `/api/admin/peers`                        | `operator` | `policy`       | `handleSetPeerAgents`         |
| `GET`    | `/api/admin/skills`                       | `viewer`   | `policy`       | `handleListSkills`            |
| `GET`    | `/api/admin/skills/catalog`               | `viewer`   | `policy`       | `handleListSkillCatalog`      |
| `POST`   | `/api/admin/skills/acquire`               | `operator` | `policy`       | `handleAcquireSkill`          |
| `POST`   | `/api/admin/skills/remove`                | `operator` | `policy`       | `handleRemoveSkill`           |
| `POST`   | `/api/admin/capabilities`                 | `operator` | `policy`       | `handleSetCapabilities`       |
| `POST`   | `/api/admin/tier`                         | `operator` | `policy`       | `handleSetTier`               |
| `GET`    | `/api/admin/audit`                        | `viewer`   | `audit`        | `handleReadAudit`             |
| `GET`    | `/api/admin/backups`                      | `admin`    | `backup`       | `handleListBackups`           |
| `POST`   | `/api/admin/backup/create`                | `admin`    | `backup`       | `handleCreateBackup`          |
| `POST`   | `/api/admin/backup/verify`                | `admin`    | `backup`       | `handleVerifyBackup`          |
| `GET`    | `/api/admin/version`                      | `viewer`   | `backup`       | `handleVersion`               |
| `GET`    | `/api/memory`                             | `viewer`   | `memory`       | `handleMemory`                |
| `POST`   | `/api/admin/memory/forget`                | `operator` | `memory`       | `handleMemoryAction`          |
| `POST`   | `/api/admin/memory/pin`                   | `operator` | `memory`       | `handleMemoryAction`          |
| `POST`   | `/api/admin/memory/unpin`                 | `operator` | `memory`       | `handleMemoryAction`          |
| `POST`   | `/api/admin/memory/note`                  | `operator` | `memory`       | `handleMemoryAction`          |
| `POST`   | `/api/admin/memory/consolidate`           | `admin`    | `memory`       | `handleMemoryAction`          |
| `GET`    | `/api/admin/users`                        | `admin`    | `users`        | `handleListUsers`             |
| `POST`   | `/api/admin/users`                        | `admin`    | `users`        | `handleCreateUser`            |
| `POST`   | `/api/admin/users/<id>/rotate`            | `admin`    | `users`        | `handleUserStateChange`       |
| `POST`   | `/api/admin/users/<id>/disable`           | `admin`    | `users`        | `handleUserStateChange`       |
| `POST`   | `/api/admin/users/<id>/enable`            | `admin`    | `users`        | `handleUserStateChange`       |
| `POST`   | `/api/admin/users/<id>/role`              | `admin`    | `users`        | `handleSetUserRole`           |
| `DELETE` | `/api/admin/users/<id>`                   | `admin`    | `users`        | `handleUserStateChange`       |

## Où ajouter une route

Voir le RUNBOOK (« Ajouter une route au dashboard ») et l'ADR-0017.
