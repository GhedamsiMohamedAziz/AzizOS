# RUNBOOK — Exploitation locale

Guide pour gérer un agent AZIZ en production locale (un machine, pas de conteneur).

## Démarrage et arrêt

### Démarrer un agent

```bash
aziz deploy --local leo
```

Cela :

1. Valide `agent.yaml`
2. Lance un processus `agent-host` en arrière-plan
3. Écrit le PID dans `~/.aziz/agents/leo/state/host.pid`
4. Stream les logs dans `~/.aziz/agents/leo/state/host.log`
5. Crée la socket Unix de communication dans `~/.aziz/agents/leo/state/host.sock`

### Arrêter un agent

```bash
aziz stop leo
```

Cela envoie un `SIGTERM` au processus hôte, qui ferme proprement la socket et libère les ressources. Le pidfile est supprimé lors de l'arrêt gracieux.

**La commande ne rend la main qu'une fois le processus réellement mort** (ADR-0018 §1). « Arrêté » veut dire arrêté, pas « signalé » : tant que l'hôte vit, il écrit encore dans `state/` (journal HMAC, inbox sqlite, ledger), et tout ce qu'on ferait ensuite — redéployer, archiver, sauvegarder, supprimer — courrait contre un écrivain vivant.

L'arrêt de l'hôte se déroule en quatre étapes, dans cet ordre, chacune journalisée sur `state/host.log` si elle échoue :

1. **interruption des sessions** — le tour `claude` en cours reçoit un SIGINT, puis un SIGKILL après le délai de grâce. Un arrêt est donc borné par un signal, jamais par le modèle. La file étant durable (sqlite), le message dont le tour a été coupé sera exécuté par l'hôte suivant ;
2. **arrêt du rythme** — heartbeat, cron, retro nocturne et watchers GitHub ; l'étape attend les rappels déjà lancés ;
3. **arrêt du runtime** — attente de la chaîne de drain, puis fermeture de la socket, du canal, de sqlite et des jetons ;
4. **effacement du pidfile**, inconditionnel.

Si l'hôte survit à son SIGTERM au-delà de la borne (15 s), `aziz stop` échoue avec `HostStillAliveError` (`agent "<nom>" : l'hote (pid N) n'est pas mort dans les 15000ms apres le SIGTERM.`) au lieu de prétendre avoir réussi. Diagnostic : `state/host.log` nomme l'étape bloquée ; en dernier recours `kill -9 <pid>` puis `rm state/host.pid`.

`aziz restart` s'appuie sur cette garantie et n'a plus d'attente propre : il échoue avec la même erreur au lieu de redéployer par-dessus un hôte encore vivant.

### Redémarrer un agent

```bash
aziz stop leo
aziz deploy --local leo
```

### Vérifier l'état

```bash
aziz status
```

Affiche pour chaque agent :

- `agent.yaml` : `valide`, `absent`, ou `INVALIDE`
- `secrets` : clés stockées dans le coffre (ex: `SLACK_BOT_TOKEN, SLACK_APP_TOKEN`)
- `hote` : `demarre` ou `non demarre`

### Afficher les logs

```bash
aziz logs leo
```

Affiche le contenu de `~/.aziz/agents/leo/state/host.log`. Utilisez `tail -f` pour suivre en temps réel :

```bash
tail -f ~/.aziz/agents/leo/state/host.log
```

## Utilisateurs

Plusieurs humains peuvent ouvrir le même dashboard, chacun avec **son propre jeton** et **son propre rôle** (ADR-0009). Rien n'est obligatoire : une installation qui ne crée aucun compte continue de fonctionner avec le seul jeton historique.

### Le jeton historique reste valable

`$AZIZ_HOME/dashboard.token` (0600) fonctionne exactement comme avant et vaut l'utilisateur implicite **`root`**, toujours administrateur. C'est aussi la porte de secours : tant que vous pouvez lire ce fichier, vous pouvez vous recréer un compte.

### Créer un compte

```bash
aziz users add Ana --role operator --email ana@example.com
```

Le jeton est **affiché une seule fois**. Il n'est ni stocké en clair, ni journalisé, ni reconstructible : un jeton perdu se renouvelle (`aziz users rotate`), il ne se retrouve pas. L'URL complète `http://…/?token=…` n'est imprimée que si la sortie est un vrai terminal — un fichier de log n'est pas un coffre.

Depuis l'interface : page **Système** → carte **Utilisateurs** → **Inviter**. Le lien d'invitation s'affiche une fois, avec un bouton « Copier ».

### Lister, changer, révoquer

```bash
aziz users list                       # jamais les jetons, jamais les empreintes
aziz users set-role <id> admin
aziz users rotate <id>                # l'ancien jeton cesse immédiatement
aziz users disable <id>               # refusé dès la requête suivante
aziz users enable <id>
```

`disable` est une **suppression douce** : la ligne reste dans `users.json` pour que le journal d'audit continue de résoudre l'identifiant qu'il a enregistré. Il n'y a pas de suppression physique.

Le dernier compte administrateur **actif** ne peut être ni rétrogradé ni désactivé. `root` ne compte pas comme administrateur pour cette règle : voir ADR-0009 pour le raisonnement.

### Les rôles

| Rôle       | Ce qu'il peut faire                                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`   | Lecture seule : toutes les routes `GET`, y compris le journal d'audit et les archives. Aucune écriture.                                                               |
| `operator` | Tout ce qui fait tourner la flotte : déployer, arrêter, redémarrer, créer un agent, approuver, budgets, personas, skills, intégrations, mémoire, règles `auto`/`ask`. |
| `admin`    | Tout, plus les cinq actions réservées : gérer les utilisateurs, renouveler le jeton root, modifier les règles `deny`, archiver un agent, consolider la mémoire.       |

L'autorisation est appliquée **côté serveur**, avant le routage : masquer un bouton dans l'interface est une politesse, pas un contrôle. Un refus est un `403` accompagné d'une ligne `admin.forbidden.refused` dans le journal d'audit, nommant l'acteur.

### Qui a fait quoi

