# SETUP — Installation et configuration initiale

Guide reproductible en ~20 minutes pour un agent AZIZ fonctionnel localement, sans Slack.

## Prérequis

- **Node ≥ 24** (vérifier : `node --version`)
- **pnpm** (vérifier : `pnpm --version` ; installer via `npm install -g pnpm` si absent)
- **CLI Claude installé ET connecté en abonnement** : voir https://claude.ai/code/ pour installer `claude` en local. La directive utilisateur doit être active dans `~/.claude/claude.json` pour authentifier l'abonnement. Jamais de clé API Anthropic.
- **gitleaks** (recommandé) : `brew install gitleaks` ou `apt-get install gitleaks`. Fallback en regex si absent.
- **ssh-keygen** : standard sur macOS/Linux, préinstallé.

## Installation et build

```bash
cd /chemin/vers/BAMBO
pnpm install
pnpm build
```

Vérifier que `pnpm verify` passe (lint + tests + couverture).

```bash
pnpm verify
```

## Initialisation locale

```bash
aziz init
```

Cela crée `~/.aziz/` (ou `$AZIZ_HOME` si défini) avec la structure :

```
~/.aziz/
  config.json         config globale
  agents/             dossier pour tous les agents
```

## Passer un secret à `aziz connect` (à lire avant tout `connect`)

Chaque option secrète de `aziz connect` existe en **deux formes** :

| Forme   | Exemple                                                       | Statut           |
| ------- | ------------------------------------------------------------- | ---------------- |
| Fichier | `--oauth-token-file ./token`                                  | **recommandée**  |
| stdin   | `printf %s "$TOKEN" \| aziz connect ... --oauth-token-file -` | **recommandée**  |
| argv    | `--oauth-token sk-ant-oat...`                                 | **déconseillée** |

La forme argv est **déconseillée** : sur un système multi-utilisateurs,
n'importe qui peut lire la ligne de commande d'un process en cours
(`ps -ef`, `/proc/<pid>/cmdline`), et le shell l'enregistre dans son
historique (`~/.bash_history`, `~/.zsh_history`) en clair et sans expiration.
Elle reste acceptée pour ne pas casser les usages existants, et le CLI
affiche un avertissement à chaque emploi.

Options concernées : `--oauth-token` / `--oauth-token-file`, `--pat` /
`--pat-file`, `--bot-token` / `--bot-token-file`, `--app-token` /
`--app-token-file`. La valeur `-` d'une option `*-file` lit stdin ; un seul
secret peut venir de stdin par commande (stdin ne se consomme qu'une fois).
Le contenu lu est _trimmé_ : un fichier terminé par un retour à la ligne
fonctionne. Une option et sa variante `-file` sont mutuellement exclusives.

Dans tous les cas le secret finit chiffré dans `secrets.age` (coffre age de
l'agent) et n'est jamais écrit en clair sur disque par le CLI.

## Créer un agent

```bash
aziz agent create leo --role senior-engineer --first-name Léo --email leo@example.com
```

Flags requis :

- `<name>` : identifiant unique (ex: `leo`, `alice`, `bob`)
- `--role` : rôle de l'agent (ex: `senior-engineer`, `data-scientist`)
- `--first-name` : prénom affiché dans Slack et les logs
- `--email` : adresse email de l'agent

Flags optionnels :

- `--timezone` : fuseau horaire IANA (défaut: `Europe/Paris`)

La commande génère dans `~/.aziz/agents/leo/` :

```
agent.yaml                validated config v2, 0600
voice.md                  guide de style (personnalisé)
slack-manifest.yaml       manifest Slack (à utiliser plus tard)
identity/
  age.key                 clé age du coffre, 0600
  age.recipient           destinataire age publique
  git_ed25519             clé de signature git, 0600
  git_ed25519.pub         clé publique git
avatar.svg                avatar d'initiales
state/                    pour runtime (logs, socket, journal)
```

Note : tous les fichiers de secrets sont en 0600 (lecture propriétaire seul). Le coffefort age chiffre tous les jetons (Slack, GitHub, etc.).

## Compte Claude de l'agent

Par défaut, un agent fraîchement créé n'a **pas** de bloc `accounts.claude` dans
son `agent.yaml` : il hérite du login abonnement de l'utilisateur qui lance son
hôte (`CLAUDE_CONFIG_DIR` reste non défini). C'est ce qui permet à `aziz chat` et
`aziz deploy` de fonctionner immédiatement après `aziz agent create`.

Pour donner à l'agent son **propre** compte Claude (facturation et historique
séparés) :

```bash
aziz connect claude leo             # ou --config-dir <chemin>
```

La commande crée le répertoire en 0700 et écrit `accounts.claude.config_dir`
dans `agent.yaml`, puis affiche la commande de login à lancer **à la main** —
un `/login` est un flux OAuth interactif, aucune commande ne peut le faire à
votre place :

```bash
CLAUDE_CONFIG_DIR=~/.aziz/agents/leo/claude-config claude /login
```

Tant que ce login n'est pas fait, l'agent répond « Not logged in ». Pour
revenir au login hérité, supprimez le bloc `accounts.claude` de `agent.yaml`.

### Jeton Claude par agent (mode conteneur)

Dans un conteneur Linux, il n'y a ni trousseau macOS ni terminal interactif :
le `/login` ci-dessus est impossible. Le chemin supporté est un **jeton
d'abonnement** créé sur votre poste puis stocké dans le coffre de l'agent.

Sur votre poste :

```bash
claude setup-token          # ouvre le navigateur, imprime un jeton sk-ant-oat...
```

Puis :

```bash
# Recommandé : le jeton ne passe jamais par argv (voir ci-dessous)
printf %s "$CLAUDE_TOKEN" | aziz connect claude leo --oauth-token-file -
```

Le jeton est chiffré dans `secrets.age` (`CLAUDE_OAUTH_TOKEN`). À **chaque**
tour, le runtime le lit et l'injecte comme `CLAUDE_CODE_OAUTH_TOKEN` dans
l'environnement du process `claude` enfant uniquement — jamais dans
`Config.Env` du conteneur (que `docker inspect` restitue en clair), jamais sur
la ligne de commande, jamais dans le journal d'audit.

En production, un agent = un compte Claude distinct. Partager le jeton de
l'opérateur entre plusieurs agents fonctionne mais partage aussi le quota :
réservé aux tests locaux.

## GitHub App par agent

Un agent peut agir sur GitHub sous sa propre identité, avec des jetons courts
(1 h) renouvelés automatiquement, plutôt qu'avec un PAT permanent.

### 1. Créer la GitHub App

https://github.com/settings/apps → **New GitHub App** (ou, pour une
organisation, `https://github.com/organizations/<org>/settings/apps`).

