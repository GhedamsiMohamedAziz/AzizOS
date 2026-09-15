# ADR-0012 — Identité GitHub par agent, fail-closed

Statut : accepté
Date : 2026-09-09

## Contexte

Un agent lance ses outils à travers un process `claude` dont l'environnement
est construit par `buildChildEnv` (`packages/agent-host/src/claude-cli-backend.ts`) :
une **liste blanche littérale** de `PATH`, `HOME`, `USER`, `CLAUDE_CONFIG_DIR`,
plus les secrets injectés par tour. Aucun `GH_TOKEN` de l'opérateur n'a donc
jamais fuité par héritage direct.

Mais `HOME` est bien transmis — Claude Code en a besoin pour trouver son login
d'abonnement — et c'est là que se trouvait l'écart, connu et écrit dans
`docs/build/state.json` : « les agents utilisent les identifiants gh de la
machine si aucun PAT n'est dans le coffre ».

Trois chemins concrets :

1. **`gh`** lit `$HOME/.config/gh/hosts.yml`. Sur la machine du fondateur,
   c'est un `gh auth login` complet : l'agent pouvait ouvrir des PR, commenter,
   fermer des issues sous une identité humaine.
2. **`git`** lit `$HOME/.gitconfig` pour `user.name` / `user.email` — donc les
   commits d'un agent portaient le nom du fondateur — **et** pour
   `credential.helper`. Sur macOS avec git installé par Homebrew,
   `credential.helper = osxkeychain` est en plus dans la configuration
   **système**, donc `git push` s'authentifiait avec le trousseau de la machine.
3. **Deux replis explicites dans le code** : `GhCliTokenProvider`
   (`pr-merge-watcher.ts`) et le `gh auth token` de `/api/github/prs`
   (`dashboard-server.ts`) allaient chercher la crédential de la machine quand
   le coffre de l'agent était vide.

Conséquence : un acte attribué dans l'audit GitHub à une personne qui ne l'a
pas fait, avec une crédential large que rien ne révoque par agent.

## Décision

**L'agent utilise son identité ou aucune. Jamais celle de la machine.**

Trois variables sont calculées par agent (`packages/agent-host/src/github-identity.ts`,
`agentGitEnvPaths`) et injectées dans l'environnement du process `claude`, donc
héritées par tout `git`/`gh` qu'il lance :

| Variable              | Valeur             | Effet                                                               |
| --------------------- | ------------------ | ------------------------------------------------------------------- |
| `GH_CONFIG_DIR`       | `state/gh/` (vide) | `gh` ne voit plus le `hosts.yml` de la machine                      |
| `GIT_CONFIG_GLOBAL`   | `state/gitconfig`  | identité git et helper de credential propres à l'agent              |
| `GIT_CONFIG_NOSYSTEM` | `1`                | la configuration **système** n'est pas lue (donc pas `osxkeychain`) |

`state/gitconfig` est réécrit avant chaque tour et contient :

- `user.name` = `identity.git.name` et `user.email` = `identity.email` de
  `agent.yaml` — un commit porte donc le nom de l'agent ;
- `credential.helper` **remis à vide d'abord** (une valeur vide réinitialise la
  liste accumulée par git), puis le helper AZIZ.

Le helper est `aziz git-credential <agent> --home <AZIZ_HOME>`
(`packages/cli/src/commands/git-credential.ts`). Il est en **lecture seule**
(`store`/`erase` ne font rien), ne répond qu'à `https://github.com` et
`https://gist.github.com`, et journalise `git.credential.served` avec l'hôte et
la raison — **jamais le jeton**.

Si le coffre ne contient aucune identité GitHub (`GITHUB_PAT` ou clé App), le
helper répond vide : `git push` échoue avec l'erreur d'authentification de
GitHub, `gh` échoue déconnecté. L'hôte journalise `github.identity.missing` au
démarrage (et au plus une fois par heure ensuite pour les watchers), et le
dashboard l'affiche.

Les deux replis explicites sont supprimés : `PrMergeWatcher` reçoit
`tokenProvider: null` (son `start()` devient un no-op) et `/api/github/prs`
renvoie `{ available: false, identity: 'missing' }`.

## Échappatoire

`AZIZ_ALLOW_MACHINE_GH=1` restaure l'ancien comportement, **pour le
développement local uniquement** : aucune des trois variables n'est injectée,
et `github.identity.machine_fallback` est journalisé **à chaque tour**. Ce n'est
jamais le défaut, et rien dans le produit ne le met.

## Compromis assumés

- **Le modèle voit `GH_TOKEN` dans son `env`.** C'était déjà le cas, avec le
  jeton de la machine. Ce qui change est _lequel_ : un PAT fine-grained ou un
  jeton d'installation App, scopé à l'agent, révocable et audité côté GitHub.
  Il n'existe pas de moyen de donner une crédential à `gh` sans qu'elle soit
  dans son environnement.
- **L'agent peut appeler le helper lui-même** (`aziz git-credential …` via
  `Bash`) et lire le jeton. Cela n'ajoute aucune exposition : le jeton est déjà
  dans son `env`. Le helper ne rend jamais autre chose que ce que l'agent
  possède déjà.
- **`HOME` reste celui du process.** Claude Code en a besoin (le login
  d'abonnement vit dans le trousseau de session). Ce sont les fichiers
  d'identité git/gh qui sont mis hors de portée, pas `HOME` lui-même.
- **Un jeton d'installation App vit une heure.** Un tour plus long que ça peut
  voir son jeton expirer en cours de route ; c'est le compromis déjà documenté
  dans `packages/core/src/github-app.ts`, inchangé ici.

## Alternatives écartées

- **Un `HOME` par agent.** Isolerait `~/.gitconfig` et `~/.config/gh` d'un coup,
  mais casserait le login d'abonnement de Claude Code, qui est justement ce que
  le projet ne peut pas remplacer par une clé d'API.
- **Un `git config --global` posé une fois à la création de l'agent.** Écrit
  dans le `$HOME` partagé : le dernier agent créé gagnerait, et deux agents
  simultanés se marcheraient dessus.
- **Refuser de démarrer sans identité GitHub.** Trop dur : un agent sans GitHub
  reste utile (conversation, mail, mémoire). L'absence est signalée, pas fatale.