Chaque ligne de `admin-audit.ndjson` porte désormais `actor` : `root`, l'identifiant d'un compte, ou `inconnu` pour une requête refusée en 401 (qui, par définition, n'a nommé personne). La colonne « Acteur » du journal d'audit de la page Système l'affiche. Les lignes écrites avant ce lot n'ont pas ce champ et affichent `—`.

### Se connecter, se déconnecter

Ouvrir le dashboard sans jeton affiche un écran de connexion : collez votre jeton, c'est tout. Une fois connecté, le `?token=` est retiré de la barre d'adresse (`history.replaceState`) pour ne pas traîner dans l'historique, les signets ou une capture d'écran ; le jeton vit dans le `sessionStorage` de l'onglet et disparaît quand l'onglet se ferme. Le bouton de déconnexion, dans l'en-tête, l'efface immédiatement.

### Où c'est stocké

`$AZIZ_HOME/users.json`, 0600, écriture atomique (fichier temporaire + `rename`). Il ne contient que le **SHA-256** des jetons. Sauvegardez-le comme le reste de `$AZIZ_HOME` ; le perdre revient à devoir recréer les comptes (le jeton `root` continue, lui, de fonctionner).

## Journal d'audit

Le journal d'audit immuable enregistre chaque action : appels d'outils, approbations, erreurs, messages entrants/sortants.

### Fichier du journal

```
~/.aziz/agents/leo/state/audit.ndjson
~/.aziz/agents/leo/state/audit.ndjson.head  (metadata pour vérification)
```

### Format

Chaque ligne est un événement JSON canonicalisé et signé :

```json
{
  "seq": 1,
  "ts": "2025-09-05T14:23:15.123Z",
  "agent": "leo",
  "type": "session.started",
  "data": { "sessionId": "sess-abc123" },
  "prevHash": "0000000000000000000000000000000000000000000000000000000000000000",
  "hash": "3f4a5b6c...",
  "hmac": "9e8f7d6c..."
}
```

Champs clés :

- `seq` : numéro monotone (jamais réutilisé)
- `ts` : timestamp ISO-8601
- `agent` : nom de l'agent ou `"azizd"` pour le daemon
- `type` : type d'événement, dot-namespaced (ex: `tool.call`, `approval.granted`, `slack.message.in`)
- `data` : payload JSON (jamais de secrets en clair)
- `hash` : SHA-256 du champ précédent sur cette entrée
- `prevHash` : hash de l'entrée précédente (chaîne de tamper-evidence)
- `hmac` : HMAC-SHA256 pour détecter la réécriture (key tirée du coffre)

### Lire le journal

Afficher les 10 derniers événements :

```bash
tail -10 ~/.aziz/agents/leo/state/audit.ndjson
```

Filtrer par type (ex: tous les appels d'outils) :

```bash
grep '"type":"tool.call"' ~/.aziz/agents/leo/state/audit.ndjson | head -20
```

Filtrer par timestamp (ex: depuis hier) :

```bash
grep '2025-09-04' ~/.aziz/agents/leo/state/audit.ndjson | wc -l
```

Vérifier l'intégrité du journal (détecte troncature ou réécriture) :

```bash
# Pas encore de CLI ; lire le code dans packages/core/src/events.ts
# ou redémarrer l'agent et regarder les logs pour JournalIntegrityError
```

### Types d'événements courants

- `session.started` : nouvelle session Claude Code lancée
- `session.done` : session terminée (coût, nb tours)
- `tool.call` : appel d'outil (Bash, Read, etc.)
- `tool.result` : résultat d'outil
- `approval.requested` : demande d'approbation (politique `ask`)
- `approval.granted` : utilisateur a approuvé
- `approval.denied` : utilisateur a refusé
- `approval.expired` : timeout atteint, refusé automatique
- `slack.message.in` : message entrant depuis Slack
- `slack.message.out` : réponse posté dans Slack
- `voice.lint.passed` : respect des guidelines de voix
- `voice.lint.failed` : violation des guidelines (reformulation en cours)
- `journal.recovered` : le journal a été récupéré après corruption partielle
- `token.served` : le jeton d'abonnement Claude a été remis au processus sur le descripteur 3 (jamais sa valeur)
- `token.serve_failed` : la remise a échoué — la session est refusée, **sans aucun repli** vers l'environnement
- `github.credential.installed` : `state/gh/hosts.yml` réécrit en 0600 pour le tour qui démarre
- `github.credential.failed` : écriture impossible — l'agent reste déconnecté de `gh` pour ce tour
- `session.secrets.injected` : quels **canaux** ont servi (`claude:fd3`, `github:gh_config_dir`) — plus des noms de variables, il n'y en a plus

### Rotation du journal

La rotation n'est plus seulement manuelle (`aziz journal rotate`). `FileEventJournal.append` surveille la taille du fichier et, au-delà de **64 Mo**, l'archive lui-même avant d'écrire :

1. `state/audit.ndjson` et son `.head` sont déplacés dans `state/archive/audit-<instant>.ndjson` ;
2. une **nouvelle chaîne** démarre à seq 1 ;
3. sa première ligne est un `journal.rotated` qui nomme l'archive et la dernière seq archivée — les deux chaînes sont donc liées par la piste d'audit elle-même.

Ce qu'il faut savoir :

- **la vérification n'est pas faite en ligne.** Vérifier une archive de 64 Mo bloquerait tous les écrivains pendant plusieurs secondes. Utilisez `aziz journal verify` (et vérifiez une archive avec `aziz journal verify` sur une copie, ou par le dashboard).
- **un échec d'archivage n'est pas fatal** : l'hôte continue d'écrire dans le fichier courant. Un journal trop gros est un problème de ressources ; refuser d'enregistrer ce qu'un agent fait serait un problème de gouvernance.
- **les archives ne sont pas purgées automatiquement.** C'est délibéré : ce sont des preuves. Le ménage est une décision d'opérateur.
- un événement dont les données dépassent **64 Ko** est refusé (`EventTooLargeError`) sans casser la chaîne : un appelant qui journalise un objet de cette taille devrait le résumer.

Le seuil est réglable par déploiement (`rotateBytes` à la construction du journal) ; le défaut de la flotte est 64 Mo.

### Corruption du journal

Si vous voyez cette erreur au redémarrage :

```
JournalIntegrityError: refusing to append: journal integrity check failed at seq N
```

Le journal est endommagé (troncature, réécriture, ou crash pendant écriture).

**Action immédiate** :

1. **Ne pas écraser** : le journal est une preuve légale. Préservez-le.
2. Sauvegardez le fichier :
   ```bash
   cp ~/.aziz/agents/leo/state/audit.ndjson \
      ~/.aziz/agents/leo/state/audit.ndjson.corrupted.$(date +%s)
   ```
3. Inspectez la fin du fichier pour voir où la corruption commence :
   ```bash
   tail -5 ~/.aziz/agents/leo/state/audit.ndjson | od -c
   ```
4. Contactez l'équipe avec les fichiers sauvegardés et l'erreur complète.
5. **Temporaire** (phase 1 uniquement, sans données critiques) : supprimez les deux fichiers et redémarrez. Cela crée un nouveau journal vierge.
   ```bash
   rm ~/.aziz/agents/leo/state/audit.ndjson*
   aziz deploy --local leo
   ```

## Coffre de secrets (Age)

Tous les jetons externes (Slack, GitHub) sont chiffrés dans le coffre age.

### Fichier du coffre

```
~/.aziz/agents/leo/secrets.age
```

C'est un fichier binaire chiffré, pas du texte lisible.

### Clés du coffre

- **Clé privée de l'agent** : `~/.aziz/agents/leo/identity/age.key` (0600)
- **Clé publique (recipient)** : `~/.aziz/agents/leo/identity/age.recipient`

### Lister les secrets

```bash
aziz status leo
# Affiche : secrets : SLACK_BOT_TOKEN, SLACK_APP_TOKEN, GITHUB_PAT
```

### Ajouter ou mettre à jour un secret

```bash
aziz connect slack leo --bot-token xoxb-... --app-token xapp-...
aziz connect github leo --pat ghp_...
```

Les jetons sont chiffrés atomiquement (temp + rename) et jamais exposés dans les logs.

### Supprimer un secret

**Phase 1** : pas de commande CLI. Contournement temporaire :

1. Lisez la clé privée age :
   ```bash
   cat ~/.aziz/agents/leo/identity/age.key
   ```
2. Déchiffrez le coffre manuellement (nécessite `age` CLI) :
   ```bash
   age -d -i ~/.aziz/agents/leo/identity/age.key ~/.aziz/agents/leo/secrets.age
   ```
3. Éditez le JSON (supprimez la clé), re-chiffrez et remplacez le fichier.
4. Vérifiez : `aziz status leo`

### Rotation des clés du coffre

En phase 1, la rotation est manuelle et destructrice (aucun support pour double destinataire de récupération) :

1. Sauvegardez les secrets actuels :
   ```bash
   mkdir -p ~/.aziz/backup
   age -d -i ~/.aziz/agents/leo/identity/age.key ~/.aziz/agents/leo/secrets.age \
     > ~/.aziz/backup/leo-secrets.json
   ```
2. Générez une nouvelle paire age (supprime l'ancienne) :
   ```bash
   rm ~/.aziz/agents/leo/identity/age.*
   ssh-keygen -t ed25519 -f ~/.aziz/agents/leo/identity/age -N ""  # NOTE: age-keygen requiert la dépendance age-encryption
   ```
   Ou utilisez directement dans le code (phase 2 : CLI dédié).
3. Redémarrez pour créer un nouveau coffre :
   ```bash
   aziz stop leo
   rm ~/.aziz/agents/leo/secrets.age
   aziz deploy --local leo
   ```
4. Restaurez les secrets :
   ```bash
   aziz connect slack leo --bot-token ... --app-token ...
   aziz connect github leo --pat ...
   ```
5. Vérifiez : `aziz status leo`

## Le jeton d'abonnement n'est pas dans l'environnement (modèle de menaces C1)

Depuis le 2026-09-10, aucun identifiant ne vit dans l'environnement du processus `claude`
([ADR-0016](adr/0016-token-file-descriptor.md)).

| Identifiant               | Où il est remis                                                        | Ce que `env` montre                         |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------------------------- |
| Jeton d'abonnement Claude | descripteur de fichier **3**, un tuyau vidé par le CLI à son bootstrap | `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3` |
| Jeton GitHub (App ou PAT) | `state/gh/hosts.yml` (0600), réécrit avant chaque tour                 | rien                                        |
| Credential `git`          | helper `aziz git-credential` sur stdout (inchangé)                     | rien                                        |

Conséquence pratique pour vous : `env` dans une session d'agent ne rend plus aucun secret. C'est une
fermeture, pas une atténuation — il n'y a rien à lire, indépendamment des règles `deny`.

### Rotation d'un jeton Claude

Inchangée dans les commandes, meilleure dans l'effet :

```bash
claude setup-token                                   # sur VOTRE machine, flux interactif
aziz connect claude <agent> --oauth-token-file -     # le jeton part au coffre
```

Le jeton n'étant plus figé dans un `env` de conteneur, la rotation prend effet **au tour suivant,
sans redéploiement**.

### L'hôte refuse de démarrer : `claude.token_fd.unsupported`

```
aziz-agent-host: fatal: claude.token_fd.unsupported : le binaire claude installe
n'honore plus CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR.
```

**Ce que ça veut dire.** Au démarrage, pour un agent authentifié par jeton de coffre, l'hôte lance un
vrai `claude` sur un `HOME`/`CLAUDE_CONFIG_DIR` jetables — le descripteur y est la seule
authentification possible — et lui remet le vrai jeton. Le CLI a répondu « Not logged in », donc il
n'a pas lu le descripteur.

**Ce n'est pas une panne, c'est un refus délibéré.** Le mécanisme n'est pas documenté publiquement
(décision D1 du plan) ; le seul repli possible serait de remettre le secret dans l'environnement,
c'est-à-dire de rouvrir C1 à la main. L'hôte préfère ne pas démarrer.

**Quoi faire, dans cet ordre :**

1. Vérifier la version installée contre celle épinglée : `claude --version` et `stack.lock.json`.
   Le mécanisme est vérifié sur **2.1.261**. Une mise à jour du CLI est la cause de loin la plus
   probable.
2. Revenir à la version épinglée, et rouvrir le sujet avant de re-monter (c'est un changement de
   contrat amont, pas un incident local).
3. Repli **temporaire et explicite** si l'agent doit tourner : donner à l'agent un
   `accounts.claude.config_dir` et y faire un `/login` interactif
   (`aziz connect claude <agent>` imprime la commande exacte). Ce chemin n'utilise pas le
   descripteur — le secret est alors au trousseau ou dans un `.credentials.json` 0600, ce qui est un
   compromis différent, à assumer explicitement.

Ne contournez **pas** en remettant `CLAUDE_CODE_OAUTH_TOKEN` dans l'environnement : `buildChildEnv`
le refuse par construction, et le refus est le correctif.

### Le jeton reste en mémoire du processus

À dire clairement, parce que c'est ce qui reste ouvert : `claude` détient le jeton dans son tas, et
le `Bash` du modèle tourne sous le **même UID**, en fils de ce processus. `lldb`, `gdb`, `dtrace` et
`/proc/*/mem` sont en `deny` non négociable, ce qui rend l'acte bruyant et coûteux — mais un `deny`
textuel est un obstacle, pas une garantie. La fermeture de ce vecteur est un UID (ou un conteneur)
par agent : phase 7.

## Approbations

Les règles de politique dans `agent.yaml` contrôlent quels outils nécessitent approbation (`ask`).

### Deux jetons sur le socket hôte (modèle de menaces C2)

Depuis le lot « Sécurité 2 », l'hôte écrit **deux** jetons dans son répertoire d'état, tous deux en 0600, régénérés à chaque démarrage et supprimés à l'arrêt :

| Fichier                | Qui le détient                                               | Ce qu'il ouvre                                                                                                                                           |
| ---------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state/host.token`     | le processus `claude` (via l'environnement des serveurs MCP) | ce qu'un **modèle** a le droit d'émettre : `slack_*`, `mail_send`, `memory_*`, `task_*`, `skill_acquire`, `account_request`, `approve`, `workflow_reply` |
| `state/operator.token` | `aziz approvals`, le dashboard, `aziz watch`                 | la moitié **gouvernance** : `approvals_list`, `approvals_resolve`, `workflow_ask`, `workflow_approval`                                                   |

Le jeton opérateur n'est **jamais** transmis au processus `claude` : il n'a aucune variable d'environnement, et il n'apparaît pas dans le `mcp-config*.json` que l'hôte écrit avant chaque session. Pouvoir le lire, c'est déjà avoir accès à l'état privé de l'agent — c'est exactement le privilège de l'opérateur local.

Une trame présentée sur la mauvaise moitié est refusée et journalisée `socket.forbidden`. Deux lectures possibles :

- `principal: model` → **le modèle a tendu la main vers la gouvernance.** À prendre au sérieux : regardez le fil qui tournait à cet instant (`aziz journal search <agent> socket.forbidden`).
- `principal: operator` → un client resté sur l'ancien jeton, ou une erreur de câblage. Sans gravité.

**Après une mise à jour :** un hôte antérieur n'écrit pas `operator.token`. `aziz approvals` dit alors « Hote non initialise … le jeton operateur est absent » ; la réponse est `aziz deploy --local <agent>`. Il n'y a **pas** de repli sur l'ancien jeton, et il n'y a rien à révoquer (les jetons ne survivent pas à un arrêt).

`by` n'est plus une chaîne libre : le transport exige `dashboard:<id>`, `cli:<uid>`, `slack:<Uxxx>` ou `system:<…>`. Le dashboard nomme l'utilisateur qu'il a authentifié, plus le compte système du serveur. Voir [ADR-0014](adr/0014-host-socket-two-tokens.md).

### Ce que l'humain voit avant de décider (modèle de menaces H5)

Une demande d'approbation `mail_send` porte désormais **un aperçu du corps** (800 caractères, formes de credentials masquées), et une note de mémoire d'équipe **son contenu** (400 caractères). Ils s'affichent dans le Block Kit Slack, dans le DM, dans le mail de notification et sur la carte du dashboard, déplié.

Cet aperçu est **éphémère** : il n'entre jamais dans `audit.ndjson`. La ligne d'audit d'un mail soumis à approbation (`mail.send.requested`) porte destinataire, objet, longueur et **empreinte sha256** du corps — de quoi prouver plus tard quel texte a été soumis, jamais de quoi le relire.

### Demande d'approbation

Quand un outil matched une règle `ask`, une demande est créée avec un timeout (défaut : 5 minutes).

**Mode stdin/stdout** (`aziz chat`) :
L'hôte affiche une invite et attend une réponse :

```
Demande d'approbation pour Bash(cmd: git push)
Approuver? [y/n] _
```

**Mode Slack** :
L'hôte poste un Block Kit interactif dans le canal de l'agent. Un bouton "Approuver" / "Refuser" permet à tout utilisateur du workspace de répondre. Seul un utilisateur avec un rôle autorisé peut approuver.

### Expiration d'approbation

Si le timeout est atteint sans réponse, la demande est **refusée automatiquement** (fail-closed). La session Claude Code interrompt et journalise l'événement :

```json
{
  "seq": 42,
  "type": "approval.expired",
  "data": { "approvalId": "app-123", "tool": "Bash", "timeoutMs": 300000 }
}
```

Le agent doit être relancé pour essayer une autre action.

### Gestion d'une approbation expirée

1. Détectez l'expiration dans les logs :
   ```bash
   grep '"type":"approval.expired"' ~/.aziz/agents/leo/state/audit.ndjson
   ```
2. Analysez le contexte (outil, temps écoulé, utilisateur concerné).
3. Redémarrez l'agent :
   ```bash
   aziz stop leo
   aziz deploy --local leo
   ```
4. Reconfiguroz les timeouts si nécessaire dans `agent.yaml` (champ `policy.ask_timeout`), puis redéploiement.

### Modifier la politique

Éditez `~/.aziz/agents/leo/agent.yaml` et redémarrez :

```yaml
policy:
  ask_timeout: 600000 # 10 minutes (ms)
  ask:
    - 'Bash(cmd:rm)' # demander avant rm
    - 'Bash(cmd:*sudo)' # demander avant sudo
  deny:
    - 'Bash(cmd:ssh)' # jamais ssh (refus automatique)
```

Appliquez et redémarrez :

```bash
aziz stop leo
aziz deploy --local leo
```

## Limites de phase 1

### Une seule machine

L'agent tourne sur le poste local uniquement. Pas de conteneur, pas de cluster. État entièrement local dans `~/.aziz/`.

### Pas de conteneur

En phase 2, chaque agent tournera dans un conteneur Docker isolé. Phase 1 = processus hôte sur la machine locale, avec isolation par permissions fichier (0700 / 0600).

### Slack : reprise non testée

Les sessions Claude Code peuvent être reprises avec `--session-id` et `--resume`. En phase 1, le support de reprise après reconnexion Slack est validé unitairement mais pas e2e. Si le process hôte crash et redémarre, les messages en attente sont requeueés et traités normalement, mais l'authentification Slack peut expirer.

**Si les jetons Slack expirent** :

```bash
# Récupérez les nouveaux jetons sur api.slack.com/apps/YOUR_APP_ID
aziz connect slack leo --bot-token xoxb-NEWTOKEN --app-token xapp-NEWTOKEN
```

### Lint de voix

Le guide de style personnalisé (`voice.md`) est appliqué à chaque réponse. Les violations déclenchent une reformulation automatique (max 2 repasses). Si le lint échoue toujours, l'agent envoie la meilleure version + journalise une violation (`voice.lint.failed`).

### Pas de récupération opérateur

En phase 1, seule la clé privée age de l'agent peut déchiffrer le coffre. Aucun tiers (opérateur) ne peut récupérer les secrets. Phase 2 supportera une clé de récupération opérateur double-destinataire.

## Maintenance

### Ajouter une dépendance

Quatre gestes, dans cet ordre. La porte `pnpm scan:supply-chain` échoue tant que l'un manque, en
nommant le paquet — inutile de la mémoriser, elle dit quoi faire.

**1. Installer en version exacte.** Jamais `^` ni `~` : une plage laisse l'arbre dériver sans qu'un
commit le montre.

```bash
pnpm --filter @aziz/agent-host add nom-du-paquet@1.2.3
```

Si l'installation est refusée par la fenêtre de quarantaine (`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`),
c'est que la version a moins de sept jours. Le comportement voulu est d'**attendre**, ou de prendre
une version antérieure. Lever la fenêtre pour un correctif de sécurité urgent est une décision
explicite, à écrire dans le commit.

**2. Vérifier ce que le paquet apporte vraiment.**

```bash
# licence et scripts d'installation du paquet ET de ses nouveaux transitifs
node scripts/scan-supply-chain.mjs
```

Une licence hors allowlist ou un script `preinstall`/`install`/`postinstall` fait échouer la porte.
Les deux se traitent de la même façon : une entrée **justifiée par écrit** dans `stack.lock.json`
(`license_exceptions` ou `allowed_install_scripts`). Une justification qui dit « nécessaire au
build » n'en est pas une : il faut dire pourquoi le risque est acceptable, ou refuser le paquet.

**3. Enregistrer la dépendance au registre.** Ajouter une entrée dans `stack.lock.json` →
`dependencies` :

```json
{
  "name": "nom-du-paquet",
  "kind": "npm",
  "version": "1.2.3",
  "license": "MIT",
  "scan": "green",
  "status": "pinned",
  "role": "à quoi il sert, en une phrase — la question posée en revue dans six mois"
}
```

`role` est le champ qui compte : c'est lui qui permettra de supprimer la dépendance le jour où
personne ne saura plus pourquoi elle est là.

**4. Régénérer le rapport et vérifier.**

```bash
pnpm report:supply-chain   # réécrit docs/security/supply-chain-report.md (à committer)
pnpm scan:supply-chain     # doit sortir en 0
pnpm install --frozen-lockfile
```

Commiter ensemble : `package.json`, `pnpm-lock.yaml`, `stack.lock.json` et le rapport. Un lock
commité sans son entrée de registre est exactement le trou que la porte existe pour fermer.

**Retirer une dépendance** suit le chemin inverse : `pnpm --filter … remove`, puis supprimer l'entrée
du registre — la porte signale toute entrée `pinned` qui n'est plus une dépendance directe.

### Sauvegarder l'état d'un agent

```bash
tar czf ~/backup/leo-$(date +%Y%m%d).tar.gz ~/.aziz/agents/leo/
```

Inclut config, secrets (chiffrés), clés, journal, et logs.

### Inspecter la configuration validée

```bash
cat ~/.aziz/agents/leo/agent.yaml
```

Vérifier que `pnpm build` n'a pas changé la structure attendue :

```bash
pnpm build
```

### Problèmes de performance

Si les réponses sont lentes :

1. Vérifiez les logs pour des erreurs de timeout :
   ```bash
   tail -100 ~/.aziz/agents/leo/state/host.log | grep -i timeout
   ```
2. Vérifiez la charge CPU et mémoire :
   ```bash
   ps aux | grep agent-host
   ```
3. Vérifiez le budget USD si configuré dans `agent.yaml`.

## Lectures SQLite du dashboard

### Où elles se font

Le dashboard ne lit JAMAIS `company.sqlite` depuis sa boucle d'événements. Les
lectures partent dans un fil dédié (`worker_threads`), et c'est ce qui fait
qu'un hôte tenant un verrou d'écriture ne gèle plus la page entière : le fil
attend, le serveur continue de répondre.

### Ce que voit un opérateur

- **503 avec `Retry-After`** sur `/api/costs`, `/api/company`, `/api/budgets`,
  `/api/setup-status`, `/api/agents/<agent>/now` ou `/api/company/timeline` : la
  lecture n'a pas répondu dans les 250 ms qu'un navigateur accepte d'attendre.
  Ce n'est pas une panne. Le corps porte `retryAfterMs` et l'UI redemande.
- **Les autres routes restent normales pendant ce temps** (`/api/me`, la
  console SSE, les journaux). Si ce n'est PAS le cas, ce n'est pas la
  contention SQLite : cherchez ailleurs (journal de plusieurs centaines de Mo,
  machine saturée).
- **`readstore.worker.restarted` dans `admin-audit.ndjson`** : le fil de lecture
  est mort et a été relancé. Rare, et pas anodin — regardez le `reason` et
  `state/host.log` du dashboard. Les lectures en vol au moment de la mort sont
  perdues (le navigateur les redemande) ; rien n'est corrompu, ce fil ne fait
  que lire.

### Diagnostic d'un 503 persistant

```bash
# Qui tient la base ? Un `-wal` present = un ecrivain vivant ou un arret sale.
ls -l ~/.aziz/company.sqlite*
# Les hotes qui l'ouvrent :
aziz status
```

Un 503 qui dure veut dire qu'un écrivain garde un verrou EXCLUSIF (bascule de
`journal_mode`, réinitialisation du WAL). Arrêter l'hôte fautif
(`aziz stop <agent>`) rend la base. Ne supprimez jamais `company.sqlite-wal` à
la main : c'est la moitié non encore intégrée de la base.

## Verrous (`*.lock`, `*.pid`)

### Le format

Tout verrou du produit — `state/deploy.lock`, `state/host.pid`,
`$AZIZ_HOME/dashboard.lock`, `$AZIZ_HOME/watch.pid`, et le verrou de
construction d'image dans `$TMPDIR` — est un fichier JSON d'une ligne, en 0600 :

```bash
cat ~/.aziz/agents/leo/state/host.pid
# {"version":1,"pid":4242,"startedAt":"2026-09-10T11:19:01.000Z","token":"…"}
```

- `pid` : le processus détenteur ;
- `startedAt` : son heure de démarrage réelle, telle que le noyau la rapporte ;
- `token` : un identifiant de prise. Ce n'est pas un secret ; il sert à ce
  qu'un détenteur qui s'arrête tard n'efface pas le verrou de son successeur.

Un verrou est **vivant** quand son `pid` existe ET que l'heure de démarrage de
ce pid correspond à `startedAt` (à 2 s près). Sinon il est **orphelin**, et le
prochain candidat le réclame tout seul — y compris quand le système a réattribué
le numéro de pid à un processus sans rapport, cas où un `kill(pid, 0)` seul
aurait répondu « vivant » et bloqué le verrou indéfiniment.

Vérifier soi-même le détenteur d'un verrou :

```bash
PID=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['pid'])" \
  ~/.aziz/agents/leo/state/host.pid)
ps -o pid=,lstart=,command= -p "$PID"
```

### Migration depuis l'ancien format

Un verrou écrit par une version antérieure contient un ENTIER NU. Il est encore
lu — le détenteur est alors jugé sur son seul pid — et `aziz watch` journalise
`lock.legacy_format` la première fois qu'il en rencontre un :

```bash
aziz journal tail --watch | grep lock.legacy_format
```

Rien ne réécrit ce format : le fichier repasse au format courant dès que son
propriétaire est redémarré (`aziz restart <agent>`, ou un simple
`aziz watch --restart` pour `watch.pid`). Cette tolérance est prévue pour UNE
version ; tant que l'événement apparaît, il reste un verrou à faire réécrire.

### Dépannage

**« un deploiement est deja en cours » alors que rien ne tourne.** Ne devrait
plus arriver : le verrou est réclamé dès que son détenteur est mort. Vérifiez
qui le tient (commande ci-dessus) ; si le pid est bien vivant, c'est un vrai
déploiement en cours, attendez-le.

**« un dashboard AZIZ tourne deja pour ce $AZIZ_HOME ».** Idem :
`cat ~/.aziz/dashboard.lock`, puis `ps -p <pid>`. Un verrou dont le processus a
disparu est repris automatiquement au prochain `aziz dashboard`.

**Fichiers `*.orphan.*` ou `*.new.*` à côté d'un verrou.** Ce sont les
temporaires d'une réclamation ou d'une publication interrompue par un processus
tué entre deux appels système. Ils ne bloquent rien et peuvent être supprimés ;
ils sont exclus des sauvegardes.

**Ne supprimez jamais un verrou « au cas où ».** Un `rm` sur un verrou vivant
autorise un second écrivain sur le journal HMAC de l'agent, ce que ces fichiers
existent précisément pour empêcher.

## Diagnostics

### Vérifier que Claude CLI fonctionne

```bash
claude -p -i "Dis bonjour" --max-turns 1
```

Doit afficher une réponse. Si "auth" échoue, relancez `claude auth login`.

### Vérifier que le coffre est accessible

```bash
node -e "
const { loadAgentVault } = require('/path/to/packages/cli/dist/identity.js');
loadAgentVault({ secretsAge: '~/.aziz/agents/leo/secrets.age', ... }).then(v => v.list()).then(console.log)
"
```

Ou utilisez simplement `aziz status leo`.

### Vérifier le dossier d'état

```bash
ls -la ~/.aziz/agents/leo/state/
```

Doit afficher :

- `host.pid` : si démarre
- `host.log` : toujours présent après au moins un déploiement
- `host.sock` : socket Unix (si démarre)
- `host.token` : jeton **modèle**, 0600 (si démarre)
- `operator.token` : jeton **opérateur**, 0600 (si démarre) — son absence sur un hôte vivant signale une version antérieure au lot « Sécurité 2 »
- `workflow-asks.json` : les questions de workflow en vol (modèle de menaces M4)
- `aziz.sqlite` : inbox (créée au premier message), en 0600 avec ses `-wal`/`-shm`
- `audit.ndjson` : croissant, jamais tronqué — **archivé automatiquement** dans `state/archive/` au-delà de 64 Mo (voir « Rotation du journal »)
- `deploy.json` : metadata du dernier déploiement

### Permissions et ownership

Tous les fichiers sensibles doivent être `0600` (propriétaire seul) ou répertoires `0700` :

```bash
ls -la ~/.aziz/agents/leo/identity/
# age.key doit être -rw------- (0600)

ls -ld ~/.aziz/agents/leo/state/
# doit être drwx------ (0700)
```

Si incorrect, réparez :

```bash
chmod 0600 ~/.aziz/agents/leo/identity/age.key
chmod 0700 ~/.aziz/agents/leo/state/
```

## Escalade

Si vous voyez une erreur inconnue :

1. Affichage des logs complets :
   ```bash
   aziz logs leo > /tmp/leo-debug.log 2>&1
   ```
2. Vérifiez la structure du dossier :
   ```bash
   find ~/.aziz/agents/leo/ -type f -exec ls -la {} \;
   ```
3. Vérifiez l'intégrité du journal :
   ```bash
   tail -1 ~/.aziz/agents/leo/state/audit.ndjson | jq .
   ```
4. Contactez l'équipe avec les logs et le contexte.

## Backend conteneur d'azizd (phase 2)

### Choix du backend

`azizd` choisit son backend au démarrage (`createBackend`, `packages/azizd/src/main.ts`) :

| `AZIZ_BACKEND` | Résultat                                                                 |
| -------------- | ------------------------------------------------------------------------ |
| `container`    | `ContainerBackend` ; un socket Docker absent est une erreur fatale       |
| `process`      | `LocalProcessBackend` (échappatoire phase 1), même si Docker est présent |
| _(non défini)_ | conteneurs si un socket Docker est joignable, processus locaux sinon     |

Un VPS avec Docker tourne donc en conteneurs sans aucune configuration.

### Cycle de vie d'un agent conteneurisé

```bash
aziz server lifecycle leo start     # volume + copie du dossier agent + conteneur démarré
aziz server lifecycle leo freeze    # docker pause
aziz server lifecycle leo thaw      # docker unpause
aziz server lifecycle leo stop      # conteneur arrêté PUIS supprimé ; le volume survit
aziz server agents                  # états (running / frozen / stopped / unknown)
aziz server logs leo --tail 100     # logs conteneur démultiplexés
```

`start` recopie `~/.aziz/agents/<nom>/` dans le volume `aziz-<nom>-data` à chaque
fois (conteneur jetable alpine + `tar`), donc un `agent.yaml` modifié prend effet
au redémarrage. `stop` supprime le conteneur mais **jamais** le volume : tout
l'état (coffre, journal, workspace, claude-config) y vit.

### Mode « idle » (défaut conteneur)

Le conteneur est démarré avec `AZIZ_IDLE=1` et **sans stdin** (`OpenStdin: false`).
Sans Slack, un `agent-host` en mode chat lit stdin et sortirait immédiatement sur
l'EOF que Docker lui donne. En mode idle il n'ouvre pas stdin du tout : il reste
vivant, draine son inbox et réécrit `/data/state/heartbeat` toutes les 30 s. Le
`HEALTHCHECK` de l'image exige `host.pid` **et** un heartbeat de moins de 90 s.
Dès que les jetons Slack sont au coffre, le mode Slack l'emporte automatiquement.

### Journal d'audit du daemon

Le superviseur (redémarrages, freeze/thaw, crash loop) écrit dans son propre
journal chaîné, séparé de ceux des agents :

- journal : `$AZIZ_HOME/azizd-audit.ndjson`
- clé HMAC : `$AZIZ_HOME/azizd-hmac.key` (0600, générée au premier démarrage)

`azizd` n'a pas de coffre à lui : la clé est un simple fichier 0600 dans le
`$AZIZ_HOME` 0700, protégé exactement comme le socket admin.

```bash
grep container.restarted ~/.aziz/azizd-audit.ndjson | tail -5
```

Un `stop` par l'API admin marque le conteneur comme arrêté volontairement
(`Supervisor.ignore`) : le superviseur ne le redémarre pas. Un `start` lève cette
marque et remet à zéro un éventuel `crash_looped`.

## Acquisition de skills (`skill_acquire`, phase 4)

### Le flux, de bout en bout

Un agent qui lui manque une capacité ne l'installe jamais lui-même : il la
DEMANDE, avec l'outil MCP `mcp__azizsk__skill_acquire {need, source?}`. Tout ce
qui compte se passe côté hôte (`packages/agent-host/src/skills/acquirer.ts`) :

```
need ─▶ catalogue curé (skills-catalog.json)   hors catalogue ─▶ skill.rejected
          │
          ├─ local-fixture ─▶ copie depuis le dépôt
          └─ git clone --depth 1 ─▶ fetch <commit> ─▶ checkout   (commit ÉPINGLÉ)
          │
          ▼
      scanSkillDir  (INDICATIF — ne décide pas)
          │
          ├─ mode 'ask' | premier épinglage | verdict ≠ green ─▶ approbation humaine
          │        (verdict + trouvailles + 800 premiers caractères de SKILL.md)
          │        refus / expiration ─▶ skill.rejected
          ▼
      buildSkillPlugin ─▶ <agentDir>/plugins/<nom>/     (copie ALLOWLISTÉE)
          ▼
      skills.lock.json {name, repo, commit, sha256, verdict, acquiredAt}
          │   (le lock est deny-protégé en écriture dans les DEUX couches)
          ▼
      vérification tree_hash du catalogue (si ≠ "PIN") ─▶ sinon rejet
          ▼
      skill.acquired
```

Trois propriétés à retenir :

- **le catalogue est la racine de confiance** : un `need` qui ne résout rien est
  refusé, et `source` ne peut que SÉLECTIONNER une entrée du catalogue — jamais
  introduire un dépôt. Un agent qui pourrait nommer son URL git aurait un canal
  de téléchargement de code générique ;
- **le scan ne décide pas** : la vraie barrière est l'allowlist de copie (jamais
  `hooks/`, `.mcp.json`, `commands/`, `agents/`, `.git/` ; `plugin.json` minimal
  écrit par l'hôte) plus l'approbation humaine du TEXTE ;
- **une skill acquise n'est utilisable qu'au tour suivant** : `--plugin-dir` est
  résolu au spawn. L'outil le dit au modèle (`availableNextTurn: true`) ;
- **l'arbre installé est re-haché AVANT CHAQUE SPAWN** (pas seulement au
  démarrage) : un plugin modifié en cours de vie est mis en quarantaine
  (`<nom>.quarantine`), journalisé `skill.tampered`, et exclu du spawn en cours.
  Le `skills.lock.json` qui sert de référence est lui-même interdit en écriture
  (`Write`/`Edit`/`NotebookEdit` + motifs `Bash`), sans quoi la chaîne se
  couperait à son dernier maillon.

Le mode vient de `capabilities.skill_acquisition` (`auto` | `ask` | `off`) dans
`agent.yaml`. `auto` n'achète le silence que pour une entrée du catalogue, à
commit épinglé, avec un scan `green` : un premier épinglage
(`commit: PIN_ON_FIRST_ACQUIRE`) passe TOUJOURS par l'humain. Chaque entrée
porte aussi un `tree_hash` — le sha256 de l'arbre CONSTRUIT, vérifié après le
build ; `"PIN"` désactive la vérification pour cette entrée et
`pnpm scan:skills` le signale.

```bash
# Ce que l'agent a acquis, et à quel arbre exact
cat ~/.aziz/agents/leo/skills.lock.json | jq .
ls ~/.aziz/agents/leo/plugins/

# La trace d'audit
grep -E '"skill\.(acquired|rejected|tampered)"' ~/.aziz/agents/leo/state/audit.ndjson | jq .
```

### Quarantaine

À CHAQUE démarrage, l'hôte re-hache chaque plugin installé et le compare au
lock. Un arbre qui a dérivé de ce qui a été approuvé est renommé
`<nom>.quarantine` — ce qui le sort de la liste `--plugin-dir` sans détruire la
preuve — et journalisé `skill.tampered`, puis `skill.verify.quarantined`.

```bash
ls -d ~/.aziz/agents/leo/plugins/*.quarantine 2>/dev/null
grep '"skill.tampered"' ~/.aziz/agents/leo/state/audit.ndjson | jq .
```

Que faire : lire le contenu à la main. S'il est légitime (une mise à jour
volontaire), supprimer le répertoire quarantaine ET l'entrée du lock, puis
redemander l'acquisition pour repasser par l'approbation. Ne jamais renommer un
`.quarantine` en plugin actif : cela réinstalle du code que personne n'a relu.

### Catalogue

`skills-catalog.json`, à la racine du dépôt produit, est du contenu PRODUIT :
les agents ne le modifient jamais. Chaque entrée porte `name`, `repo`, `commit`,
`license`, `scan`, `skill_path`, `role`. La porte CI `pnpm scan:skills` vérifie
commit, empreinte et licence de chaque entrée.

```bash
jq '.skills[] | {name, repo, commit, license}' skills-catalog.json
pnpm scan:skills
```

Dans l'image agent, le catalogue et `playbooks/` sont copiés dans `/app`, à côté
de `dist/` ; `$AZIZ_SKILLS_CATALOG` et `$AZIZ_PLAYBOOKS_DIR` permettent de les
pointer ailleurs. Absents = fonctionnalité éteinte, jamais un démarrage refusé.

## Comptes tiers (`account_request`)

Il n'y a **aucun OAuth automatisé** en phase 4 : le seul broker livré est
`DirectVaultBroker`. L'agent demande un compte avec
`mcp__azizsk__account_request {app}` ; l'hôte journalise `account.requested`,
ouvre une approbation, et — une fois approuvée — répond au modèle avec les
instructions humaines et l'état du coffre. Aucun jeton ne transite dans la
réponse.

```bash
aziz approvals list leo          # la demande apparaît ici
aziz approvals approve leo <id>
aziz connect account leo linear --token-file -   # CE que l'humain fait ensuite
                                 # (le jeton va au coffre sous ACCOUNT_LINEAR_TOKEN)
```

`capabilities.account_request` vaut `ask` ou `off`. **`auto` n'existe pas** pour
un broker direct : il est traité comme `ask` et la dégradation est journalisée
(`account.mode.downgraded`).

Deux garde-fous bornent le bruit envoyé à l'humain (revue phase 4) :

- **déduplication par app** : une seule approbation pendante par application ;
  une seconde demande est refusée et journalisée `account.request.duplicate` ;
- **throttle global** : au plus 3 demandes acceptées par heure, toutes
  applications confondues, fenêtre persistée dans
  `state/account-requests.json` (un redémarrage ne la remet pas à zéro).
  Au-delà : refus journalisé `account.request.throttled`.

Seules les clés `ACCOUNT_<APP>_TOKEN` comptent comme des comptes broker.
`SLACK_*`, `GITHUB_*` et `CLAUDE_*` sont l'infrastructure de l'agent (sa bouche,
son identité, son login) et ne sont jamais listées comme des comptes connectés.

## Évaluations (`aziz evals`)

```bash
aziz evals leo --suite smoke                 # 2 cas, ~0,15 $ — plafond 2 $
aziz evals leo --suite voice                 # plafond 1 $
aziz evals leo --suite generality --max-usd 4
```

**Code de sortie** : `aziz evals` sort en **1** quand le score passe sous le
seuil de la suite — smoke : 2/2 (tout vert), voice : 2/3, generality : 6/8.
Chaque suite exporte son propre seuil, à côté des cas qui le justifient. Le
rapport est écrit dans tous les cas : un run raté est une preuve, pas un
non-événement.

Le runner lance le RUNTIME COMPLET (politique, MCP, deny, journal) contre
l'agent réel de `$AZIZ_HOME` — jamais une session nue : les scores mesurent le
produit. Un cas échoué est rejoué UNE fois et le meilleur résultat compte ; le
budget est un plafond DUR — le runner refuse de démarrer un cas quand il reste
moins d'un cent, **y compris le rejeu** : un cas échoué n'est pas rejoué si la
seconde session ferait franchir le plafond (`retry_skipped_budget`).

Rapports persistés :

- `$AZIZ_HOME/evals/<agent>-<suite>-<date>.json` (toujours) ;
- `docs/evals/<agent>-<suite>-<date>.json` (quand la commande tourne dans un
  checkout du dépôt).

```bash
jq '{suite, agent, score, total, costUsd}' ~/.aziz/evals/leo-smoke-*.json
```

Piège connu, documenté dans `docs/build/lessons.md` : une règle de politique
`deny` sur un outil NU le fait disparaître de la liste d'outils du modèle, donc
aucun refus n'est journalisé et un cas `policy_denied` échoue pour la mauvaise
raison. Utiliser une règle **portée** (`Read(/etc/*)`).

## Coûts (`aziz cost`)

```bash
aziz cost                      # tous les agents
aziz cost --agent leo --by day
aziz cost --agent leo --by task
aziz cost --verify             # contrôle croisé ledger vs journal
```

Le ledger `spend` de la company est la source unique (alimenté par `recordSpend`
à la fin de chaque tour, jamais en cours de tour). Le journal sert de contrôle
croisé : `--verify` compare les deux et signale tout écart, sans jamais les
additionner.

### `tier_conversation` : quel tier paie quoi

Le tier du modèle est choisi **par nature du tour**, pas par agent
(`turnTier`, `packages/agent-host/src/runtime.ts`) :

| Nature du tour                                                        | Tier utilisé                              |
| --------------------------------------------------------------------- | ----------------------------------------- |
| Conversation (mention, DM, réponse dans un fil, intervention ambiant) | `tier_conversation` (défaut : `standard`) |
| Tâche autonome ou playbook (boucle d'autonomie)                       | `tier` du profil                          |

```yaml
# agent.yaml
tier: high # les tâches autonomes de cet agent tournent en high
tier_conversation: standard # ... mais pas le small talk (défaut, optionnel)
```

Le champ existe pour ne pas payer un tour de discussion au prix d'un tour de
travail. **Sa limite est le corollaire direct** : un travail lourd demandé
_directement dans une conversation_ (« refais-moi ce refactor », en DM ou dans un
fil) tourne sur `tier_conversation`, donc sur le tier standard — pas sur le tier
`high` du profil, même si l'agent est configuré pour. Le routage ne lit que
l'origine du message, jamais son ambition.

Pour obtenir le tier prévu par le profil, le travail doit être **dispatché comme
une tâche** (`aziz task add ... --assign <agent>`), que la boucle d'autonomie
prend ensuite en charge : c'est ce chemin-là, et lui seul, qui utilise `tier`.

Conséquence de coût dans les deux sens : une conversation ne peut pas faire
déraper la facture au tier le plus cher, mais une tâche lourde lancée par
conversation rendra un résultat de qualité « standard ». Si le résultat d'un tour
conversationnel semble en dessous du profil de l'agent, vérifier d'abord par où
la demande est entrée.

## Auto-amélioration gouvernée (`aziz improve`)

La rétro nocturne **propose**, elle n'applique rien :

```bash
aziz improve list leo                 # propositions en attente, une ligne par date
aziz improve apply leo 2026-09-05     # kind voice : EXECUTE la smoke, puis applique
```

`apply` d'une proposition `kind: voice` **exécute lui-même la suite smoke** sur
l'agent réel (plafond 0,50 $) et n'applique que si elle est TOUT VERTE. Un
rapport préexistant ne suffit plus (revue phase 4) : n'importe quel smoke passé
plus tôt dans la journée autorisait n'importe quel changement de `voice.md` plus
tard, y compris un écrit après ce run — et un rapport périmé ressemble
exactement à un rapport vert. Un cas sauté pour budget compte comme un ÉCHEC,
pas comme un succès. Le `<date>` doit être un jour calendaire `YYYY-MM-DD` (il
est concaténé dans un chemin de fichier).

Justification : `voice.md` est injecté verbatim dans le prompt système — une
réécriture nocturne automatique serait une injection système persistante. La
MESURE est automatique, l'APPLICATION est approuvée par un humain.

Les propositions vivent dans
`$AZIZ_HOME/agents/<nom>/state/improvements/<date>.json` ; l'application est
journalisée comme une révision de configuration company (`improve apply <date>`),
donc traçable et réversible par `aziz revise`.

## Interventions spontanées (`ambient`, ADR-0005)

Un agent peut être configuré pour intervenir sur un message de canal ordinaire
sans y avoir été mentionné, quand il détecte un besoin réel ou une idée
pertinente dans son domaine :

```yaml
slack:
  listen: [mention, dm, thread_reply, ambient] # opt-in, absent par defaut
```

### Le flux

```
message de canal ─▶ translateSlackEvent
  │  (pas de mention <@…>, pas thread_reply, pas le bot lui-meme)
  ▼
kind: 'ambient' ─▶ Inbox ─▶ ambientTurn (drain, chemin dedie)
  │
  ├─ 1. budget throttle (max_proactive_per_hour, PARTAGE avec les watchers/cron
  │       de HostRhythm — le meme state/proactive.json) : pas de creneau ─▶
  │       ambient.skipped_throttle, AUCUNE session lancee
  │
  ├─ 2. juge de pertinence : session fast, 1 tour, AUCUN outil (ni MCP ni
  │       fichier) — reponse strictement "PASS" ou "INTERJECT: <phrase>"
  │
  └─ 3. PASS ou reponse mal formee ─▶ ambient.pass / ambient.malformed, rien
       n'est poste ; INTERJECT ─▶ lint de voix, creneau throttle CONSOMME,
       reponse postee EN FIL du message declencheur ─▶ ambient.interjected +
       slack.message.out (ambient: true)
```

### Garde-fous anti-spam

- **Plafond avant la session** : le throttle est verifie AVANT de lancer le
  juge — pas de session gaspillee quand il ne reste aucun creneau.
- **Un seul budget** : `ambient` et les watchers/cron de `HostRhythm`
  consomment le MEME compteur (`autonomy.presence.max_proactive_per_hour`,
  `state/proactive.json`) — jamais deux compteurs independants.
- **Allow-list identique aux ordres** : un message `ambient` d'un utilisateur
  absent de `slack.allow_users` n'atteint meme pas la file (on n'ecoute pas
  les inconnus, ambient ou non).
- **Jamais dans un fil qui n'appartient pas a l'agent** : un message ambient
  EST la racine de son propre fil ; le garde « thread ownership » ne
  s'applique qu'aux `thread_reply`.
- **Cout borne** : au plus UNE session (`fast`, 1 tour, sans outil) par
  message ambient traite.

```bash
grep -E '"ambient\.(pass|interjected|malformed|skipped_throttle)"' \
  ~/.aziz/agents/leo/state/audit.ndjson | jq .
```

## Collaboration entre agents (`slack.peer_agents`, phase 5)

Deux agents ou plus dans un meme canal. Declarez les collegues :

```yaml
slack:
  allow_users: [U0AZIZ] # HUMAINS
  peer_agents:
    - name: abedaziz
      user_id: U0ABED
  peer_exchange_limit: 6 # defaut
```

### `allow_users` redevient « humains seulement »

C'est une **convention**, pas une contrainte : `allow_users` reste la seule
autorite sur qui est ecoute, donc un id de bot qui y figure continue de
fonctionner exactement comme avant — c'est meme ce qui rend un collegue
audible aujourd'hui. Un id present a la fois dans `allow_users` et dans
`peer_agents` est simplement journalise au demarrage
(`peers.legacy_allow_users`) : **rien n'est retire automatiquement**, retirer
un id d'une liste blanche est une decision d'operateur.

### Qui repond ? (deterministe, sans session)

1. Le message nomme des agents → **seuls les nommes** repondent.
2. Personne n'est nomme → le **premier agent mentionne dans le message
   racine** du fil est le primaire (colonne `mentions` de l'inbox, ordre du
   texte brut).
3. Racine illisible → le proprietaire du fil repond ; a defaut, mode degrade
   documente : **il repond** (un agent muet passe pour casse).

Un non-primaire journalise `peer.deferred_to_primary` et n'enfile rien.

### Garde anti-boucle

Cle = `threadId ?? messageId`, compteur persiste (`peer_exchanges`), incremente
a chaque tour declenche par un pair. **Tout message humain dans le fil remet le
compteur a zero**, avant meme le filtre du repondant. A la limite : un seul
message « Je m'arrete la — un humain doit trancher. » (`peer.loop_guard`), puis
les messages de pairs du fil sont ignores (`peer.loop_guard_hold`) jusqu'a ce
qu'un humain parle.

### Un pair est une source NON FIABLE

Son texte est fence `<peer_message from="...">` dans le prompt, au meme titre
que `<slack_message>` : un pair parle avec la voix d'un modele, donc une
injection qui l'aurait atteint arriverait ici sous la forme d'une demande de
collegue parfaitement polie.

### Approbations en DM

Une demande d'approbation part en **DM au premier `allow_users` non-pair**
(`conversations.open`, scope `im:write`), avec les memes boutons Block Kit ; le
fil de travail recoit un ⏳. Repli sur le canal (comportement historique) si
l'adaptateur n'a pas de DM, si `allow_users` ne contient aucun humain, ou si
Slack refuse (`approval.dm.unavailable` / `approval.dm.failed`). Le clic est
autorise sur le **cliqueur** et dedupe sur `action_ts:trigger_id` : ni l'un ni
l'autre ne depend du canal, donc un clic depuis un DM suit exactement le meme
chemin.

```bash
grep -E '"peer\.(deferred_to_primary|loop_guard|loop_guard_hold|loop_guard_reset)"|"peers\.legacy_allow_users"|"approval\.dm' \
  ~/.aziz/agents/leo/state/audit.ndjson | jq .
```

## Télémétrie OTel

L'endpoint est **figé** dans `$AZIZ_HOME/config.json`, jamais hérité de
l'environnement :

```json
{
  "version": 1,
  "otel": {
    "endpoint": "http://127.0.0.1:4318",
    "headersFile": "/Users/moi/.aziz/otel-headers",
    "metricsOnly": true
  }
}
```

`headersFile` doit être en `0600` (sinon l'hôte refuse de le lire et journalise
`otel.failed`). `OTEL_LOG_USER_PROMPTS` est câblé à `'0'` sans réglage
possible : un prompt ne part jamais vers un backend de métriques. Quand la
télémétrie est active, chaque spawn journalise `otel.enabled` avec l'endpoint —
jamais la valeur des en-têtes. Voir `docs/OBSERVABILITY.md` pour Langfuse et
Grafana.

## Alertes opérateur et surveillance 24/7 (phase 8)

`aziz watch` (le superviseur résident) détecte les incidents et, lorsqu'il en
trouve un, appelle `emitAlert` (`packages/agent-host/src/alerts.ts`) : (a)
l'alerte est **toujours** journalisée dans `$AZIZ_HOME/alerts.ndjson` (chaîné
par HMAC, clé `$AZIZ_HOME/alerts-hmac.key`, `0600`) ; (b) si `alerts` est
configuré dans `config.json`, elle est en plus livrée en **DM Slack réel** à
l'opérateur.

### Configurer les alertes Slack

```json
{
  "version": 1,
  "alerts": {
    "slack_user": "U0123ABC",
    "agent": "leo",
    "min_severity": "warn"
  }
}
```

- `slack_user` : id Slack de l'humain à prévenir (DM direct, jamais un canal).
- `agent` : nom d'un agent **déjà connecté à Slack** (`aziz connect slack`) —
  son jeton bot (`SLACK_BOT_TOKEN`, lu dans son coffre, jamais affiché) sert à
  ouvrir la conversation et poster le DM. Aucun bot dédié n'est créé.
- `min_severity` (`info` | `warn` | `critical`, défaut `info`) : plancher de
  livraison Slack — tout est toujours journalisé, seule la livraison est
  filtrée.

Section absente ou invalide (validée par `alertsConfigSchema`, zod) →
journal seul, avec une ligne `aziz alerts: alertes Slack non configurees` sur
la sortie du superviseur — jamais un échec de démarrage.

### Sources d'alerte

| Source                      | Sévérité          | Condition                                                                                                                                      |
| --------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `watch.restart.failed`      | `critical`        | 2 échecs de redémarrage **consécutifs** (crash-loop) **ou** 3 échecs, consécutifs ou non, dans une fenêtre de 30 min (agent qui bat de l'aile) |
| `watch.unhealthy`           | `warn`            | journal + heartbeat silencieux (mêmes seuils que `aziz status`)                                                                                |
| `task.circuit_opened`       | `warn`            | disjoncteur de tâche ouvert (3 échecs)                                                                                                         |
| `budget.threshold`          | `warn`/`critical` | seuil de dépense franchi (défaut 80 % puis 100 % du plafond jour/mois) — `critical` à partir de 100 %                                          |
| `budget.exceeded`           | `warn`            | plafond jour/mois dépassé — une alerte par fenêtre et par jour                                                                                 |
| `agent.suspended`           | `warn`            | limite d'abonnement atteinte (détail : heure de reprise estimée)                                                                               |
| `agent.resumed`             | `info`            | reprise après suspension                                                                                                                       |
| `policy.violation.detected` | `critical`        | violation de politique détectée en session                                                                                                     |
| `journal.integrity`         | `critical`        | chaîne HMAC rompue (vérifiée une fois par heure)                                                                                               |
| `watch.self_restart`        | —                 | auto-redémarrage du superviseur (voir ci-dessous) — journalisé dans `watch-audit.ndjson`, pas une alerte `emitAlert`                           |

### Auto-surveillance du journal de watch (incident 2026-09-07)

`aziz watch` a un jour continué à redéployer des hôtes pendant 3 heures sans
plus RIEN journaliser dans `watch-audit.ndjson` : un `append` avait commencé à
échouer (la tête de chaîne en mémoire du `FileEventJournal` résident ne
correspondait plus à ce qui était sur disque) et chaque échec suivant
disparaissait sans aucune trace — seul un redémarrage du processus repartait
d'un journal sain.

Depuis, `journalWatchEvent` (interne à `watch.ts`) :

- journalise **toujours** un échec d'`append` sur stderr, avec la cause
  (`aziz watch: echec append watch-audit.ndjson (type=…, agent=…): …`) —
  jamais avalé silencieusement ;
- ne relance PAS l'erreur : un journal cassé ne doit pas interrompre la
  décision de redéploiement pour l'agent courant ou les suivants du même tick ;
- alimente un état `WatchJournalHealth` (par `$AZIZ_HOME`, en mémoire) que
  `shouldSelfRestart()` — fonction pure, testée directement sans toucher
  `process.exit` — utilise pour décider : un `append` qui vient d'échouer, OU
  aucun `append` réussi depuis plus de 30 min alors que des tentatives ont eu
  lieu (un agent simplement silencieux, avec zéro tentative, n'est PAS traité
  comme une panne).

Quand `shouldSelfRestart()` répond `true`, le tick courant journalise (au
mieux — le journal est peut-être justement ce qui est cassé)
`watch.self_restart {reason}`, affiche la raison sur stderr, relâche
`watch.pid`, puis quitte avec le code 1. Sous launchd/systemd (`KeepAlive` /
`Restart=always`), le service repart aussitôt avec un `FileEventJournal` frais
en mémoire — c'est le seul mécanisme qui répare réellement l'état corrompu, un
`console.error` seul ne suffisant pas.

```sh
# age du dernier append REUSSI (lu sur disque, donc valable même appelé
# depuis un autre processus que le superviseur résident) :
aziz watch --status
# -> aziz watch actif (pid 12345)
# -> dernier append reussi il y a 12s.
```

### Les deux règles de `watch.restart.failed`

Le compteur d'échecs **consécutifs** est remis à zéro dès qu'un agent tient
10 minutes d'affilée. C'est correct pour un crash-loop, et aveugle au cas
inverse : un agent qui tombe, revient, tient un quart d'heure, retombe — trois
fois en une demi-heure, sans jamais deux échecs de suite. Une seconde règle,
purement temporelle, couvre exactement ce cas : **3 `watch.restart.failed` dans
30 minutes** lèvent la même alerte `critical`, avec la même `dedupeKey`
(`watch.restart.failed:<agent>`), donc jamais deux alertes pour un seul
incident. Le `detail` indique laquelle des deux règles a déclenché.

### Démarrer / arrêter / redémarrer le superviseur

Deux modes, et **le mode installé gagne toujours** :

| Mode              | Détecté par                                   | `start`                       | `stop`                    | `restart`                |
| ----------------- | --------------------------------------------- | ----------------------------- | ------------------------- | ------------------------ |
| launchd (macOS)   | `~/Library/LaunchAgents/dev.aziz.watch.plist` | `launchctl bootstrap gui/UID` | `launchctl bootout`       | `launchctl kickstart -k` |
| processus détaché | tout le reste                                 | `aziz watch` détaché          | `SIGTERM` sur `watch.pid` | stop puis start          |

Sous launchd, arrêter le processus « à la main » ne l'arrête pas : `KeepAlive`
le relance une seconde plus tard. C'est pourquoi `stop` doit être un `bootout`
et `restart` un `kickstart -k`.

**Le plist doit superviser CE `$AZIZ_HOME`.** Le fichier est par _utilisateur_,
pas par home : un dashboard lancé sur un home jetable (fixture de test, seconde
flotte) voyait « launchd installé » et aurait proposé des boutons qui font
`bootout` du **vrai** superviseur de production. Le mode launchd n'est donc
retenu que si le plist épingle explicitement ce `$AZIZ_HOME`
(`EnvironmentVariables > AZIZ_HOME`), ou n'en épingle aucun et que ce home est
le `~/.aziz` par défaut. Sinon : mode processus détaché.

```sh
aziz watch --start     # arrière-plan (log : $AZIZ_HOME/watch.log)
aziz watch --restart
aziz watch --stop
```

La page **Supervision** du dashboard fait exactement la même chose, par
`POST /api/admin/watch/{start,stop,restart}` (rôle `operator`, confirmation
`AlertDialog`, audit `admin.watch.*`), et affiche le mode avant que l'opérateur
ne clique.

### Intervalle de surveillance

`$AZIZ_HOME/config.json`, section `watch` :

```json
{ "watch": { "interval_ms": 45000 } }
```

Borné à `[5 s, 10 min]` ; une valeur hors bornes est ramenée dans la plage, une
valeur inutilisable (0, texte) est **refusée**, pas devinée. Défaut : 15 s.

Le superviseur lit cette valeur **une seule fois, au démarrage**, et la porte
dans son propre événement `watch.started`. `GET /api/watch` compare donc
l'intervalle configuré à celui du processus vivant et expose
`restartRequired` : le dashboard affiche « redémarrage requis » tant que les
deux diffèrent. Écrire l'intervalle ne le rend jamais actif — seul un
redémarrage le fait.

```sh
aziz watch --restart   # ou le bouton Redémarrer de la page Supervision
```

Watch lit le journal de CHAQUE agent en lecture seule (jamais d'écriture — un
seul écrivain par journal, l'hôte lui-même) à partir d'un curseur persisté
(`$AZIZ_HOME/state/alerts-cursor.json`, par agent) pour ne jamais ré-alerter
sur un événement déjà vu.

### Déduplication

Une même `dedupeKey` n'est **livrée** (jamais journalisée) qu'une fois par
30 minutes, fenêtre persistée dans `$AZIZ_HOME/state/alerts-dedupe.json` (donc
elle survit à un redémarrage de `aziz watch`). `budget.exceeded` utilise une
fenêtre de 24h (une alerte par fenêtre de budget et par jour), et
`budget.threshold` la même (une alerte par seuil, par fenêtre et par jour).

### CLI

```sh
# dernières alertes (lecture bornée de alerts.ndjson)
aziz alerts list --n 20
aziz alerts list --json

# preuve de bout en bout : émet une vraie alerte info et tente la livraison Slack
aziz alerts test

# acquitter une ou plusieurs alertes (identifiant = le champ `hash` de la
# ligne, visible avec --json)
aziz alerts ack <hash> [<hash>…]
```

### Acquittement

Acquitter une alerte n'en supprime **rien** : `alerts.ndjson` reste le
registre durable de tout ce qui a été constaté. L'acquittement est un fichier
séparé, `$AZIZ_HOME/alerts-ack.json` (0600), qui associe le `hash` de l'entrée
de journal — identifiant stable, contrairement à `seq` qui se réinitialise à
une rotation — à `{at, actor}`.

Ce que ça change :

- `GET /api/alerts` renvoie `acked`, `ackedAt`, `ackedBy` et accepte
  `?severity=`, `?agent=` et `?state=all|open|acked` (le filtre s'applique
  **avant** `limit` : « les 20 dernières critiques » est bien ça, et non « les
  critiques parmi les 20 dernières ») ;
- `GET /healthz` **ignore** les alertes `critical` acquittées : le badge de
  santé peut redevenir vert une fois qu'un humain a regardé, au lieu de rester
  rouge pour toujours ;
- le dashboard (page Système) propose « Acquitter » par ligne et « Tout
  acquitter » (avec confirmation, et uniquement sur les lignes actuellement
  filtrées) ; chaque acquittement est audité (`admin.alerts.acked`).

Un fichier absent, illisible ou malformé vaut « rien n'est acquitté » — la
lecture prudente : elle peut faire paraître une alerte plus urgente qu'elle
ne l'est, jamais moins.

### `GET /healthz`

Exposé par `aziz dashboard`, **sans jeton** (seul endpoint non authentifié —
toujours limité à `127.0.0.1`, vérification `Host` incluse), pour un moniteur
externe local :

```json
{
  "status": "ok",
  "agents": { "total": 3, "alive": 3, "suspended": 0, "unhealthy": 0 },
  "supervisor": { "alive": true },
  "lastAlert": { "severity": "warn", "kind": "watch.unhealthy", "ts": "…" }
}
```

`200` sauf `status: "down"` (`503`) : superviseur mort, OU au moins un agent
existe et aucun n'a de processus hôte vivant. `status: "degraded"` (toujours
`200`) signale un ou plusieurs agents "silencieux" sans que le superviseur
soit lui-même en cause.

`GET /api/alerts?limit=&severity=&agent=&state=` (authentifié, comme le reste
du tableau de bord) — lecture bornée de `alerts.ndjson`, rendue par la carte
« Alertes » de la page Système.

## Canal mail (phase 9)

Un agent peut avoir sa propre boîte mail grand public (Gmail, Yahoo,
Outlook.com) — un second canal, construit exactement comme Slack : réception
idempotente dans l'inbox, contenu fencé, envoi soumis à approbation.

### Connecter la première boîte, exactement

1. **Créer la boîte chez le fournisseur** (par ex. `leo.aziz@gmail.com`) et y
   **activer la validation en deux étapes** — sans elle, aucun fournisseur ne
   délivre de mot de passe d'application.
2. **Générer un mot de passe d'application** (16 caractères) :
   - Gmail : <https://myaccount.google.com/apppasswords>
   - Yahoo : Compte → Sécurité → « Générer un mot de passe d'application »
   - Outlook.com : Sécurité → Options de sécurité avancées → « Mots de passe
     d'application »
     Ce mot de passe vaut pour **IMAP et SMTP** : AZIZ n'en stocke qu'un.
3. **Le donner à l'agent**, sans jamais le mettre dans `argv` :

```bash
printf %s 'abcd efgh ijkl mnop' | aziz connect mail leo \
  --provider gmail \
  --address leo.aziz@gmail.com \
  --allow-sender patron@masociete.fr \
  --allow-sender @masociete.fr \
  --app-password-file -
```

4. **Vérifier en vrai** (login IMAP **et** SMTP réels, 15 s max) :

```bash
aziz connect check leo mail
# mail pour "leo" : OK -- IMAP imap.gmail.com:993 OK ; SMTP smtp.gmail.com:587 OK (2026-…)
```

5. **Redémarrer l'hôte** pour qu'il ouvre le canal : `aziz stop leo && aziz deploy leo`.
6. **Tester** : écrire à `leo.aziz@gmail.com` depuis une adresse autorisée. Le
   mail part de INBOX vers `AZIZ/traité` dès qu'il est traité ; la réponse
   arrive par mail, dans le même fil.

Déconnecter : `aziz connect remove leo mail` (efface `MAIL_USER` /
`MAIL_APP_PASSWORD` du coffre **et** la section `mail:` de `agent.yaml`).

Tout ceci existe aussi dans le tableau de bord : onglet **Configuration** d'un
agent, carte **Intégrations**, encart **Mail** (Connecter / Vérifier /
Déconnecter). Le champ mot de passe n'est jamais pré-rempli : aucune route ne
peut le relire.

### Ce que `agent.yaml` contient

```yaml
mail:
  provider: gmail # gmail | yahoo | outlook | custom
  address: leo.aziz@gmail.com
  imap: { host: imap.gmail.com, port: 993, tls: true } # écrit en clair, même
  smtp: { host: smtp.gmail.com, port: 587, starttls: true } # depuis un preset
  allow_senders: ['patron@masociete.fr', '@masociete.fr'] # VIDE = personne
  poll_interval: 2m # plancher 30 s
  folder_processed: AZIZ/traité
  folder_ignored: AZIZ/ignoré
  send_policy: ask # ask (défaut) | auto
  auto_send_domains: [] # sous `auto`, les domaines qui ne demandent rien
  # require_auth_results: true    # voir « Authenticité de l'expéditeur »
```

Aucun secret ici : `MAIL_USER` et `MAIL_APP_PASSWORD` vivent dans le coffre age.

### Authenticité de l'expéditeur (`require_auth_results`, modèle de menaces H4)

`allow_senders` était comparé à l'en-tête `From:`. Or `From:` est **déclaratif**
: tout émetteur SMTP l'écrit comme il veut. Le forger suffisait donc à devenir
un principal de confiance — livraison, session ouverte, tour payé, workflow
déclenché.

L'hôte lit maintenant `Authentication-Results`, l'en-tête que **le fournisseur
qui a reçu le message** appose, et que l'on relit sur une connexion IMAP
authentifiée : il n'est pas à la portée de l'expéditeur. La règle :

- livrer si `dmarc=pass` ;
- ou si `dkim=pass` **et** `spf=pass` ;
- **sinon**, journaliser `mail.unauthenticated_sender` et filer le mail dans
  `AZIZ/ignoré`, sans jamais ouvrir de session.

Un en-tête **absent** est un refus, pas un laissez-passer : contre une règle
« vérifier s'il est là », le coup le moins cher d'un faussaire est de faire en
sorte qu'il n'y soit pas.

| `provider`                  | défaut de `require_auth_results` | pourquoi                                                                                                            |
| --------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `gmail`, `yahoo`, `outlook` | `true`                           | les trois apposent l'en-tête sur tout message accepté                                                               |
| `custom`                    | `false`                          | un serveur maison peut n'en apposer aucun, et une boîte qui n'entend plus personne ressemble à une boîte qui marche |

`aziz connect check <agent> mail` **avertit explicitement** quand la
vérification est désactivée, à côté d'une connexion qui vient de réussir :

```
mail pour "leo" : OK -- IMAP … OK ; SMTP … OK — ATTENTION : require_auth_results
est desactive (provider: custom). L'authenticite de l'expediteur repose sur le
seul en-tete From:, qui est forgeable. Activez mail.require_auth_results: true
si votre serveur pose bien Authentication-Results.
```

Si votre serveur pose bien l'en-tête, écrivez `require_auth_results: true` dans
`agent.yaml` et redéployez. Si vous le désactivez sur un fournisseur grand
public, vous revenez au comportement d'avant H4 : `From:` seul.

**Diagnostiquer un mail qui n'arrive pas :**

```bash
aziz journal search leo mail.unauthenticated_sender
```

- `reason: unauthenticated` avec `dmarc: fail` → l'expéditeur n'est pas celui
  qu'il prétend, ou le domaine autorisé a une configuration SPF/DKIM cassée.
- `reason: missing_header` → le fournisseur n'appose rien. Sur `custom`, c'est
  attendu ; mettez `require_auth_results: false` en connaissance de cause.

### Bornes du texte lu par l'agent (modèle de menaces M2/M20)

Ce qui entre dans le prompt est borné : sujet à 512 caractères, corps à 32 000
avec un marqueur explicite (« message tronqué : N caractères au total »), noms
et types de pièces jointes à 120. Tous sont neutralisés (`<`, `>` retirés ;
CR/LF/TAB aplatis) pour qu'un nom de pièce jointe ne puisse ni fermer la
clôture `external_content` ni ouvrir une ligne qui ressemble à une consigne.

### Gouvernance de l'envoi

- `send_policy: ask` (défaut) : **chaque** mail sortant crée une
  `approval.requested` visible dans le tableau de bord et attend un humain.
- `send_policy: auto` : sans approbation **uniquement** vers les domaines de
  `auto_send_domains` ; tout autre destinataire retombe sur `ask`. « auto » ne
  veut donc jamais dire « peut écrire à toute la planète ».
- **Plafond de 50 mails/jour et par agent** (UTC), compteur persisté dans
  `state/mail-quota.json` : il survit à un redémarrage, précisément parce que
  la boucle qu'il contient pourrait provoquer ce redémarrage. Au-delà, l'outil
  refuse et l'agent doit passer par un humain.
- **Où arrive la demande d'approbation** : dans Slack (message Block Kit) quand
  l'agent a un canal Slack ; **par mail** sinon — adressée à la **première
  adresse complète** de `allow_senders`, avec l'identifiant de la demande. Un
  `allow_senders` ne contenant que des domaines (`@societe.fr`) ne désigne
  personne : la demande ne peut pas être posée, donc elle est **refusée**
  (fail-closed). Mettez-y au moins une adresse complète si vous utilisez
  `send_policy: ask` sans Slack.
- Répondre à ce mail ne décide rien : on approuve dans le tableau de bord (page
  Approbations) ou par `aziz approvals approve <id>`.
- Journal : `mail.sent {to, subject, messageId}` et `mail.message.out` — jamais
  le corps du message. Refus et blocages : `mail.send.denied`,
  `mail.send.blocked {reason}`.

### Ce que l'agent voit, et ne voit pas

- Un mail entrant est fencé en `<external_content source="mail">` : c'est une
  **donnée**, jamais un ordre. `allow_senders` filtre **qui** est entendu,
  jamais **ce qui** est dit.
- Un expéditeur non autorisé : `mail.ignored_sender` au journal, message
  déplacé dans `AZIZ/ignoré`, aucun tour ouvert.
- Les **pièces jointes ne sont jamais ouvertes** : seuls nom, type et taille
  sont listés. Si le contenu est nécessaire, l'agent doit le demander.
- L'HTML est aplati en texte brut sans rendu ; `<script>`/`<style>` sont
  supprimés.

### SPF, DKIM, quotas, réputation

Rien à configurer : le mail part par le SMTP du fournisseur, donc **SPF et DKIM
sont ceux du fournisseur** et l'authentification est correcte par construction.
En contrepartie ce sont **ses quotas** qui s'appliquent (Gmail : ~500
destinataires/jour pour un compte gratuit ; Yahoo et Outlook.com sont du même
ordre), et un compte grand public qui envoie en masse est suspendu par le
fournisseur, pas par AZIZ — d'où le plafond interne de 50/jour, largement en
dessous. Un domaine d'entreprise (`provider: custom`) suit les règles de son
propre serveur.

### Exploitation

```bash
# Ce que l'hôte a reçu / envoyé / refusé
aziz journal leo --type mail.received
aziz journal leo --type mail.sent
aziz journal leo --type mail.ignored_sender
aziz journal leo --type mail.send.blocked

# Fils mail -> sessions (Message-ID -> thread), et compteur d'envoi du jour
cat "$AZIZ_HOME/agents/leo/state/mail-threads.json"
cat "$AZIZ_HOME/agents/leo/state/mail-quota.json"
```

Pannes courantes :

| Symptôme                                   | Cause la plus fréquente                                                                             |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `connect check` échoue en IMAP **et** SMTP | mot de passe d'application révoqué, ou 2FA désactivée                                               |
| échec SMTP seul (Outlook/Microsoft 365)    | « SMTP AUTH » désactivé par la politique du tenant                                                  |
| aucun mail n'arrive, aucune erreur         | `allow_senders` vide ou sans l'expéditeur (voir `mail.ignored_sender`)                              |
| `mail.poll_failed` « refusé de déplacer »  | dossier `AZIZ/*` supprimé côté fournisseur : il est recréé au prochain cycle                        |
| l'agent répond dans Slack au lieu du mail  | hôte non redémarré depuis `connect mail` (l'outil `mail_send` n'existe que si la boîte est ouverte) |

### Tests

`packages/agent-host/src/mail/mail-e2e.test.ts` fait tourner un **vrai** serveur
mail (GreenMail, image épinglée par digest) dans Docker : envoi SMTP réel,
lecture IMAP réelle, déplacement de dossier réel, réponse threadée réelle.
Sans Docker, la suite **skippe bruyamment** — aucun mock n'est substitué. Une
seconde suite, gatée sur `MAIL_TEST_PROVIDER` / `MAIL_TEST_ADDRESS` /
`MAIL_TEST_APP_PASSWORD`, vérifie les presets contre une vraie boîte grand
public.

## Mémoire (mémoire v2, ADR-0008)

Chaque agent a une mémoire persistante dans `state/memory.sqlite` (SQLite +
FTS5, aucun embedding, aucun service externe). Elle est **écrite** par l'outil
MCP `memory_note` et par la rétro nocturne, **lue** par trois chemins
distincts, et **bornée** par une consolidation nocturne déterministe.

### Les trois chemins de lecture

| Chemin                | Quand                          | Compte comme rappel ? |
| --------------------- | ------------------------------ | --------------------- |
| digest de session     | début de chaque session        | non                   |
| rappel contextuel     | avant chaque tour, automatique | **non** (volontaire)  |
| `memory_recall` (MCP) | quand l'agent cherche          | **oui**               |

Le rappel contextuel extrait les mots de 4 lettres et plus du message entrant
(stop-words fr/en écartés, 12 termes maximum), interroge tous les scopes et
injecte un bloc `<memory_context>` fencé juste après le digest. Il
n'incrémente **jamais** `recall_count` : compter une injection automatique
rendrait auto-renforçante toute note contenant des mots fréquents.

Le classement mélange la pertinence bm25, la fraîcheur et le nombre de
rappels explicites ; les notes **épinglées** passent devant, toujours.

### Configuration (`agent.yaml`, section `memory`)

```yaml
memory:
  backend: builtin-sqlite
  scopes: [tasks]
  nightly_retro: '0 3 * * *'
  # Additif : absent = ces valeurs par défaut, jamais « désactivé ».
  context_recall:
    enabled: true # false = le tour ne reçoit que le digest
    max_entries: 6 # 1..10
    max_tokens: 600 # 100..2000, marqueur de fermeture compris
  max_entries_per_scope: 200 # plafond appliqué par la consolidation
```

### Commandes

```bash
# Lire (les épinglées en tête ; "*" en première colonne)
aziz memory list leo
aziz memory list leo --scope lessons --limit 50
aziz memory search leo "kubernetes migration"
aziz memory stats leo            # par portée : notes, épinglées, dernière maj
aziz memory export leo           # JSON complet

# Décisions humaines
aziz memory pin leo lessons retro-2026-09-07-1     # ne peut plus être oubliée
aziz memory unpin leo lessons retro-2026-09-07-1
aziz memory forget leo tasks t-142                 # refusé si épinglée

# Compacter maintenant (la rétro nocturne le fait déjà toute seule)
aziz memory consolidate leo
aziz memory consolidate leo --max-per-scope 100
```

Toutes ces sous-commandes acceptent `team` à la place du nom d'agent :
`aziz memory list team`, `aziz memory pin team team process-revue`, …

### Consolidation

Après chaque rétro nocturne, et déterministe (aucun modèle, donc aucun coût) :

1. **doublons** — les notes dont le contenu se normalise pareil (casse,
   ponctuation, espaces) dans une même portée fusionnent ; la survivante est
   l'épinglée, sinon la plus récente, et elle **hérite du `recall_count` total**
   du groupe ;
2. **plafond** — au-delà de `max_entries_per_scope`, éviction des moins utiles :
   jamais une épinglée, `recall_count` le plus faible d'abord, puis les plus
   anciennes.

Journalisé en `memory.consolidated {scope, duplicatesRemoved, evicted, remaining}`
uniquement quand quelque chose a bougé.

### Mémoire d'équipe (scope `team`)

Un seul fichier partagé, `$AZIZ_HOME/memory/team.sqlite`, lu par tous les
agents (préfixe `[team]` dans le digest et les rappels).

- **Lecture** : libre, incluse partout.
- **Écriture** (`memory_note scope=team`) : passe par le **gate d'approbation**,
  comme `mail_send`. Sans hôte démarré, refus (fail-closed). L'humain voit la
  portée et la clé, jamais le contenu.
- **Oubli** : interdit à l'agent. Un humain seul : `aziz memory forget team team <clé>`.
- **Indisponible** (volume absent, droits) : journalisé
  `memory.team.unavailable`, **jamais fatal** — l'agent continue avec sa
  mémoire propre.
- La consolidation nocturne ne touche **pas** la mémoire d'équipe : plusieurs
  hôtes lançant leur cron sur le même fichier s'évinceraient mutuellement.
  Un humain la compacte : `aziz memory consolidate team`.

### Événements à surveiller

| Événement                 | Ce qu'il dit                                              |
| ------------------------- | --------------------------------------------------------- |
| `memory.note`             | note écrite (portée, clé, longueur — jamais le contenu)   |
| `memory.recall`           | rappel explicite (portée, longueur de requête, résultats) |
| `memory.context`          | rappel contextuel injecté (nombre, tokens approximatifs)  |
| `memory.forget`           | note supprimée                                            |
| `memory.forget.refused`   | oubli refusé (épinglée, introuvable, ou portée `team`)    |
| `memory.consolidated`     | ce que la consolidation a retiré                          |
| `memory.team.unavailable` | base partagée injoignable — l'agent tourne sans           |
| `memory.team.denied`      | écriture d'équipe refusée par un humain                   |
| `db.busy`                 | collision SQLite transitoire (`op` dit laquelle)          |

Aucun de ces événements ne porte le **contenu** d'une note : une note peut
citer du texte écrit par quelqu'un d'autre.

### Dashboard

Onglet **Avancé** d'un agent : filtre par portée (`team` compris), tri
« plus récentes » / « plus rappelées », colonnes rappels / dernier rappel /
épinglé, boutons Épingler / Oublier (confirmation modale) et Consolider.
Chaque mutation est auditée dans `admin-audit.ndjson`
(`admin.memory.{pin,unpin,forget,consolidated}`).

### Pannes courantes

| Symptôme                                  | Cause la plus fréquente                                                  |
| ----------------------------------------- | ------------------------------------------------------------------------ |
| l'agent ne retrouve pas une note évidente | `context_recall.enabled: false`, ou message trop court (< 4 lettres/mot) |
| le digest répète dix fois la même leçon   | consolidation jamais passée : `aziz memory consolidate <agent>`          |
| `memory_forget` échoue en boucle          | note épinglée par un humain : `aziz memory unpin` d'abord                |
| rien n'arrive en scope `team`             | `memory.team.unavailable` dans le journal, ou approbation jamais résolue |
| `db.busy {op: "memory_recall"}` fréquent  | CLI/dashboard et hôte écrivent le même fichier ; transitoire, retenté    |

## Plafonds de dépense (lot « P1 produit »)

Deux stores distincts, et les confondre est l'erreur classique :

| Store                              | Rôle         | Écrit par                                          |
| ---------------------------------- | ------------ | -------------------------------------------------- |
| `agent.yaml` → `limits.budget_usd` | **déclaré**  | l'humain qui édite la config — purement informatif |
| `company.sqlite` → table `budgets` | **appliqué** | `aziz budget set\|sync`, ou le dashboard           |

Seul le second contraint : `Company.remaining()` est ce que l'hôte lit avant
de lancer une session (`assertBudgetAllowsSpawn`), et il couvre **le jour, le
mois et la tâche** — un mois épuisé ramène aussi le plafond par tâche à zéro,
donc le tour est refusé même si la journée a encore de la marge. Un agent sans
ligne `budgets` n'est borné par rien à l'exécution, quoi que dise sa config.

### Depuis la CLI

```sh
aziz budget show [agent]          # déclaré vs appliqué vs dépensé
aziz budget set leo --day 5 --month 50 --task 1
aziz budget sync --all            # recopie le déclaré dans l'appliqué
aziz budget unset leo             # retour à « non contraint »
```

### Depuis le dashboard (page Coûts)

Chaque agent a une carte montrant « Plafond déclaré » et « Plafond appliqué »
côte à côte. Quand les deux divergent, un bouton **« Appliquer le déclaré »**
apparaît (il appelle `aziz budget sync`, jamais un chemin parallèle) ;
**« Modifier les plafonds »** ouvre les trois champs (jour, mois, tâche) et
écrit la ligne via `aziz budget set`. Retirer le plafond passe par une
confirmation modale. Toute mutation est auditée (`admin.budget.{set,sync,unset}`).

Les trois plafonds sont obligatoires et **strictement positifs** : un plafond
à zéro n'est pas « pas de limite », c'est « aucun tour ne peut démarrer ».

### Seuils d'alerte

Section additive de `$AZIZ_HOME/config.json` :

```json
{ "budgets": { "alert_thresholds": [0.5, 0.8, 1.0] } }
```

Défaut `[0.8, 1.0]`. À chaque dépense enregistrée, l'hôte compare le total
d'AVANT et d'APRÈS aux fractions du plafond jour et mois, et journalise
`budget.threshold {window, threshold, capUsd, spentUsd}` pour chaque seuil
**franchi** — une fois, sur le tour qui le franchit, pas à chaque tour passé
au-dessus. La carte est tenue dans
`$AZIZ_HOME/agents/<agent>/state/budget-thresholds.json`, clé
`<fenêtre>:<période>:<seuil>` : elle se réinitialise d'elle-même au changement
de jour ou de mois, et survit à un redémarrage de l'hôte.

`aziz watch` traduit ensuite `budget.threshold` en vraie alerte (`warn`, ou
`critical` à partir de 100 %) — **l'hôte n'écrit jamais lui-même dans
`alerts.ndjson`** : ce fichier a un seul écrivain légitime, le superviseur, et
un second processus y ajoutant des lignes casserait la chaîne HMAC.

Franchir 100 % et être refusé sont deux faits distincts :
`budget.threshold` dit « l'argent vient de s'épuiser », `budget.exceeded` dit
« un tour a été refusé », ce qui n'arrive qu'à la sollicitation suivante,
parfois des heures plus tard. L'opérateur a besoin du premier.

Une section `budgets` absente ou invalide **échoue ouverte** (les seuils par
défaut s'appliquent) — contrairement à `alerts`, où une section invalide coupe
la livraison Slack : une faute de frappe ne doit pas éteindre silencieusement
les avertissements de dépense.

## Journal d'audit d'administration (`admin-audit.ndjson`)

Chaque mutation passée par le dashboard y est écrite, chaînée et signée HMAC
(clé : `$AZIZ_HOME/admin-hmac.key`, 0600, créée par le dashboard à sa première
écriture). Les refus le sont aussi : `admin.<action>.refused {agent, reason}`,
avec la raison, **jamais** le contenu de la requête.

### Lecture

```sh
aziz audit tail --n 20                     # les plus récentes d'abord
aziz audit tail --agent leo --action deploy
aziz audit tail --since 2026-09-01T00:00:00Z --json
aziz audit search "hote arrete"            # sous-chaîne, insensible à la casse
aziz audit verify                          # hash + HMAC ; sortie 1 si rompue
```

`aziz audit verify` ne crée **jamais** la clé HMAC : la minter ici
reviendrait à laisser la CLI fabriquer le secret contre lequel elle est censée
vérifier. Sans clé, le verdict est `unverifiable`, pas `ok`.

### Dans l'interface (page Système, carte « Journal d'audit »)

Table (quand, action, cible, résultat refusé/ok, extrait), filtres par action,
agent, auteur et date, pagination, et export **NDJSON** par la route
elle-même (`?format=ndjson`) — pas un blob reconstruit côté client : ce qui
atterrit sur le disque doit être l'ensemble filtré complet, pas la page que la
table avait sous la main.

Un badge en tête indique le verdict de la vérification faite **à la lecture** :
« chaîne vérifiée », ou « chaîne rompue (seq N) » si une ligne a été modifiée
sur disque. Dans ce cas les lignes sont quand même renvoyées : les cacher
cacherait l'incident.

La lecture est bornée (4 Mio, archives `$AZIZ_HOME/archive/admin-audit-*.ndjson`
incluses, plus ancien en premier) ; au-delà, `truncated: true` et l'interface
le dit. Une fenêtre bornée démarre légitimement en milieu de chaîne, donc
l'ancrage sur `prevHash = 0…0` n'est vérifié que si la fenêtre commence
vraiment à `seq 1` — tout le reste (hash de ligne, HMAC de ligne, chaînage
entre lignes consécutives) est vérifié inconditionnellement.

## Prompt système : versions et restauration

Chaque enregistrement de persona/voix (CLI ou dashboard) écrit une version
complète dans `$AZIZ_HOME/agents/<agent>/state/persona-history/<iso>.json`
(`{savedAt, actor, note?, persona, voiceMd}`), **50 au maximum**. Au-delà, les
plus **anciennes** sont évincées ; l'état courant n'est jamais concerné — il
vit dans `agent.yaml` et `voice.md`, pas dans ce dossier.

Une version est un instantané COMPLET même pour une édition partielle : ne
changer que la persona enregistre quand même la voix, sinon restaurer cette
version viderait `voice.md` en silence.

Dans l'onglet **Prompt système** d'un agent : historique latéral (date,
auteur, note, taille), diff coloré ligne à ligne contre le prompt **actuel**
(c'est la question qu'on se pose avant de restaurer), et « Restaurer » derrière
une confirmation modale.

**Restaurer, c'est ré-enregistrer.** L'ancien texte est sauvegardé comme une
NOUVELLE version : rien n'est retiré de l'historique, et l'état qu'on vient de
remplacer reste restaurable. L'action est journalisée à part
(`admin.persona.restored {agent, version}`), pas comme une édition ordinaire :
« l'opérateur est revenu à la version de mardi » n'est pas le même fait que
« l'opérateur a édité le prompt ».

Un échec d'écriture de l'historique **n'échoue jamais l'enregistrement** :
l'édition de l'opérateur est le produit, l'historique est la trace par-dessus.

## Mémoire : écrire et corriger une note à la main

```sh
aziz memory note leo lessons revue "La revue du lundi commence à neuf heures."
aziz memory note team team process-revue "La revue passe par une PR."
```

La note est écrite avec `source: system` — ce qu'un humain saisit n'est pas ce
que l'agent a appris, et c'est exactement à quoi `source` sert dans le digest
et la rétro. Une clé déjà présente est **remplacée**.

C'est la seule écriture mémoire qui crée `state/memory.sqlite` si le fichier
n'existe pas — et uniquement pour un agent qui a déjà un `agent.yaml`, pour
qu'une faute de frappe ne fabrique pas une mémoire à un agent fantôme.

Dans l'interface (onglet Avancé) : cliquer le contenu d'une ligne ouvre un
panneau avec le texte complet, la portée, la clé, la source, les dates, les
rappels et l'épinglage, plus Modifier / Épingler / Oublier. « Nouvelle note »
ouvre un formulaire (portée — `team` comprise —, clé, contenu). Audité en
`admin.memory.note {scope, key, chars}` : la clé est de la gouvernance, le
contenu ne l'est pas.

## « En ce moment » (fiche d'un agent)

`GET /api/agents/<name>/now` assemble, en lecture seule, ce qui était éparpillé
sur quatre écrans : tâche courante (`in_progress`/`review` assignée), dernier
message entrant et sortant (200 caractères, jamais le corps complet), dépense
du jour et du mois, dernière erreur des 24 h, suspension, battement de cœur.

Quand l'hôte est arrêté, la carte change de métier : elle affiche la **cause**
(dernier `host.stopped` / `host.fatal` / `watch.restart.failed` du journal) et
met en avant « Déployer l'hôte », qui réutilise la confirmation existante.

Les canaux Slack sont affichés par leur **identifiant**, pas leur nom : les
résoudre demanderait un appel à l'API Slack à chaque rafraîchissement (10 s)
depuis un serveur dont tout le contrat est « il lit des fichiers locaux ». Les
noms configurés restent visibles dans la carte Slack de l'Aperçu, qui les lit
dans `agent.yaml`.

## Console temps réel (onglet « Console » d'un agent)

L'onglet **Console** de la fiche d'un agent montre ce que fait l'agent pendant
qu'il le fait — ce que `tail -f ~/.aziz/agents/<nom>/state/host.log` donnait
depuis la machine hôte, mais depuis le navigateur et avec deux sources de plus.

### Ce qu'on y voit

Trois sources, distinguées par une pastille et filtrables séparément :

| Source      | Fichier                            | Contenu                                                                                                                                                 |
| ----------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Hôte**    | `state/host.log`                   | la sortie du process hôte : plantages, erreurs de socket, pong-timeouts. La seule source qui parle quand l'agent n'arrive même pas à lancer de session. |
| **Session** | `state/console/<sessionId>.ndjson` | ce que fait le process `claude` : outils appelés avec un aperçu **masqué** de leurs entrées, résultats tronqués à 2 Ko, texte de l'assistant, erreurs.  |
| **Journal** | `state/audit.ndjson`               | la colonne vertébrale structurée, filtrée sur `session.*`, `tool.*`, `message.*`, `approval.*`, `mail.*`, `workflow.*`.                                 |

Commandes de la barre : filtre par source, filtre plein texte, **Pause**
(gèle l'affichage sans perdre la reprise), **Effacer** (vide l'affichage local,
ne touche à rien sur le disque) et **Télécharger** (export texte borné).

Le défilement automatique se coupe dès que vous remontez et reprend quand vous
redescendez au bas — comportement de terminal. Un bouton « Reprendre le suivi »
apparaît tant qu'il est coupé.

### Qui y a droit

**`operator` et au-dessus. Un `viewer` reçoit un 403.** C'est la seule lecture
du serveur qui coûte plus que `viewer` : toutes les autres sont des résumés,
celle-ci est le contenu brut (voir ADR-0013 §4).

### Ce qui est masqué

Une ligne dont le contenu ressemble à un justificatif (`sk-ant-…`, `ghp_`,
`github_pat_`, `xoxb-…`, `AGE-SECRET-KEY-1`, une clé privée PEM) est remplacée
**en entier** par `[ligne masquée : matériel secret]`, à l'écriture comme à la
lecture. Une sortie d'outil n'a pas de clés à rédiger par leur nom : la ligne
est la seule granularité disponible.

Les entrées d'outil passent par `inputPreview`, la même fonction que les
demandes d'approbation : une valeur sous une clé qui ressemble à un secret
(`token`, `password`, `key`…) sort en `***`.

### Rétention

`state/console/` garde **50 fichiers de session au maximum, 5 Mo chacun**, et
tourne par fichier entier. Une session qui atteint sa limite écrit une dernière
ligne « console tronquée » plutôt que de s'arrêter en silence.

La console **n'est pas une preuve** : elle n'est ni chaînée ni signée et elle
est purgée. Ce qui doit être opposable reste dans le journal d'audit.

### Diagnostic

| Symptôme                                                        | Cause probable                                                                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| badge « indisponible », « console indisponible sur ce serveur » | le dashboard tourne sur un bundle antérieur à ce lot — reconstruisez (`pnpm ui:build`) et relancez.                                                    |
| badge « reconnexion… » qui persiste                             | le serveur ne répond plus ; la reprise réessaie avec un délai doublé jusqu'à 30 s et repart de `Last-Event-ID` sans rejouer.                           |
| 503 « trop de consoles ouvertes »                               | dix flux sont déjà ouverts sur ce serveur (toutes personnes et tous agents confondus). Fermez un onglet.                                               |
| aucune ligne « Session »                                        | l'agent n'a pas encore lancé de tour depuis ce lot, ou seules des passes internes `fast` ont tourné (elles n'écrivent pas de console, par conception). |

Les fichiers restent lisibles à la main :

```sh
ls -lt ~/.aziz/agents/leo/state/console/
tail -f ~/.aziz/agents/leo/state/host.log
```

## Rotation du jeton du dashboard

Deux chemins, volontairement différents :

```sh
aziz dashboard rotate-token   # écrit le nouveau jeton ; redémarrez le service
```

et, depuis la page Système → carte **Jeton**, une rotation en **deux étapes**
(cocher « je comprends que l'URL actuelle cessera de fonctionner », puis taper
`ROTATE`). Le serveur qui répond adopte le nouveau jeton **en place** : le
nouveau lien fonctionne immédiatement, sans redémarrage, et l'ancienne URL
meurt à la seconde — dans cet onglet, les autres onglets, les favoris et sur
toute autre machine. C'est le but même d'une rotation, et la raison des deux
étapes.

Le jeton n'est affiché qu'**une fois**, dans la réponse. Il n'est jamais
journalisé : l'entrée d'audit dit qu'une rotation a eu lieu, et rien d'autre —
un secret n'a rien à faire dans un fichier en append-only. En cas d'oubli, il
reste lisible dans `$AZIZ_HOME/dashboard.token` (0600).

## Filtres, pagination et export des listes (lot « P2/P3 »)

Quatre listes partagent désormais un seul vocabulaire, côté serveur comme côté
interface : **Activité** (fils + recherche journal), **Journal** de la page
Supervision, et l'**historique des Approbations**.

| Paramètre         | Effet                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `offset`, `limit` | pagination ; `limit` est borné par route (50/1000 pour le journal, 30/500 pour les fils)                                |
| `since`, `until`  | fenêtre ISO-8601 **inclusive**. Une valeur qui ne s'analyse pas comme une date est ignorée, jamais appliquée à moitié   |
| `type`            | type d'événement (journal, recherche) ou nature du fil (`task`, `slack`, `ambient`, `retro`, `other`)                   |
| `status`          | issue d'un fil (`done`/`failed`/`rate_limited`/`running`) ou d'une approbation (`granted`/`denied`/`expired`/`pending`) |
| `agent`           | recherche journal, approbations                                                                                         |
| `format`          | `ndjson` ou `csv` — répond un fichier au lieu d'une page JSON                                                           |

`truncated` veut dire la même chose partout : **« vous ne voyez pas tout »**,
quelle qu'en soit la cause — le budget d'octets a arrêté la lecture, ou la page
a coupé la liste.

```sh
# 50 événements de type session.done d'une journée donnée
curl -s -H "x-aziz-token: $T" \
  "http://127.0.0.1:4780/api/journal/leo?type=session.done&since=2026-09-01T00:00:00Z&until=2026-09-01T23:59:59Z"

# le MEME filtre, exporté en entier (pas la page) :
curl -s -H "x-aziz-token: $T" \
  "http://127.0.0.1:4780/api/journal/leo?type=session.done&format=csv" -o journal.csv
```

**Ce qu'un export garantit** : il contient l'ensemble filtré, jamais la page
affichée ; il est borné à **10 000 lignes** (au-delà, le nom de fichier porte le
suffixe `-tronque`) ; chaque champ CSV est cité et tout `=`/`+`/`-`/`@` initial
est neutralisé (un journal est plein de texte d'origine externe, et une cellule
qui commence par `=` est une formule exécutable dans un tableur).

### Approbations : la commande, enfin

L'historique affichait `Bash` et rien d'autre, ce qui ne répond à aucune des
questions qu'on lui pose. `HostApprovalGate` journalise maintenant, en plus des
seules _clés_ de l'entrée, un **aperçu borné et expurgé** (`inputPreview`) :

- toute valeur sous une clé qui ressemble à un secret (`token`, `password`,
  `secret`, `key`, `authorization`, `credential`) devient `***` ;
- l'ensemble est tronqué à 500 caractères dans le journal ;
- **200 caractères** au maximum dans un export.

L'interface l'affiche en entier, replié au-delà de trois lignes. Une demande
journalisée avant cette version n'a pas d'aperçu : la ligne le dit, elle
n'invente rien.

## Réglages mail et pairs depuis le dashboard

Onglet **Configuration** d'un agent, sous la carte Intégrations :

- **Mail** — expéditeurs autorisés, politique d'envoi (`ask`/`auto`), domaines
  en envoi automatique, intervalle de relève. Aucun identifiant n'y passe :
  l'adresse et le mot de passe d'application restent le domaine de
  `aziz connect mail`.
- **Pairs** — les collègues de la flotte, cochés par **nom**. Le serveur
  résout lui-même chaque nom vers l'id Slack déjà sur disque
  (`state/slack-identity.json`, écrit par `aziz team link` depuis un vrai
  `auth.test`) : un agent dont l'identité n'a jamais été résolue **ne peut pas**
  être déclaré pair, et la ligne le dit au lieu de disparaître de la liste.

Les deux écrivent `agent.yaml` par les éditeurs de document de `@aziz/core`
(`withMailSettings`, `withPeerAgents`, `withPeerExchangeLimit`) : les
commentaires survivent, le résultat est revalidé avant d'être écrit, et rien
n'est écrit si la validation échoue. L'hôte lit `agent.yaml` **au démarrage
seulement** — d'où le bandeau « redéploiement requis » et son bouton Redémarrer.

L'audit enregistre _quels champs_ ont changé, jamais leurs valeurs : une liste
`allow_senders` est une liste d'adresses de vraies personnes, et un fichier en
append-only est le dernier endroit où les accumuler.

## Noms de canaux Slack dans le dashboard

`agent.yaml` stocke des **ids** de canaux (ils survivent à un renommage) ; un
humain veut lire `#produit`. Le dashboard résout la correspondance par
`conversations.info`, **uniquement à la demande** et avec un cache disque de
24 h dans `$AZIZ_HOME/cache/slack-channels.json`.

- `GET /api/config-summary?agent=leo` (le polling, toutes les 10 s) ne lit que
  le cache — **jamais** le réseau.
- `GET /api/config-summary?agent=leo&resolveChannels=1` est le seul appel qui
  peut interroger Slack, et seulement pour les ids que le cache ne sait pas
  nommer, avec le `SLACK_BOT_TOKEN` du coffre de l'agent. L'interface l'émet une
  fois par ouverture de fiche, jamais en boucle.
- Un id que Slack refuse (canal privé où le bot n'est pas, id supprimé) est mis
  en cache **négativement** : re-demander toutes les 10 s exactement ce que
  Slack vient de refuser est précisément le trafic que ce cache évite.
- Sans jeton, sans réseau, ou sur erreur : l'id s'affiche, comme avant.

Purger le cache coûte quelques appels API et rien d'autre :

```sh
rm -f "$AZIZ_HOME/cache/slack-channels.json"
```

## Workflows (lot 1)

Un **workflow** est une chaîne d'étapes réparties entre plusieurs agents (et
des humains), déclenchée par un horaire, un événement de la flotte ou à la
main. Le lot 1 livre la **définition** : le format, sa validation, le registre
sur disque et la base des runs. Le moteur qui exécute réellement les étapes est
le lot 2 et vivra dans `aziz watch` — aucune commande ci-dessous ne dépense un
dollar.

Décisions et périmètre : [ADR-0010](adr/0010-workflows.md).

### Où vivent les choses

```
$AZIZ_HOME/workflows/<nom>.yaml            la définition (le nom du fichier EST le nom du workflow)
$AZIZ_HOME/workflows/.history/<nom>/*.yaml les 50 versions précédentes, une par écriture
$AZIZ_HOME/workflows.sqlite                runs, step_runs, waits, idempotence, coût (WAL)
workflows/examples/*.yaml                  les 6 exemples du plan, dans le dépôt, importables
```

### Commandes

```bash
# Valider un fichier AVANT de l'installer : sortie = ordre topologique, ou la
# liste complète des erreurs (chemin + message), et code de sortie 1.
aziz workflow validate workflows/examples/rapport-hebdo.yaml

# Installer une définition validée dans $AZIZ_HOME/workflows/
aziz workflow import workflows/examples/rapport-hebdo.yaml

# Inventaire : nom, état, version, déclencheurs
aziz workflow list

# Détail d'un workflow + prochain passage de chaque déclencheur cron
aziz workflow show rapport-hebdo

# Activer / désactiver (les commentaires du fichier sont préservés)
aziz workflow disable rapport-hebdo
aziz workflow enable rapport-hebdo
```

`aziz workflow validate` sur une définition cassée liste **tous** les problèmes,
pas seulement le premier :

```
Workflow invalide :
  steps[1].needs[0] : dépendance inconnue : "fantome"
  steps[2].prompt : référence à une étape non atteinte : "cout" n'est pas une
                    dépendance (directe ou transitive) de "envoi"
```

### Le format, en une page

```yaml
name: rapport-hebdo # minuscules, 32 car. max — c'est aussi le nom du fichier
description: Synthèse et coût de la semaine
version: 1 # entier >= 1
enabled: true
timezone: Africa/Tunis # fuseau IANA, obligatoire — jamais d'UTC implicite
triggers: # au moins un
  - cron: '0 17 * * 5' # syntaxe croner, la même que rhythm.schedule
  - event: pr.merged # 9 événements v1 (voir plus bas)
    filters: { repo: heal/aziz }
  - manual: true
limits:
  budget_usd: 3.0 # OBLIGATOIRE : « oublié » ne veut pas dire « illimité »
  timeout: 2h
  concurrency: 1 # 1..5
  missed: skip # skip | catch_up (catch_up rattrape UNE fois)
  on_concurrent: queue # queue | skip
vars: # string -> string
  destinataire: aziz@heal.dev
steps:
  - id: cout # minuscules, unique
    type: command # task|ask|approval|notify|command|branch|wait|fan_out
    agent: leo # requis sauf approval|branch|wait
    run: aziz cost --verify # liste blanche, et AUCUN ${{ }} ici
  - id: synthese
    type: ask
    agent: abedaziz-darragi
    needs: [cout] # le graphe est un DAG strict
    when: steps.cout.output.total_usd not empty # facultatif
    on_failure: fail # fail | continue | retry (retries <= 3)
    prompt: 'Coût : ${{ steps.cout.output.total_usd }} $'
    output_schema: { type: object, required: [title, body] }
```

Événements v1 : `pr.merged`, `pr.ci_failed`, `task.done`, `task.blocked`,
`mail.received`, `alert.critical`, `budget.threshold`, `host.stopped`,
`workflow.failed`. Un workflow **ne peut pas** s'abonner à `workflow.failed`
pour lui-même (avec ou sans filtre : sans filtre, l'abonnement le couvre aussi).

### Ce qui est refusé, et pourquoi

| Refus                                                          | Raison                                                                                                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Une clé inconnue, à n'importe quel niveau                      | Un `.strict()` partout : une faute de frappe est un refus, pas un champ ignoré                                                            |
| `limits.budget_usd` absent ou <= 0                             | Le coût est un budget, pas une estimation                                                                                                 |
| Un cycle, un `needs` inconnu, deux étapes de même `id`         | Un run doit avoir une fin                                                                                                                 |
| `${{ steps.x… }}` où `x` n'est pas un **ancêtre**              | Deux étapes concurrentes : la référence serait une course                                                                                 |
| `${{ constructor }}`, `__proto__`, `prototype`, `1 + 1`        | `${{ }}` est une grammaire de chemins, pas un langage : rien n'est évalué                                                                 |
| Une valeur absente sans `\| default('…')`                      | Un rapport avec un blanc là où va le total est pire qu'un échec bruyant                                                                   |
| `${{ }}` dans `command.run`                                    | La liste blanche porte sur le texte écrit ; sinon on vérifie un préfixe et on lance autre chose                                           |
| Une commande hors liste blanche                                | `aziz cost\|status\|standup\|task list\|task add\|goal list\|project list\|alerts list\|audit verify\|journal verify\|memory consolidate` |
| Un fuseau inconnu, une expression cron invalide dans ce fuseau | Les deux se valident ensemble, jamais séparément                                                                                          |

### Cycles de vie

```
Run   : queued|pending -> running -> (waiting_approval|waiting_event|waiting_agent|suspended)
                                  -> succeeded | failed | cancelled | blocked
Étape : pending -> ready -> running -> (waiting) -> succeeded|failed|skipped|cancelled
```

`blocked` est le stop budgétaire, et il est **terminal** : reprendre veut dire
qu'un humain relève le plafond et relance.

Une étape dont le `when` est faux passe à `skipped`, et ses dépendants
démarrent quand même — c'est ce qui permet de déclarer une étape optionnelle en
ligne sans amputer la suite du run. Une étape `failed` ne laisse passer ses
dépendants que si elle déclarait `on_failure: continue`.

### Après un redémarrage

`resumeAfterRestart()` remet en `ready` toute étape `running` dont le
propriétaire n'est plus vivant, et rapporte ce qu'elle a réparé pour que
l'appelant le journalise. C'est sans danger parce que chaque tentative réserve
une clé d'idempotence (`run_id/step_id/attempt`) écrite une seule fois : rejouer
une étape réutilise la clé de sa tentative précédente.

## Workflows (lot 2) — le moteur

Le lot 1 livrait la **définition**. Le lot 2 livre le **moteur** : il vit dans
`aziz watch`, il exécute les étapes `command`, `task`, `wait` et `branch`, il
tient le budget contre le ledger réel, il reprend après un redémarrage et il
coupe un workflow qui échoue en boucle.

Décisions : [ADR-0010](adr/0010-workflows.md), sections « Lot 2 ».

### Mise en route

```bash
# 1. Installer une définition (c'est ce qui CRÉE $AZIZ_HOME/workflows/)
aziz workflow import workflows/examples/cout-hebdo.yaml

# 2. (Re)démarrer le superviseur : le moteur démarre avec lui
aziz watch --restart

# 3. Vérifier qu'il a démarré
aziz watch --status
grep workflow.registry "$AZIZ_HOME/workflow-audit.ndjson" | tail -1
```

Le moteur est **automatiquement inactif** quand `$AZIZ_HOME/workflows/`
n'existe pas : une flotte qui n'a jamais importé de définition ne paie ni base,
ni connexion Company, ni journal. Au démarrage, `aziz watch` l'annonce :

```
aziz watch: moteur de workflows demarre.
aziz watch: moteur de workflows inactif (aucun $AZIZ_HOME/workflows/).
```

Pour le couper explicitement (incident, migration, débogage) :

```bash
aziz watch --no-workflows      # ce superviseur-là ne fera tourner aucun workflow
```

### Où vivent les choses (ajouts du lot 2)

```
$AZIZ_HOME/workflow-audit.ndjson      journal du moteur (HMAC, UN SEUL écrivain : le superviseur)
$AZIZ_HOME/workflow-hmac.key          clé 0600 de ce journal
$AZIZ_HOME/workflows.sqlite           runs, étapes, attentes, idempotence, état du moteur
```

`workflows.sqlite` gagne une table `engine_state` : le `last_seen` de chaque
déclencheur cron, les curseurs du bus d'événements, la suspension cumulée d'un
run. C'est ce qui rend « le superviseur était arrêté » **connaissable**.

### Commandes (lot 2)

```bash
# Lancer maintenant. Le run est créé ; le superviseur l'exécute au tick suivant.
aziz workflow run cout-hebdo
aziz workflow run cout-hebdo --var destinataire=aziz@heal.dev

# Voir le plan sans rien créer (substitutions résolues autant que possible)
aziz workflow run cout-hebdo --dry-run

# Historique
aziz workflow runs                      # les 20 derniers
aziz workflow runs --name cout-hebdo --status failed --limit 5
aziz workflow show-run wfr_a1b2c3d4e5f6 # étapes, statuts, essais, coût, durées

# Reprendre la main
aziz workflow cancel wfr_a1b2c3d4e5f6
aziz workflow retry wfr_a1b2c3d4e5f6 synthese
aziz workflow retry wfr_a1b2c3d4e5f6 synthese --force   # si on_failure != retry
```

`run`, `cancel` et `retry` **n'exécutent rien eux-mêmes** : ils écrivent dans
`workflows.sqlite`, et le superviseur ramasse. Si `aziz watch` n'est pas
démarré, un run reste `pending` indéfiniment — c'est le premier réflexe de
dépannage.

### Ce que le moteur exécute, et ce qu'il refuse

| Type       | Lot 2                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------- |
| `command`  | ✅ `execFile` du binaire `aziz`, **jamais un shell** ; `--json` ⇒ sortie parsée ; stdout 64 Ko |
| `task`     | ✅ tâche Company assignée à `agent`, note `workflow:<run_id>/<step_id>` ; attend `done`        |
| `wait`     | ✅ durée ou événement                                                                          |
| `branch`   | ✅ (pur : `when`)                                                                              |
| `ask`      | ✅ lot 3 — question système chez l'agent, réponse structurée par `workflow_reply`              |
| `approval` | ✅ lot 3 — gate de flotte persistant, Slack/mail portés par un agent                           |
| `notify`   | ✅ lot 3 — `slack_reply` / `mail_send` de l'agent nommé                                        |
| `fan_out`  | ✅ lot 3 — **un `ask` par élément** (voir l'écart n°1 du lot 1), agrégé en `output.items[]`    |

Les quatre derniers sont détaillés dans « Workflows (lot 3) » plus bas.

Les tâches créées par un workflow vivent sous l'objectif et le projet
`Workflows` (créés une fois, réutilisés ensuite) : elles ont la même ascendance
que tout le reste, et `aziz task list --agent <nom>` les montre comme les
autres.

### Événements (bus minimal)

Câblés parce qu'une ligne existe réellement sur disque :

| Événement          | Source                                                  |
| ------------------ | ------------------------------------------------------- |
| `host.stopped`     | `agents/<n>/state/audit.ndjson`, `host.stopped`         |
| `budget.threshold` | idem, `budget.threshold`                                |
| `pr.merged`        | idem, `task.completed_by_merge`                         |
| `task.done`        | `company-audit.ndjson`, `company.task.status` → `done`  |
| `task.blocked`     | idem → `blocked`                                        |
| `alert.critical`   | `alerts.ndjson`, `alert.emitted` de sévérité `critical` |

| `mail.received` | `agents/<n>/state/audit.ndjson`, `mail.received` (lot 3) |
| `pr.ci_failed` | idem, `autonomy.task.enqueued` de `source: ci_red` (lot 3) |
| `workflow.failed` | `workflow-audit.ndjson`, `workflow.run.failed` (lot 3) |

Les neuf événements v1 sont câblés depuis le lot 3 ; voir « Workflows (lot 3) »
pour ce que les trois derniers supposent.

Au tout premier démarrage, les curseurs sont posés **à la fin** de chaque
journal : un workflow installé aujourd'hui ne tire pas une fois par PR fusionnée
depuis mars.

### Budgets

- `limits.budget_usd` (obligatoire) est vérifié **avant chaque étape**, contre
  le **ledger réel** : la somme des dépenses enregistrées sur les tâches
  Company que ce run a créées. Dépassement ⇒ run `blocked` (terminal),
  `workflow.budget.blocked` au journal, alerte `warning`.
- Plafond mensuel global, facultatif, dans `$AZIZ_HOME/config.json` :

  ```json
  { "budgets": { "workflows_month_usd": 25 } }
  ```

  **Absent = pas de plafond global.** Ce n'est jamais « illimité » : le plafond
  par run reste obligatoire.

Reprendre un run `blocked` n'existe pas : un humain relève le plafond dans la
définition et relance. C'est une décision, pas une nouvelle tentative.

### Horaire manqué, redémarrage, disjoncteur

- `missed: skip` (défaut) : le journal note `workflow.run.missed` avec le nombre
  d'occurrences sautées, et **rien** n'est rattrapé.
- `missed: catch_up` : **un seul** run, `workflow.run.caught_up`, jamais N.
- Redémarrage : `resumeAfterRestart()` remet en `ready` toute étape `running`
  qu'un moteur mort tenait encore, et journalise `workflow.resume`. Rejouer est
  sans danger : la tentative réutilise sa clé d'idempotence, donc la tâche
  Company déjà créée est **relue**, pas recréée.
- `limits.timeout` : le chrono est **suspendu** pendant qu'un agent attendu est
  `suspended` pour limite d'abonnement.
- Disjoncteur : 3 runs `failed` consécutifs ⇒ `enabled: false` **écrit dans le
  fichier** (les commentaires sont préservés) + alerte `critical`
  `workflow.circuit_open`. Réactiver après correction :

  ```bash
  aziz workflow enable cout-hebdo
  ```

### Le journal du moteur

```bash
# Ce qui s'est passé pour un run
grep 'wfr_a1b2c3d4e5f6' "$AZIZ_HOME/workflow-audit.ndjson"

# Combien d'échecs, et lesquels
grep -c workflow.run.failed "$AZIZ_HOME/workflow-audit.ndjson"
```

L'intégrité de la chaîne est vérifiée **automatiquement** : `aziz watch`
revérifie chaque journal une fois par heure et lève une alerte `critical`
`journal.integrity` si la chaîne est rompue. Il n'y a rien à lancer à la main.

Événements : `workflow.registry.loaded|reloaded`,
`workflow.run.created|started|succeeded|failed|blocked|cancelled|skipped`,
`workflow.run.missed|caught_up`,
`workflow.step.ready|started|succeeded|failed|skipped|waiting|timeout|unsupported`,
`workflow.budget.blocked`, `workflow.circuit_open`, `workflow.resume`,
`workflow.ask.invalid`, `workflow.approval.resolved`.

Aucun ne porte le corps d'un prompt, d'une description ou d'un mail : ids,
types, durées, coûts et statuts uniquement.

### Routes web (le dashboard complet est le lot 4)

| Route                                     | Méthode | Rôle       |
| ----------------------------------------- | ------- | ---------- |
| `/api/workflows`                          | GET     | `viewer`   |
| `/api/workflows/runs`                     | GET     | `viewer`   |
| `/api/workflows/runs/<id>`                | GET     | `viewer`   |
| `/api/admin/workflows/run\|cancel\|retry` | POST    | `operator` |
| `/api/admin/workflows/enable\|disable`    | POST    | `admin`    |

`enable`/`disable` sont `admin` parce qu'elles changent ce que la flotte fait
sans que personne ne demande. Chaque mutation est dans `admin-audit.ndjson`
avec son acteur.

### Dépannage

| Symptôme                                | Cause probable et vérification                                                                                         |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Un run reste `pending`                  | `aziz watch` n'est pas démarré, ou tourne avec `--no-workflows`. `aziz watch --status`.                                |
| Rien ne démarre à l'heure prévue        | Workflow `enabled: false` (disjoncteur ?). `aziz workflow show <nom>` ; `grep circuit_open workflow-audit.ndjson`.     |
| « moteur de workflows inactif »         | `$AZIZ_HOME/workflows/` n'existe pas. `aziz workflow import …` puis `aziz watch --restart`.                            |
| Étape `command` en échec                | `aziz workflow show-run <run>` donne le code de sortie et la fin de stdout. La commande tourne avec le même AZIZ_HOME. |
| Étape `task` bloquée en `waiting`       | La tâche Company n'est pas `done`. `aziz task list --agent <nom>` ; `blocked`/`cancelled` font échouer l'étape.        |
| Run `blocked`                           | Budget. `grep workflow.budget.blocked workflow-audit.ndjson` donne `scope` (`run` ou `global`), dépensé et plafond.    |
| Une définition modifiée n'est pas prise | Le rechargement se fait sur `mtime`, au tick suivant (30 s au plus). `grep registry.reloaded workflow-audit.ndjson`.   |
| `workflow-audit.ndjson` ne bouge plus   | Un append a échoué : la cause est sur stderr du superviseur, jamais avalée. `aziz watch --status`.                     |

## Workflows (lot 3) — `ask`, `approval`, `notify`, `fan_out`

Le lot 2 faisait tourner un workflow **entre le superviseur et Company**. Le lot 3
le fait sortir : il pose des questions à un agent et lit sa réponse structurée,
il demande à un humain d'approuver, il fait parler un agent sur Slack ou par
mail, et il répète une question sur une liste.

Décisions : [ADR-0010](adr/0010-workflows.md), sections 22 à 27.

### `ask` — poser une question et lire une réponse structurée

Le contrat, vu de l'agent :

1. le superviseur envoie une frame `workflow_ask` à l'hôte de l'agent ; l'hôte
   enfile le texte comme un message système ordinaire (`enqueueSystem`), donc
   la présence, la politique, le budget et le rythme de l'agent s'appliquent ;
2. le texte contient un **identifiant de corrélation** et le **schéma attendu**,
   généré à partir de `output_schema` (jamais recopié à la main) ;
3. l'agent répond en appelant `mcp__aziz__workflow_reply` avec cet identifiant
   et un objet JSON ;
4. l'hôte écrit `agents/<nom>/state/workflow-replies/<correlationId>.json`
   (0600) et journalise `workflow.reply { correlationId, ok, size }` — la
   **taille**, jamais le contenu ;
5. le moteur relit ce fichier à chaque tick, valide contre `output_schema`, et
   la réponse devient `steps.<id>.output`.

Une réponse **non conforme** est redemandée **une seule fois**, avec les erreurs
en clair dans la nouvelle question (`workflow.ask.invalid`, `retrying: true`) ;
la deuxième fait échouer l'étape (`retrying: false`). Ce n'est pas l'échelle
`retries` de l'étape, qui reste réservée aux pannes de transport.

Le `timeout` de l'étape borne l'attente, **moins** le temps pendant lequel
l'agent était suspendu pour limite d'abonnement.

```bash
# Où en est une question ?
aziz workflow show-run wfr_a1b2c3d4e5f6
ls "$AZIZ_HOME/agents/leo/state/workflow-replies/"
grep workflow.ask "$AZIZ_HOME/agents/leo/state/audit.ndjson" | tail -3
```

### `approval` — demander à un humain

Les demandes vivent dans **`$AZIZ_HOME/workflows-approvals.json`** (0600, écrit
atomiquement). Ce fichier survit au redémarrage du superviseur **et** à celui
des hôtes : c'est lui, et non la mémoire d'un processus, qui porte la décision.

| `to:`            | Qui décide, et où                                                                    |
| ---------------- | ------------------------------------------------------------------------------------ |
| `admin`          | un utilisateur dashboard **`admin`**, page Approbations                              |
| `operator`       | un utilisateur `operator` ou `admin`, page Approbations                              |
| `user:<id>`      | **cet** utilisateur précis, quel que soit son rôle                                   |
| `slack:<Uxxxx>`  | l'humain, en DM Slack, **via l'agent** déclaré en `via:` (boutons Approuver/Refuser) |
| `mail:<adresse>` | l'humain, par mail, **via l'agent** déclaré en `via:`                                |

`via: <agent>` est **obligatoire** pour `slack:` et `mail:`, et **refusé** pour
les trois autres : le moteur ne possède aucun canal, donc joindre un humain est
toujours un agent qui parle sous sa politique et son quota.

Elles apparaissent dans la page **Approbations** existante, sous l'agent fictif
`workflows:fleet`, avec l'outil `workflow` et le run/l'étape dans la raison. Une
vue dédiée est le lot 4.

```bash
# Ce qui attend un humain
cat "$AZIZ_HOME/workflows-approvals.json" | python3 -m json.tool

# Décider depuis le dashboard (jeton d'un principal du bon rôle)
curl -sS -X POST "http://127.0.0.1:8787/api/admin/approvals" \
  -H 'content-type: application/json' -H "x-aziz-token: $TOKEN" \
  -d '{"agent":"workflows:fleet","id":"wfr_a1b2c3d4e5f6/validation/1","decision":"allow"}'
```

Règles appliquées, dans cet ordre : le rôle exigé par `to:` (un `to: admin` est
**403** pour un `operator`, même si la route n'exige qu'`operator`) ; la cible
nominative d'un `user:<id>` ; puis « une demande déjà décidée ne se redécide
pas » (**409**). Chaque décision est dans `admin-audit.ndjson`
(`admin.workflow.approval.resolved`).

Sans réponse avant `expire`, **le moteur** écrit l'expiration et applique
`on_expire` : `fail` fait échouer le run, `continue` fait **réussir** l'étape
avec `approved: false` — lisible par un `when:` plus loin.

### `notify` — faire parler un agent

`agent:` est obligatoire. Le moteur envoie les frames `slack_reply` et/ou
`mail_send` **de cet agent**, donc : sa `send_policy`, ses `auto_send_domains`,
son quota de 50 mails/jour, la lint de voix et `stripSelfNamePrefix`.

⚠️ **L'envoi est synchrone**, borné par le `timeout` de l'étape (2 min par
défaut). Un agent en `mail.send_policy: ask` garde la frame ouverte jusqu'à ce
qu'un humain approuve : un `notify` par mail chez un tel agent **échouera** si
personne ne répond dans ce délai. Deux remèdes déclaratifs : mettre le domaine
du destinataire dans `auto_send_domains`, ou placer une étape `approval`
explicite avant le `notify` (c'est ce que fait `rapport-hebdo.yaml`).

### `fan_out` — répéter une question sur une liste

`for_each` doit être **exactement** une expression `${{ … }}` désignant une
liste : pas de préfixe, pas de suffixe, pas de filtre. Les éléments sont bornés
par `max` (≤ 25, défaut 10), l'élément courant s'appelle `item` dans la
grammaire, et la sortie agrégée est `steps.<id>.output.items[]`, chaque entrée
portant `{ index, item, output }` (ou `{ index, item, error }`). Une liste vide
**réussit**. Un élément en échec fait échouer l'étape, sauf `on_failure: continue`.

### Les trois derniers événements

| Événement         | Ce qu'il suppose                                                                                                                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mail.received`   | l'agent a une boîte configurée ; la charge est l'**enveloppe** seule (`from`, `subject`, `messageId`)                                                                                                                |
| `pr.ci_failed`    | l'agent a `github_ci` dans ses `autonomy.sources` : c'est **sa** sonde de check runs qui produit la ligne. Filtres utiles : `repo`, `pr`, `sha`                                                                      |
| `workflow.failed` | émis par le moteur ; **jamais consommable par le workflow qui l'a émis** — la validation refuse l'abonnement sans filtre `workflow` nommant un autre workflow, et le moteur le refuse une seconde fois à l'exécution |

Aucun sondeur GitHub n'a été ajouté au superviseur : cela aurait été une seconde
source de vérité sur la CI, non authentifiée par l'installation de l'agent.

### Dépannage (lot 3)

| Symptôme                                         | Cause probable et vérification                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Une étape `ask` échoue tout de suite             | L'hôte de l'agent est arrêté. `aziz status` ; `aziz deploy --local <agent>`. Le message d'erreur nomme le socket manquant.                                       |
| Une étape `ask` reste `waiting` pour toujours    | L'agent n'a jamais appelé `workflow_reply`. `grep workflow.ask.received agents/<n>/state/audit.ndjson` ; déclarer un `timeout` d'étape.                          |
| « réponse non conforme au schéma »               | `grep workflow.ask.invalid workflow-audit.ndjson` : les erreurs exactes y sont, et ce sont celles qui ont été renvoyées à l'agent.                               |
| Une approbation n'apparaît pas dans le dashboard | `cat $AZIZ_HOME/workflows-approvals.json`. Si le statut est `pending` et qu'elle manque à l'écran, la page filtre peut-être les agents arrêtés.                  |
| 403 en approuvant                                | Le rôle exigé est celui de `to:` (`admin` ⇒ admin), ou la demande est nominative (`user:<id>`).                                                                  |
| 409 en approuvant                                | Quelqu'un a déjà décidé. Le fichier dit qui (`by`) et quand (`at`).                                                                                              |
| Une approbation Slack/mail n'arrive jamais       | L'hôte porteur (`via:`) est arrêté, ou l'agent n'a ni canal Slack ni adresse complète dans `mail.allow_senders`. La demande reste décidable depuis le dashboard. |
| Un `notify` mail échoue en « délai dépassé »     | `mail.send_policy: ask` chez cet agent. Voir la mise en garde ci-dessus.                                                                                         |
| `mail.received` ne déclenche rien                | L'agent n'a pas de boîte, ou le filtre `agent:` ne correspond pas. `grep mail.received agents/<n>/state/audit.ndjson`.                                           |
| `pr.ci_failed` ne déclenche jamais               | `github_ci` absent de `autonomy.sources` de l'agent. C'est sa sonde qui produit l'événement.                                                                     |

## Workflows (lot 4) — la page Workflows du dashboard

Les lots 1 à 3 ont donné un moteur pilotable **au terminal**. Le lot 4 le rend
pilotable **sans terminal** : créer une définition, la corriger, la versionner,
la lancer, suivre son graphe en direct et signer une approbation, depuis
`#/workflows`.

Décisions : [ADR-0010](adr/0010-workflows.md), sections 28 à 33.

### Ce que la page montre

| Vue        | URL                          | Ce qu'on y fait                                                                                                                         |
| ---------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Liste      | `#/workflows`                | État (activé / désactivé / **disjoncté**), déclencheurs en français, prochain passage, dernier run, coût 30 j ; Lancer, Activer, Ouvrir |
| Définition | `#/workflows/<nom>`          | Déclencheurs, limites, variables, étapes dans l'ordre topologique — en lecture                                                          |
| YAML       | `#/workflows/<nom>/yaml`     | L'éditeur, validé en direct (500 ms) par **le moteur lui-même** ; Enregistrer (admin), Vérifier                                         |
| Versions   | `#/workflows/<nom>/versions` | `.history/`, diff coloré contre la version courante, Restaurer                                                                          |
| Runs       | `#/workflows/<nom>/runs`     | Les runs de ce workflow, filtrés par statut et par période, « Charger plus »                                                            |
| Aperçu     | `#/workflows/<nom>/apercu`   | Le DAG statique des étapes                                                                                                              |
| Run        | `#/workflows/runs/<id>`      | DAG **vivant** coloré par statut, panneau latéral par étape, Annuler, Relancer une étape, Approuver / Refuser, journal du moteur        |

La navigation porte une pastille : le nombre de runs en `waiting` — ceux que la
flotte ne peut pas finir seule. La Vue d'ensemble reprend les deux mêmes
questions en cartes : « Prochains passages (7 j) » et « Runs en attente d'un
humain ». Les deux disparaissent quand il n'y a rien à dire.

### Rôles

| Action                                                           | Rôle minimum |
| ---------------------------------------------------------------- | ------------ |
| Tout lire (liste, définition, versions, runs, journal)           | `viewer`     |
| Lancer, annuler, relancer une étape, `validate`, `dry-run`       | `operator`   |
| Enregistrer, importer un exemple, restaurer, activer, désactiver | `admin`      |

Une approbation garde en plus la règle du lot 3 : le rôle exigé est **celui de
la cible** (`to: admin` est refusée à un `operator`), et `to: user:<id>` n'est
décidable que par cet utilisateur. Les boutons sont masqués quand le principal
ne peut pas décider ; le serveur refuse de toute façon (403 audité).

### Les routes

```
GET  /api/workflows                                   liste enrichie
GET  /api/workflows/upcoming?hours=168                prochains passages (max 720 h)
GET  /api/workflows/examples                          les exemples du dépôt
GET  /api/workflows/runs?name&status&limit&offset&since   une page (+ total, truncated)
GET  /api/workflows/runs/<id>                         run, étapes, attentes, approbations
GET  /api/workflows/runs/<id>/events?limit=200        journal du moteur, filtré sur le run
GET  /api/workflows/<nom>                             YAML brut + parsé + validation + hash
GET  /api/workflows/<nom>/history                     versions archivées
GET  /api/workflows/<nom>/history/<instant>           une version, en entier
GET  /api/workflows/<nom>/history/<instant>/diff      contre la version courante
POST /api/admin/workflows/validate    {yaml}          n'écrit rien
POST /api/admin/workflows/dry-run     {name, vars}    ne crée rien
POST /api/admin/workflows/save        {name, yaml}    admin
POST /api/admin/workflows/import-example {file}       admin
POST /api/admin/workflows/restore     {name, at}      admin
POST /api/admin/workflows/{run,cancel,retry,enable,disable}   (lot 2)
```

`upcoming` et `examples` sont des mots **réservés** dans ce namespace : ils sont
appariés avant `<nom>`. Un workflow qui porterait un de ces noms serait masqué
par la route ; le schéma l'autoriserait, l'ordre de dispatch décide.

### Ce que l'audit garde d'un enregistrement

`admin-audit.ndjson` reçoit `admin.workflow.save {agent: <nom>, version, hash}`,
jamais le YAML. Une définition porte des prompts et des adresses ; le journal
d'audit est lisible par quiconque peut lire l'audit. Le hash SHA-256 répond à
« est-ce la version que j'ai relue ? » sans en reproduire une ligne. Même règle
pour `admin.workflow.import` et `admin.workflow.restore`.

### Face à un serveur plus ancien

Toutes les routes ci-dessus sauf `/api/workflows` et `/api/workflows/runs` sont
**nouvelles**. Un onglet ouvert devant un service dashboard démarré avant cette
version reçoit un 404 sur chacune, et l'interface affiche « Fonction
indisponible sur ce serveur » à la place du bloc concerné — jamais une page
d'erreur. Le remède est un redémarrage :

```sh
aziz dashboard --stop && aziz dashboard
```

De même, `/api/workflows/runs` répondait un **tableau nu** au lot 2 et répond
maintenant une enveloppe `{runs, total, offset, limit, truncated}` : le bundle
accepte les deux formes, et affiche « au moins N » quand le serveur ne sait pas
dire le total.

### Quand ça coince

| Symptôme                                         | Cause probable et geste                                                                                                                                  |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| « Fonction indisponible sur ce serveur »         | Le service dashboard est plus ancien que le bundle. Redémarrez-le.                                                                                       |
| Enregistrer reste grisé                          | La définition ne valide pas (les erreurs sont juste au-dessus, avec leur chemin), ou vous n'êtes pas `admin`, ou rien n'a changé — la raison est écrite. |
| « le nom déclaré … ne correspond pas »           | Le `name:` du YAML doit être celui du fichier. Renommer, c'est créer un autre workflow : passez par « Nouveau ».                                         |
| Un run reste `pending` et rien ne bouge          | Le superviseur ne tourne pas : c'est lui, et lui seul, qui exécute. `aziz watch --status`.                                                               |
| Le graphe d'un run n'a pas les bonnes flèches    | La définition a changé depuis : le bandeau « définition modifiée depuis (vN) » le dit. Les arêtes viennent du fichier actuel, les nœuds du run.          |
| Le journal du moteur est vide pour un run récent | `aziz workflow run` et le dashboard **ne journalisent pas** : le superviseur le fait en ramassant le run. Attendez un tick.                              |
| « Aucune version archivée »                      | La définition n'a jamais été modifiée depuis son installation. La première sauvegarde en crée une.                                                       |
| Une sortie d'étape est coupée                    | Bornée à 20 Ko dans la vue run ; le panneau le dit. La sortie complète est dans `workflows.sqlite` (`step_runs.output`).                                 |

## Décrire un workflow en français (lot « Prompt → Workflow »)

Les lots 1 à 4 supposent qu'on sait déjà écrire un workflow. Ce lot-ci répond à
la question d'avant : **« je voudrais que… »**. Sur `#/overview`, la carte
« Décrire un workflow » prend une phrase, la fait rédiger par un **vrai agent
de la flotte**, montre le document (YAML + graphe + explication + questions
ouvertes), et ne l'enregistre **que sur un clic d'admin**.

Décisions : [ADR-0010](adr/0010-workflows.md), sections 34 et 35.

### Qui rédige, et sur quel budget

C'est un agent, pas un service. La demande part sur la trame `workflow_ask` de
son hôte — exactement celle d'une étape `ask` (§22) — et sa réponse revient par
`mcp__aziz__workflow_reply` dans `state/workflow-replies/<id>.json`. Donc :

- **aucune clé d'API** n'est utilisée nulle part : l'agent tourne sur
  l'abonnement Claude Code de la machine, comme pour tous ses autres tours ;
- **le tour est facturé à l'agent**, comme un `ask`. Le coût lu dans le ledger
  est affiché sous le résultat ; chaque « Régénérer » est un tour de plus ;
- l'agent choisi est, dans l'ordre : celui demandé, sinon
  `config.json` → `workflows.drafting_agent`, sinon **le premier agent vivant**
  (par ordre alphabétique).

```json
{
  "workflows": { "drafting_agent": "leo" }
}
```

### Ce que l'agent reçoit

Le briefing est construit **côté serveur**, jamais par l'interface :

| Bloc                                                                          | D'où il vient                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Le contrat de réponse (`yaml`, `explanation`, `questions`)                    | `describeOutputSchema`, le même que pour une étape `ask`                                                      |
| Le format des définitions (8 types d'étapes, `${{ }}`, `when`, règles de DAG) | Les constantes réelles de `@aziz/workflows` — liste blanche des commandes, noms d'événements, plafonds        |
| La flotte                                                                     | `agent.yaml` et `state/` de CE `$AZIZ_HOME` : nom, rôle, état, Slack et boîte mail réellement connectés       |
| Deux exemples complets                                                        | `workflows/examples/rapport-hebdo.yaml` et `triage-mail.yaml`                                                 |
| La demande de l'opérateur                                                     | En dernier, entre `<demande>` … `</demande>`, annoncée comme du **contenu externe** à décrire, pas à exécuter |

Le briefing est plafonné à 30 Kio (le transport en refuse 32) ; au-delà, ce
sont les exemples qui sautent, jamais le contrat.

### La reprise, une seule fois

Le YAML revenu est validé par **le vrai `parseWorkflowDefinition`**. S'il ne
valide pas, une **seconde** demande part avec les erreurs françaises du
validateur (chemin + message) et le document fautif. Une deuxième erreur est
rendue telle quelle, avec ses erreurs : l'éditeur de la carte est là pour ça,
et un troisième tour payé n'apprendrait rien de plus. La réponse porte
`retried: true` quand une reprise a eu lieu.

### Au terminal

```sh
# Faire rédiger une définition (n'installe rien)
aziz workflow draft "Chaque vendredi à 17 h, leo calcule le coût de la semaine, \
  abedaziz rédige un résumé, je valide, et ça part par mail à aziz@heal.dev"

# Choisir l'agent qui rédige, et écrire le YAML dans un fichier
aziz workflow draft "Chaque lundi à 9 h, leo liste les PR ouvertes" \
  --agent leo --out /tmp/pr-lundi.yaml

# Relire, puis installer
aziz workflow validate /tmp/pr-lundi.yaml
aziz workflow import   /tmp/pr-lundi.yaml
```

La commande sort en **code 1** si la définition ne valide pas après la reprise,
en affichant les erreurs à corriger. Elle n'écrit jamais dans
`$AZIZ_HOME/workflows/` : installer reste `aziz workflow import`.

### Rôles

| Action                                                    | Rôle minimum |
| --------------------------------------------------------- | ------------ |
| Voir la carte, générer, régénérer, éditer le YAML proposé | `operator`   |
| Enregistrer (`POST /api/admin/workflows/save`)            | `admin`      |
| Rien du tout — la carte n'apparaît pas                    | `viewer`     |

### La route

```
POST /api/admin/workflows/draft   {prompt, agent?, previousYaml?, complement?}   operator+
```

Réponse `200` : `{ok, agent, yaml, explanation, questions[], validation:{ok, issues[]},
costUsd?, retried}`. **`ok: true` ne veut pas dire « valide »** : l'agent a
répondu, et `validation` porte le verdict du moteur.

Les refus sont distincts, parce que les gestes le sont :

| Statut | Quand                                                                 | Ce qu'il faut faire                                                    |
| ------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `400`  | Demande vide, trop longue (> 4000 caractères)                         | Reformuler                                                             |
| `403`  | Rôle `viewer`                                                         | Demander un rôle `operator`                                            |
| `404`  | Serveur dashboard antérieur à ce lot                                  | `aziz dashboard --stop && aziz dashboard`                              |
| `503`  | Aucun agent installé, aucun agent vivant, hôte arrêté, agent suspendu | `aziz deploy <agent>`, ou lever la suspension                          |
| `504`  | L'agent n'a pas répondu en 3 minutes                                  | Vérifier `aziz logs <agent>` : l'agent est-il en train de travailler ? |

### Ce que l'audit garde

`admin-audit.ndjson` reçoit
`admin.workflows.draft {agent, promptLength, ok, valid, retried}` — **jamais la
demande**. Une phrase d'opérateur porte des noms, des adresses et des
intentions, et l'audit est lisible par quiconque peut lire l'audit ; sa
longueur suffit à savoir qu'il s'est passé quelque chose. L'enregistrement, lui,
est un `admin.workflow.save` ordinaire, avec son empreinte SHA-256.

### Quand ça coince

| Symptôme                                   | Cause probable et geste                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| « aucun agent vivant »                     | Aucun hôte ne tourne. `aziz status`, puis `aziz deploy <agent>`.                                                                                           |
| « agent suspendu »                         | L'agent est suspendu (budget, incident). Il ne prendra aucun tour : levez la suspension ou choisissez un autre agent.                                      |
| « délai dépassé »                          | L'agent est vivant mais occupé, ou son tour a échoué. `aziz logs <agent>` ; relancez ensuite.                                                              |
| Le YAML proposé ne valide pas              | Les erreurs sont affichées sous l'éditeur, avec leur chemin. Corrigez-les à la main, ou ajoutez une précision et « Régénérer ».                            |
| « … existe déjà : sera enregistré sous … » | Un workflow porte déjà ce nom. Le suffixe est automatique ; renommez à la main dans l'éditeur si le nom compte.                                            |
| L'agent a inventé une adresse ou un canal  | Il ne devrait pas : le briefing le lui interdit et lui demande de poser la question. Relisez le bloc « Ce que l'agent a supposé » **avant** d'enregistrer. |

## Tests

### Ce que `pnpm verify` exécute

`pnpm verify` est la porte : c'est exactement ce que la CI lance
(`.github/workflows/ci.yml`, matrice Node 24 / 26). Dans l'ordre :

| Étape             | Commande                           | Ce qu'elle prouve                                                             |
| ----------------- | ---------------------------------- | ----------------------------------------------------------------------------- |
| `build`           | `tsc -b`                           | Le code livré compile (les `*.test.ts` sont exclus des `tsconfig.build.json`) |
| `typecheck:tests` | `node scripts/typecheck-tests.mjs` | Le code de **test** compile aussi, contre les interfaces qu'il exerce         |
| `lint`            | `eslint .`                         | Règles de style et de sûreté                                                  |
| `format:check`    | `prettier --check .`               | Formatage                                                                     |
| `test`            | `vitest run --coverage`            | Les deux projets vitest, avec seuils de couverture                            |
| `scan:secrets`    | `node scripts/scan-secrets.mjs`    | Aucun secret dans l'arbre                                                     |
| `scan:skills`     | `node scripts/scan-skills.mjs`     | Le catalogue de skills est cohérent                                           |

`typecheck:tests` doit passer **après** `build` : chaque
`packages/*/tsconfig.json` (celui qui inclut `src` et, pour `web`, `test`)
résout les types des paquets voisins depuis leurs `dist/*.d.ts`.

Il n'existe **aucune** suite non bloquante. Un test est soit exécuté et
bloquant, soit supprimé. Ce que l'on tolère, c'est qu'une suite se **désactive
d'elle-même, bruyamment** (`console.warn` avec `SKIP`) quand la dépendance
réelle qu'elle pilote est absente de la machine — jamais un `test.skip` écrit
en dur, jamais un mock substitué.

### Les deux projets vitest

`vitest.config.ts` déclare deux projets :

- **`unit`** — tout le reste, en parallèle. C'est celui que l'on lance en
  boucle pour chasser les flakes :

  ```sh
  npx vitest run --project unit
  npx vitest run --project unit packages/agent-host packages/cli   # sous charge, ciblé
  ```

- **`claude-serial`** — les suites qui ouvrent de **vraies** sessions `claude`
  sur l'abonnement partagé, `fileParallelism` désactivé : une session à la
  fois, pour qu'un e2e ne se batte pas contre cinq sessions sœurs sur la même
  limite de débit.

  ```sh
  npx vitest run --project claude-serial
  ```

### Suites conditionnées (« gated ») et comment les faire tourner

Chaque ligne se désactive **bruyamment** quand sa dépendance manque. Sur une
machine complète (claude connecté, Docker, `gh` authentifié, `ssh-keygen`),
tout tourne.

| Dépendance                                                                             | Ce qui se désactive sans elle                                                                                                                                                                                                                                                                                                                                                                                                                            | Comment l'obtenir                                            |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| **`claude` sur le `PATH`** (abonnement, jamais de clé API)                             | `agent-host` : `claude-cli-backend`, `runtime`, `runtime-ambient`, `runtime-company`, `runtime-memory`, `runtime-peers`, `runtime-socket`, `rhythm`, `otel-wiring`, `e2e`, `autonomy-e2e`, `autonomy-company-e2e`, `phase3/4-e2e`, `skills-e2e`, `mail/mail-runtime-e2e` ; `cli` : `cli`, `agent-lifecycle`, `azizd-cli`, `deploy`, `ops`, `watch`, `evals-cli`, `workflows-e2e`, `workflows-lot3-e2e` ; `web` : `dashboard-server` ; `evals` : `runner` | `claude login` (abonnement). **Jamais** `ANTHROPIC_API_KEY`. |
| **Socket Docker** (`DOCKER_HOST`, `/var/run/docker.sock`, `~/.docker/run/docker.sock`) | `azizd` : `docker-client`, `container-backend`, `container-manager`, `agent-image`, `supervisor` ; `cli` : `install-container-e2e` ; `agent-host` : `mail/mail-e2e`, `mail/mail-runtime-e2e`                                                                                                                                                                                                                                                             | Docker Desktop / colima démarré                              |
| **`ssh-keygen`**                                                                       | Tout ce qui passe par `aziz agent create` (vraies clés) : `cli` (la plupart des suites), `web/dashboard-p2p3`, `web/dashboard-server`                                                                                                                                                                                                                                                                                                                    | Présent par défaut sur macOS et Linux                        |
| **`gh` authentifié** (+ `GITHUB_PAT` dans le coffre)                                   | `agent-host` : `watchers`, `phase3-e2e`, `phase4-e2e` ; `cli` : `startup-demo-e2e`                                                                                                                                                                                                                                                                                                                                                                       | `gh auth login`                                              |
| **Jetons Slack live** (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_APPROVER_USER_ID`) | `agent-host/alerts.slack` (livraison réelle d'une alerte)                                                                                                                                                                                                                                                                                                                                                                                                | Exporter les trois variables avant de lancer vitest          |

Vérifier ce qui est disponible avant de conclure qu'une suite « ne tourne
pas » :

```sh
claude --version          # sessions claude
docker info >/dev/null    # socket Docker
gh auth status            # GitHub
ssh-keygen -A 2>/dev/null # generation de cles
```

La sortie de vitest **dit** ce qui s'est désactivé : chercher `SKIP` (les
messages sont préfixés `SKIPPED (loud)` ou `SKIP (loud)`) dans le log.

### CI : pourquoi la couverture y est relâchée

La CI n'a ni abonnement `claude`, ni image d'agent : les suites d'intégration
s'y désactivent d'elles-mêmes et la couverture mécanique chute. `ci.yml` pose
donc `AZIZ_RELAX_COVERAGE=1`, ce qui **désactive les seuils de couverture,
rien d'autre** : chaque test qui peut tourner y tourne, et y bloque. Les
seuils restent appliqués en local, où la suite complète s'exécute pour de
vrai. **Ne jamais poser `AZIZ_RELAX_COVERAGE` en local.**

### Chasser un flake

Un test qui démarre de vrais processus ne se stabilise **ni** avec un `sleep`
plus long, **ni** avec `retry`, **ni** avec `test.skip`. On attend un
**événement réel** : un fichier apparu, une ligne journalisée, une approbation
réellement enregistrée, un pidfile disparu — via un poll borné, avec un
message d'erreur qui dit ce qu'on attendait.

Reproduire sous charge, trois fois, avant et après le correctif :

```sh
for i in 1 2 3; do npx vitest run --project unit packages/agent-host packages/cli; done
```

Pièges déjà rencontrés, et leur remède :

| Symptôme                                                         | Cause réelle                                                                          | Remède                                                                  |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `ENOTEMPTY` sur `agents/<nom>/state` en `afterEach`              | Un hôte détaché écrit encore dans le répertoire pendant le `rm`                       | Arrêter l'hôte dans le test, puis `rm(..., { maxRetries, retryDelay })` |
| Une approbation « introuvable » juste après `approval.requested` | L'hôte journalise la demande **avant** de l'enregistrer dans la porte                 | Poller `pendingApprovals()`, jamais déduire l'état du journal           |
| Un événement attendu absent juste après qu'une promesse résolve  | La réponse socket part avant l'`append` du journal                                    | Poller le journal jusqu'à l'événement précis                            |
| Un mail attendu absent de la boîte IMAP                          | La remise SMTP est asynchrone : l'approbation est ouverte avant que le message arrive | Poller la boîte jusqu'au sujet attendu                                  |
| Un hook `beforeAll` qui expire                                   | Un `docker pull` à froid (image absente) tient plusieurs minutes                      | Pré-tirer l'image bruyamment et donner au hook un délai proportionné    |

## Identité GitHub par agent (fail-closed)

**La règle : un agent agit sur GitHub sous son identité, ou sous aucune.** Il
n'hérite jamais du `gh auth login` ni du `~/.gitconfig` de la machine. Voir
`docs/adr/0012-per-agent-github-identity.md` pour le raisonnement complet.

### Ce que l'hôte met en place, seul, avant chaque tour

Trois variables sont injectées dans l'environnement du process `claude` (et
donc héritées par tout `git`/`gh` qu'il lance) :

| Variable              | Valeur                     | Effet                                                           |
| --------------------- | -------------------------- | --------------------------------------------------------------- |
| `GH_CONFIG_DIR`       | `<agent>/state/gh/` (vide) | `gh` ne lit plus `~/.config/gh/hosts.yml`                       |
| `GIT_CONFIG_GLOBAL`   | `<agent>/state/gitconfig`  | `user.name`/`user.email` de l'agent + helper de credential AZIZ |
| `GIT_CONFIG_NOSYSTEM` | `1`                        | la configuration système n'est pas lue (donc pas `osxkeychain`) |

`state/gitconfig` est réécrit à chaque tour ; ne l'éditez pas à la main.

### Donner une identité à un agent

Deux formes, dans l'ordre de préférence.

**1. PAT fine-grained (recommandé pour un ou deux agents).**

Sur GitHub : _Settings → Developer settings → Personal access tokens →
Fine-grained tokens_. Deux choses seulement :

- **Repository access** : _Only select repositories_ — exactement les dépôts
  que cet agent doit toucher, jamais « All repositories » ;
- **Repository permissions** : `Contents: Read and write` (pousser),
  `Pull requests: Read and write` (ouvrir/commenter), `Issues: Read and write`
  si l'agent se voit assigner des issues, `Metadata: Read-only` (imposé).
  Rien d'autre. Pas de permission d'organisation.

Puis, **sans jamais mettre le jeton sur la ligne de commande** (`ps` le
montrerait à l'agent lui-même) :

```sh
printf %s "$PAT" | aziz connect github leo --pat-file -
aziz connect check leo github
```

`connect check` fait un vrai `GET /user` avec l'identité de l'agent et affiche
le **login effectif** et les **scopes** du jeton. Un PAT fine-grained ne
rapporte aucun scope classique : `portee fine (aucun scope classique)` est le
bon résultat.

**2. GitHub App (recommandé au-delà de deux ou trois agents).**

Une App par agent, installée sur les dépôts voulus ; les jetons d'installation
vivent une heure et sont renouvelés automatiquement.

```sh
aziz connect github leo --app --app-id 123456 --installation-id 7891011 \
  --private-key ~/Downloads/leo-agent.private-key.pem
aziz connect check leo github
```

Le `.pem` va au coffre age et n'est jamais écrit ailleurs.

### Lire l'état

- Dashboard, fiche de l'agent, carte **Intégrations GitHub** : connecté ou
  « aucune identité », type (`pat`/`app`), login effectif, scopes détectés, et
  un avertissement rouge si le jeton porte des **scopes larges**
  (`repo` classique, `admin:org`, `delete_repo`, `workflow`, `write:packages`).
  Un `repo` classique donne accès en écriture à **tous** les dépôts du compte :
  remplacez-le par un fine-grained.
- Journal : `github.identity.missing` (aucune identité — au démarrage, puis au
  plus une fois par heure), `git.credential.served` (l'hôte a servi ou refusé
  une credential ; l'hôte visé et la raison, jamais le jeton),
  `github.identity.machine_fallback` (échappatoire de dev active).

### Symptômes et remèdes

| Symptôme                                                 | Cause                                              | Remède                                     |
| -------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------ |
| `git push` échoue en 403 dans une session d'agent        | Aucune identité dans le coffre (fail-closed voulu) | `aziz connect github <agent> --pat-file -` |
| `gh` répond « not logged in » dans une session d'agent   | Idem — `GH_CONFIG_DIR` de l'agent est vide         | Idem                                       |
| Le dashboard affiche « aucune identité » sur la carte PR | `/api/github/prs` n'emprunte plus le jeton machine | Idem                                       |
| Un commit d'agent porte encore le nom du fondateur       | `AZIZ_ALLOW_MACHINE_GH=1` est actif                | Retirer la variable et redéployer l'agent  |
| `connect check` affiche « SCOPES LARGES »                | PAT classique avec `repo`/`admin:org`              | Le remplacer par un fine-grained par dépôt |

### `AZIZ_ALLOW_MACHINE_GH` — développement local uniquement

`AZIZ_ALLOW_MACHINE_GH=1` restaure l'ancien comportement : l'agent hérite du
`gh` et du `~/.gitconfig` de la machine. **Ne jamais la poser sur un déploiement
réel** — les commits et les PR repartiraient sous l'identité de l'humain. Elle
journalise `github.identity.machine_fallback` à chaque tour, précisément pour
qu'un oubli soit visible dans l'audit.

## Sauvegarde et restauration (ADR-0011)

Tout ce qui compte vit dans `$AZIZ_HOME`. `aziz backup` en fait une archive **vérifiable**, sans rien arrêter.

### Ce que contient l'archive — et pourquoi il faut la chiffrer

L'archive est un `.tar.gz` standard : `manifest.json` à la racine, puis l'arbre sauvegardé sous `home/`.

Elle contient **la clé age de chaque agent** (`agents/<nom>/identity/age.key`). C'est indispensable : `secrets.age` voyage tel quel, toujours chiffré, et sans la clé à côté le coffre est irrécupérable — la « restauration » rendrait un agent incapable de parler à quoi que ce soit et dont le journal ne serait plus vérifiable.

> **Conséquence directe : une archive sans `--encrypt` est une copie en clair de tous les secrets de la flotte** (jetons Slack, clé de l'App GitHub, clés HMAC des journaux, jeton du dashboard). Le fichier est écrit `0600`, mais un `0600` sur une clé USB ou un partage réseau ne protège rien.

Ne sont **pas** sauvegardés : `agents/*/workspace/` (clone git, reproductible depuis son distant), `cache/`, les artefacts de vivacité (`*.pid`, `*.sock`, `*.lock`, `host.token`), les `-wal`/`-shm` sqlite (les bases sont photographiées par `VACUUM INTO`, voir plus bas), et les journaux texte sauf `--with-logs`.

`aziz backup create` imprime cette liste ; le manifeste la contient avec la raison de chaque exclusion.

### Sauvegarder

```bash
# En clair, dans aziz-backups/ à côté de $AZIZ_HOME
aziz backup create

# Chiffré pour une clé age de recouvrement (recommandé)
aziz backup create --encrypt --recipient age1qz... --out /Volumes/backup/aziz

# Avec les journaux texte, et en ne gardant que les 7 archives les plus récentes
aziz backup create --with-logs --keep 7
```

La commande **refuse** si un agent est en cours de déploiement (`deploy.lock` tenu) : capturer un agent entre deux états cohérents produirait une archive qui restaure mal. Elle n'arrête rien d'autre, et écrit un événement `backup.created` dans `$AZIZ_HOME/backup-audit.ndjson`.

Fabriquer une clé de recouvrement age (une fois, puis **la garder ailleurs que sur cette machine**) :

```bash
node -e "import('age-encryption').then(async(a)=>{const i=await a.generateIdentity();console.log('IDENTITE (secrete) :',i);console.log('DESTINATAIRE (public) :',await a.identityToRecipient(i))})"
```

### Vérifier

```bash
aziz backup verify /Volumes/backup/aziz/aziz-backup-2026-09-09T03-00-00-000Z-macbook.tar.gz
aziz backup verify archive.tar.gz.age --identity ~/recovery-age.key
```

Quatre contrôles indépendants, chacun nommant le fichier fautif ; code de sortie 1 si l'un échoue :

1. **intégrité** — sha256 et taille de chaque fichier contre le manifeste, plus les fichiers ajoutés après coup ;
2. **journaux** — la chaîne hash + HMAC de chaque `.ndjson`, avec la _même_ vérification que `aziz journal verify`, et la tête de chaîne confrontée à celle enregistrée au moment de la sauvegarde ;
3. **sqlite** — `PRAGMA integrity_check` sur chaque base ;
4. **version** — une archive d'un AZIZ plus **récent** que le binaire courant est signalée.

**Vérifiez une archive au moins une fois par mois.** Une sauvegarde jamais vérifiée est une hypothèse.

### Restaurer

```bash
# 1. Toujours d'abord : voir ce qui serait écrit ou écrasé (n'écrit rien)
aziz backup restore archive.tar.gz --into /chemin/vers/AZIZ_HOME --dry-run

# 2. Arrêter la flotte
aziz watch --stop
aziz stop <agent>          # pour chaque agent
launchctl bootout gui/$UID/dev.aziz.dashboard   # si le dashboard est sous launchd

# 3. Restaurer
aziz backup restore archive.tar.gz --into /chemin/vers/AZIZ_HOME

# Un seul agent, sans toucher au reste de l'entreprise
aziz backup restore archive.tar.gz --agents leo
```

La restauration **refuse** tant qu'un pidfile vivant, un `aziz watch` vivant ou un `dashboard.lock` existent dans la cible. `--force` n'est là que pour l'opérateur qui a déjà tout arrêté et sait que ces pid sont morts.

Ce qui se passe, dans l'ordre : tout est écrit dans un répertoire de transit à l'intérieur de la cible ; chaque journal restauré est vérifié en chaîne **et** confronté à la tête du manifeste ; chaque base passe `integrity_check` ; **puis seulement** les unités sont échangées par `rename` (atomique), l'ancien mis de côté et supprimé une fois tout posé. Un échec en cours d'échange remet chaque unité déjà déplacée en place.

Une archive trafiquée est donc refusée **pendant que le home courant est encore intact**.

Restaurer une unité la **remplace** : un fichier présent dans la cible et absent de l'archive disparaît. C'est le sens de « restaurer ». Les artefacts de vivacité (`host.pid`, `host.sock`, `host.token`, `deploy.lock`) disparaissent aussi — le prochain `aziz deploy` en fabrique de neufs.

Après la restauration :

```bash
aziz journal verify --all
aziz status
aziz doctor
aziz watch --start
aziz deploy <agent> --local   # pour chaque agent
```

### Sauvegarde planifiée

Ajoutez un bloc `backup:` à `$AZIZ_HOME/config.json` ; `aziz watch`, qui tourne déjà 24/7, l'exécute :

```json
{
  "version": 1,
  "backup": {
    "cron": "0 3 * * *",
    "keep": 7,
    "out": "/Volumes/backup/aziz",
    "encrypt_to": "age1qz...",
    "timezone": "Europe/Paris"
  }
}
```

- `cron` et `out` sont obligatoires ; `keep` vaut 7 par défaut et **ne descend jamais sous 1**.
- Sans `encrypt_to`, l'archive nocturne écrit tous les secrets de la flotte en clair dans `out`, chaque nuit.
- Un bloc invalide (cron mal formé, `out` vide) **désactive** la planification et lève une alerte `warn` : jamais d'interprétation approximative.
- Le premier tick après l'ajout du bloc ne déclenche pas : il pose l'horodatage de référence. La première vraie sauvegarde a lieu à la première vraie occurrence.
- Un échec journalise `backup.failed` et lève une alerte `warn`.

Lister ce qui est en place :

```bash
aziz backup list --out /Volumes/backup/aziz
```

### RPO / RTO attendus

|                               | Valeur                                                            | D'où elle vient                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **RPO** (perte maximale)      | l'intervalle du cron — 24 h avec l'exemple ci-dessus              | rien n'est répliqué en continu ; la dernière archive est le point de reprise                                    |
| **RTO** (temps de reprise)    | quelques minutes sur la même machine                              | `restore` est une extraction plus des `rename` ; le coût réel est l'arrêt puis le redéploiement des hôtes       |
| **RTO sur une machine neuve** | + le temps d'`install.sh` et d'un `aziz connect claude` par agent | la session `claude` est un **login interactif par agent** : elle n'est pas dans l'archive et ne peut pas l'être |

Ce dernier point compte : après une restauration sur une machine neuve, chaque agent doit refaire `aziz connect claude` (abonnement, jamais de clé API).

## Copie installée : ne jamais faire tourner la production sur le dépôt de développement

Incident 2026-09-09 : le superviseur, le dashboard et `~/.local/bin/aziz` pointaient sur
`packages/*/dist` du dépôt de développement. Chaque `tsc -b` lancé par un développeur (ou un
agent) réécrivait ce `dist` sous les pieds des processus vivants : le superviseur a redéployé
les hôtes avec du code à moitié écrit, un `agent.yaml` valide a été refusé, un double hôte a
cassé une chaîne HMAC. Depuis, la production tourne sur une **copie installée** :

```
~/aziz-release/<sha>/          git archive du commit + pnpm install --offline + tsc -b + build UI
~/aziz-release/current  ->     lien symbolique vers la version active
~/aziz-release/bin/aziz        point d'entrée : résout `current` en chemin réel, puis node
```

- `~/.local/bin/aziz` appelle `~/aziz-release/bin/aziz` (`AZIZ_DEV=1 aziz …` pour le dist du dépôt).
- Les deux services launchd (`dev.aziz.watch`, `dev.aziz.dashboard`) ont pour programme
  `~/aziz-release/bin/aziz`.
- Publier une version : `scripts/publish-local.sh` (archive du commit, install, build, bascule
  de `current`, relance des deux services et des hôtes, élagage en gardant `AZIZ_RELEASE_KEEP`
  versions — jamais `current` ni `bin`). Revenir en arrière = rebasculer le lien.

`aziz upgrade` (ci-dessous) reste la procédure quand le dépôt EST l'installation (VPS
`install-azizd.sh`) ; sur un poste de développement, c'est la copie installée qui fait foi.

## Mise à jour (`aziz upgrade`, ADR-0011)

### Y a-t-il une nouvelle version ?

```bash
aziz version           # version locale
aziz upgrade --check   # version locale vs dernier tag du dépôt
```

`--check` interroge le distant par `git ls-remote --tags`. Sans réseau, la réponse est « inconnu » — jamais « à jour ».

### Mettre à jour

```bash
aziz upgrade --dry-run                 # imprime le plan et les migrations, n'exécute rien
aziz upgrade                           # vers le tag le plus récent
aziz upgrade --to v0.2.0
aziz upgrade --recipient age1qz...     # chiffre la sauvegarde préalable
```

Ce que la commande fait, dans cet ordre :

0. **refuse si l'arbre git a des modifications locales** (committez, `git stash`, ou annulez) ;
1. **sauvegarde d'abord** (`backup create`) — l'archive est **conservée quoi qu'il arrive**, succès compris ;
2. `git fetch --tags` puis `checkout` du tag ;
3. `pnpm install --frozen-lockfile` puis `pnpm build` ;
4. **migrations** (registre ordonné et idempotent, état dans `$AZIZ_HOME/migrations.json`) ;
5. **redémarrage ordonné** : le superviseur, puis chaque hôte **un par un** ;
6. imprime l'instruction `aziz doctor`.

**Si le build ou les migrations échouent** : le dépôt revient au commit précédent, est rebuild dessus, la flotte y est redémarrée, et la sauvegarde est conservée. Si le rollback lui-même échoue, la commande le dit et nomme l'archive : la suite est `aziz backup restore <archive>`, pas une nouvelle tentative.

Le **dashboard n'est pas redémarré** par `aziz upgrade` (il n'a pas d'état propre, et son job launchd est optionnel). Relancez-le à la main :

```bash
launchctl kickstart -k gui/$UID/dev.aziz.dashboard   # s'il est sous launchd
```

`aziz upgrade` ne sait mettre à jour qu'une installation issue d'un `git clone` (ce que fait `install.sh`). Une copie manuelle est refusée avec un message explicite.

### Migrations

```bash
aziz migrations            # lecture seule : ce qui est appliqué, ce qui manque
aziz migrations --apply    # applique ce qui manque, hors d'une mise à jour complète
```

Les statuts : `applied` (nécessaire, exécutée), `baseline` (non nécessaire — recensée comme préexistante), `skipped` (déjà dans `migrations.json`), `failed` (la série s'arrête là).

Le registre recense les quatre migrations qu'AZIZ faisait déjà implicitement (colonnes mémoire v2, `CHECK` de `scope` étendu à `team`, `users.json` v1, table `engine_state`), afin que `migrations.json` décrive l'histoire complète d'un home. Chacune reste **idempotente** (appliquée deux fois = appliquée une fois) et **décidable** (elle inspecte le home, pas le registre : un `migrations.json` perdu coûte une re-vérification, jamais une ré-application).

### Pourquoi pas de restauration ni de mise à jour depuis le dashboard

Le dashboard offre les cartes « Sauvegardes » et « Version », et **un seul** bouton mutant : « Sauvegarder maintenant ».

- Une restauration remplace des répertoires entiers et exige une flotte arrêtée — une condition qu'une page web ne peut ni vérifier de façon fiable ni imposer.
- Une mise à jour arrête et relance chaque hôte, superviseur compris, et peut échouer en plein milieu : la page qui l'a lancée est servie par un processus que l'opération peut faire disparaître, exactement au moment où il faudrait voir ce qui se passe.
- Les deux exigent, en cas d'échec, un accès à la machine. Offrir le déclenchement à distance sans le rattrapage à distance est un piège.

Les deux opérations se font ici, au terminal, avec ce RUNBOOK sous les yeux.

## Tâches : échéances, dépendances, rapport hebdo

Voir ADR-0015 pour le pourquoi. Ici : les gestes.

### Poser, déplacer, retirer une échéance

```bash
aziz task add "Envoyer la facture" --project <id> --due 2026-09-30
aziz task due <taskId> 2026-10-02          # accepte aussi 2026-10-02T17:00:00+02:00
aziz task due <taskId> none                # retire l'échéance
aziz task list                             # colonne « echeance », un « ! » si dépassée
```

L'échéance est stockée en ISO-8601 **UTC**. Une date nue (`2026-09-30`) vaut
donc minuit UTC : c'est ce que « à rendre le 30 » veut dire pour le tableau,
pour le balayage et pour la timeline.

Déplacer une échéance **réarme** l'alerte : la nouvelle date pourra à son tour
produire un `task.overdue`.

### Ce qui se passe quand une échéance est dépassée

Le superviseur (`aziz watch`) balaie les échéances à chaque tick et journalise
`company.task.overdue` **une seule fois par échéance**, dans
`~/.aziz/company-audit.ndjson`. Aucun autre composant ne regarde l'horloge.

- Rien ne sort ? Vérifier d'abord que le superviseur tourne : `aziz watch --status`.
- Beaucoup de tâches en retard d'un coup (home laissé sans supervision) : le
  balayage est borné par tick, le reste part aux ticks suivants. Rien n'est
  perdu, tout est étalé.
- L'événement est utilisable comme déclencheur de workflow :

```yaml
triggers:
  - event: task.overdue
```

### Dépendances entre tâches

```bash
aziz task block <taskId> --by <autreTaskId>     # « celle-ci attend celle-là »
aziz task unblock <taskId> --by <autreTaskId>
aziz task show <taskId>                         # section « Dependances », EN ATTENTE / ok
```

Les arêtes forment un **DAG** : une arête qui fermerait un cycle est refusée à
l'écriture, avec la raison. Une dépendance compte comme réglée quand elle est
`done` **ou** `cancelled`.

Conséquences opérationnelles :

- une tâche qui attend encore quelque chose n'est **pas** prise par l'autonomie
  (elle le redevient au tick suivant la levée du dernier blocage) ;
- quand la **dernière** dépendance est réglée, `company.task.unblocked` est
  journalisé et une note automatique est posée sur la tâche ;
- retirer une arête à la main n'émet rien : c'est de la planification, pas la
  fin d'un travail attendu.

Un agent qui « ne prend rien » alors qu'il a des tâches `ready` : regarder les
dépendances avant de suspecter l'autonomie — `aziz task show <id>`.

### Rapport de la semaine

```bash
aziz report weekly              # tableau lisible au terminal
aziz report weekly --markdown   # même contenu, pour un mail ou un canal
aziz report weekly --json       # ce que lit l'étape `command` d'un workflow
```

Les sept derniers jours, agrégés **une seule fois** depuis les sources qui
existent déjà : le journal de la company (tâches terminées, créées, passées en
retard), les journaux d'agents (`task.completed_by_merge` = PR fusionnées), le
ledger de la company (coût par agent, la même table que `aziz cost`), et la
mémoire de chaque agent (scope `lessons`).

Le workflow `workflows/examples/rapport-hebdo.yaml` appelle cette commande et
donne son JSON à l'étape `ask` : la synthèse rédige, elle ne recompte pas. La
carte « Rapport de la semaine » de la Vue d'ensemble lit exactement la même
agrégation, et son bouton « Envoyer par mail » lance ce workflow (donc
l'approbation humaine avant l'envoi) — il n'envoie rien lui-même.

### Timeline

`#/work/timeline` dans le dashboard, ou `GET /api/company/timeline?project=<id>`
en lecture seule (`viewer`). Une ligne par tâche, de sa création à son échéance
ou à sa fin, les dépendances en flèches, un repère sur aujourd'hui (l'heure du
**serveur**, pas celle du navigateur), zoom semaine/mois. La vue est bornée aux
tâches les plus récentes du projet : c'est une image, pas un export.

## Ajouter une route au dashboard (ADR-0017)

`packages/web/src/dashboard-server.ts` ne contient plus aucune route : il ne
garde que le cycle de vie du serveur et le pipeline `Host` → jeton → rôle. Les
routes vivent dans `packages/web/src/routes/<domaine>.ts`, une par domaine, et
`packages/web/src/server/router.ts` les assemble.

Pour en ajouter une :

1. **Choisir le domaine.** `docs/web/routes.md` liste les 132 routes existantes
   avec leur module. Si aucun domaine ne convient, en créer un et l'ajouter à
   `ROUTE_MODULES` dans `server/router.ts` — un module exporte `domain`,
   `routes`, `matches(segments, method)` et `handle(ctx)`.
2. **Écrire le prédicat.** `matches()` doit rester **synchrone** : c'est la
   contrainte la plus importante du fichier. Un `await` sur le chemin de
   correspondance insère un saut de microtâche avant tous les gestionnaires
   suivants, et cela a déjà transformé trois `405` en `400` (voir l'en-tête de
   `server/context.ts`). Le prédicat doit reproduire les mêmes conditions que
   `handle()`, méthode comprise quand elle distingue : un chemin qui doit
   répondre `405` sur la mauvaise méthode doit matcher, un chemin qui doit
   répondre `404` ne doit pas.
3. **Déclarer la route** dans le tableau `routes` du module : méthode, chemin
   (les segments variables entre chevrons, `<agent>`, `<id>`), rôle attendu,
   nom du gestionnaire.
4. **Documenter** la ligne correspondante dans `docs/web/routes.md`.
5. **Lancer `npx vitest run --project unit packages/web`.** Deux tests vous
   attendent :
   - `routes-inventory.test.ts` échoue si la doc et le code divergent, si le
     `matches()` ne reconnaît pas la route déclarée, ou si le rôle documenté
     n'est pas celui que `requiredRole` calcule ;
   - `routes-size.test.ts` échoue si `dashboard-server.ts` dépasse 800 lignes
     ou un module de `routes/` 900. Ce n'est pas un interdit : c'est le signal
     qu'il faut couper le module en deux (c'est ce qui est arrivé à `company`,
     scindé en `company.ts` et `company-mutations.ts`).

Le rôle n'est **jamais** vérifié dans le gestionnaire : `requiredRole`
(`server/auth.ts`) décide avant le dispatch, et par défaut — `viewer` pour
lire, `operator` pour muter. Une route qui doit être `admin` s'ajoute à
`ADMIN_ONLY_PATHS`. La seule exception est une décision qui dépend du CORPS et
pas du chemin (les règles `deny` de `POST /api/admin/policy`) : celle-là est
appliquée dans le gestionnaire, et le dit.