- **Nom** : celui de l'agent (il apparaîtra comme auteur des commits et des PR)
- **Homepage URL** : n'importe quelle URL valide (elle n'est pas utilisée)
- **Webhook** : décochez **Active** (AZIZ est 100 % sortant, aucun port entrant)
- **Permissions** (le minimum nécessaire, rien de plus) :
  - Repository → **Contents** : Read and write
  - Repository → **Pull requests** : Read and write

N'ajoutez `Issues`, `Actions` ou `Administration` que si l'agent en a
réellement besoin : chaque permission est un pouvoir donné au modèle.

### 2. Installer l'app et récupérer les identifiants

- **App ID** : en haut de la page de réglages de l'app.
- **Installer** : « Install App » → choisissez le compte/organisation et les
  dépôts (**Only select repositories**, jamais « All »). L'URL de la page
  d'installation se termine par l'**Installation ID** :
  `https://github.com/settings/installations/<installation_id>`.
- **Clé privée** : « Private keys » → **Generate a private key** → un fichier
  `.pem` est téléchargé (PKCS#1, `-----BEGIN RSA PRIVATE KEY-----`). C'est la
  seule copie : GitHub ne la réaffichera pas.

### 3. Connecter l'agent

```bash
aziz connect github leo \
  --app \
  --app-id 1234567 \
  --installation-id 89012345 \
  --private-key ~/Downloads/leo-agent.2026-09-05.private-key.pem
```

La commande :

1. valide le PEM (`BEGIN RSA PRIVATE KEY` / `BEGIN PRIVATE KEY`) ;
2. chiffre la clé dans le coffre de l'agent (`GITHUB_APP_PRIVATE_KEY`) ;
3. écrit `accounts.github.kind: app`, `app_id` et `installation_id` dans
   `agent.yaml` (re-validé par le schéma avant écriture).

**Supprimez ensuite le `.pem` téléchargé** : le coffre en est désormais la
seule copie utile.

À chaque tour, le runtime échange la clé contre un jeton d'installation
(valable 1 h, mis en cache et renouvelé 5 min avant expiration) et l'injecte
comme `GITHUB_TOKEN` **et** `GH_TOKEN` dans l'environnement du process
`claude` enfant, et nulle part ailleurs. Une tâche qui dépasse une heure peut
voir son jeton expirer en cours de route (rafraîchissement intra-tâche :
phase 3).

Le flux PAT reste disponible et écrit `accounts.github.kind: pat` :

```bash
printf %s "$GITHUB_PAT" | aziz connect github leo --pat-file -
```

## Test local sans Slack

```bash
aziz chat leo
```

Cela :

1. Valide `agent.yaml`
2. Lance un processus `agent-host` local
3. Ouvre une REPL interactif
4. Chaque ligne d'entrée → vraie session Claude Code (abonnement)
5. Affiche la réponse de l'agent

**Attention** : chaque message consomme l'abonnement Claude.

Exemple :

```
Session locale avec Léo (leo). Ctrl-D pour quitter.
> Résume la politique de sécurité en 2 lignes
<réponse de l'agent>
> Ctrl-D
```

L'agent applique la politique (`agent.yaml`), les approbations et le journal d'audit dès maintenant.

## Connexion Slack (optionnel pour phase 1)

**Préalable** : obtenez un workspace Slack de test.

### 1. Créer l'app Slack

```bash
aziz agent create leo --role ... --first-name Léo --email ...
# Affiche le chemin du manifeste
cat ~/.aziz/agents/leo/slack-manifest.yaml
```

Allez sur https://api.slack.com/apps → "Create New App" → "From an app manifest" → collez le contenu du fichier.

L'app est créée. Allez dans l'app sur https://api.slack.com/apps/A000000/general :

- Activez **Socket Mode** : Settings → Socket Mode → Enable → créez un token (`xapp-...`)
- Récupérez le **Bot Token** : Features → OAuth & Permissions → Bot User OAuth Token (`xoxb-...`)

### 2. Connecter les jetons

```bash
# Les deux jetons dans des fichiers 0600 (un seul secret peut venir de stdin)
aziz connect slack leo --bot-token-file ./bot.token --app-token-file ./app.token
```

Cela chiffre les jetons dans `~/.aziz/agents/leo/secrets.age` (jamais en clair).

Vérifier : `aziz status leo` devrait afficher les secrets (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`).

### 3. Déployer en mode local

```bash
aziz deploy --local leo
```

Cela :

1. Lance un processus `agent-host` en arrière-plan
2. Écrit le PID dans `~/.aziz/agents/leo/state/host.pid`
3. Stream les logs dans `~/.aziz/agents/leo/state/host.log`

Vérifier :

```bash
aziz status leo
# Doit afficher : hote : demarre
```

### 4. Inviter dans un canal Slack

Dans votre workspace Slack :

1. Créez un canal (ex: `#agents`)
2. Invitez l'app `@leo` au canal

Écrivez dans le canal :

```
@leo Bonjour, tu es vivant?
```

L'agent répondra dans le fil.

## Commandes utiles

```bash
# Voir l'état de tous les agents
aziz status

# Voir les logs du process hôte
aziz logs leo

# Arrêter le process hôte
aziz stop leo

# Redémarrer
aziz stop leo
aziz deploy --local leo
```

## Dépannage

### Claude non connecté

```
Error: CLAUDE_CONFIG_DIR ... or Claude subscription not authenticated
```

**Cause** : `claude` n'est pas connecté en abonnement.

**Fix** : exécutez `claude auth login`, attendez la redirection web et confirmez l'abonnement dans https://claude.ai/code/.

### Fichier ssh-keygen absent

```
Error: ssh-keygen not found
```

**Cause** : `ssh-keygen` n'est pas disponible en PATH.

**Fix** : `brew install openssh` (macOS) ou `apt-get install openssh-client` (Linux).

### Port ou socket déjà utilisé

```
Error: socket EADDRINUSE ... /path/to/state/host.sock
```

**Cause** : un processus hôte antérieur n'a pas fermé la socket.

**Fix** :

```bash
lsof -i :9999  # ou le port utilisé
kill -9 <PID>
rm ~/.aziz/agents/leo/state/host.sock
aziz deploy --local leo
```

### Journal d'audit endommagé

```
Error: JournalIntegrityError: verification failed at seq N
```

**Cause** : le fichier `audit.ndjson` est corrompu (rare, mais possible après crash système).

**Fix** : préservez le fichier original pour investigation, puis :

```bash
mv ~/.aziz/agents/leo/state/audit.ndjson \
    ~/.aziz/agents/leo/state/audit.ndjson.backup
aziz deploy --local leo  # crée un journal vierge
```

**Ne pas écraser** : le journal est l'audit légal de l'agent. Tout fichier endommagé doit être conservé.

### Où vivent les fichiers

```
~/.aziz/                          Racine AZIZ_HOME
  agents/
    leo/
      agent.yaml                  Configuration validée
      voice.md                    Guide de style personnalisé
      secrets.age                 Coffre chiffré (Slack, GitHub, etc.)
      slack-manifest.yaml         Manifest pour api.slack.com
      avatar.svg                  Avatar d'initiales
      identity/
        age.key                   Clé privée age du coffre
        age.recipient             Destinataire age publique
        git_ed25519               Clé de signature git
        git_ed25519.pub           Clé publique git
      state/
        host.pid                  PID du process hôte
        host.log                  Logs du process hôte
        host.sock                 Socket Unix de communication avec le CLI
        deploy.json               Metadata du déploiement
        aziz.sqlite               Inbox SQLite (messages Slack)
        audit.ndjson            Journal d'audit immuable (NDJSON)
```

Tous les fichiers sensibles sont `0600` (propriétaire seul). Les dossiers sont `0700`.

### Variables d'environnement

```bash
# Personnaliser la racine AZIZ_HOME
export AZIZ_HOME=/path/to/custom/aziz
aziz init
aziz agent create leo ...

# Pour debug : logs du process hôte
tail -f ~/.aziz/agents/leo/state/host.log
```

## Étapes suivantes

Phase 1 complet :

1. ✓ Installation et build
2. ✓ `aziz init`
3. ✓ `aziz agent create`
4. ✓ Test local (`aziz chat`)
5. Optionnel : Slack (connexion + déploiement)
6. Lire `docs/RUNBOOK.md` pour l'exploitation quotidienne
