# QUICKSTART -- 10 minutes, un inconnu, un agent qui repond

Ce guide est le chemin le plus court entre "je clone le depot" et "un agent
AZIZ me repond". Chaque commande ci-dessous a ete rejouee telle quelle
(phase 6, lot C) : ce n'est pas une description, c'est une transcription.

Il y a deux chemins :

- **NON-ASSISTE** (~5 minutes) : installation, creation d'un agent, bilan de
  sante. Ne repond pas encore sur un canal de discussion -- c'est le critere
  prouve automatiquement dans un conteneur Ubuntu vierge (voir
  `packages/cli/src/install-container-e2e.test.ts`).
- **ASSISTE** (~5 minutes de plus, hors CI) : donne a l'agent un jeton
  d'abonnement Claude pour qu'il reponde reellement dans `aziz chat`. Le
  login est un flux OAuth interactif -- aucun script ne peut le faire a votre
  place, d'ou le decoupage en deux chemins (phase 6, revision 2, point 8).

## Prerequis

- Un poste Linux ou macOS, `git`, et Node.js >= 24 (`install.sh` vous guide
  s'il manque -- voir plus bas).
- Pour le chemin ASSISTE seulement : un abonnement Claude (Pro/Max) actif sur
  votre poste.

## Chemin NON-ASSISTE

```bash
git clone https://github.com/GhedamsiMohamedAziz/aziz.git
cd aziz
./install.sh
```

`install.sh` verifie Node >= 24 (message clair + instructions nvm/NodeSource
sinon), active pnpm via corepack (repli automatique sur
`npm i -g pnpm@11.8.0` si corepack est absent ou casse), installe les
dependances en lockfile fige, construit tous les paquets, puis pose un
lanceur `aziz` dans `$HOME/.local/bin`. Si ce repertoire n'est pas sur votre
`PATH`, le script imprime la ligne a ajouter a votre shell -- aucune
ecriture hors du depot et de `$HOME`, jamais de `sudo`.

```bash
aziz --version
# -> 0.1.0
```

Initialisez votre `$AZIZ_HOME` (`~/.aziz` par defaut) :

```bash
aziz init
# -> AZIZ_HOME initialise : ~/.aziz
```

Creez votre premier agent, un ingenieur, a partir d'un modele de role :

```bash
aziz agent create leo --template engineer --first-name Leo --email leo@example.com
```

Cela genere l'identite complete de `leo` (cle age du coffre, cle de
signature git, avatar) et son `agent.yaml` valide dans
`~/.aziz/agents/leo/`.

Verifiez son bilan de sante :

```bash
aziz doctor leo
```

Pour un agent `--template engineer` fraichement cree, sans jeton, la sortie
attendue est :

```
aziz doctor leo -- profil: execution

[OK]   `claude` present sur le PATH.
[OK]   accounts.claude absent -- herite du login abonnement de l hote (normal).
[WARN] Aucun jeton Slack -- ...
[FAIL] Aucune identite GitHub (accounts.github absent) -- un agent execution ne peut pas ouvrir de PR.
[OK]   Budgets : ...
[WARN] workspace.repos est vide -- ...
[OK]   playbooks/ resolu : ...
[OK]   skills-catalog.json resolu : ...

Verdict : cet agent execution NE PEUT PAS executer une tache reelle.
```

**Ces rouges sont attendus** : un profil `execution` (le role `engineer`
ouvre des PR) exige une identite GitHub et un depot a cloner avant de
pouvoir vraiment livrer -- rien de tout cela n'existe encore juste apres
`agent create`. `aziz doctor` sort en code 1 pour vous le dire _avant_ de
depenser un tour Claude sur un agent qui ne peut de toute facon rien
livrer. C'est le comportement voulu, pas un echec d'installation. Suivez les
liens de sortie de `agent create` (`aziz connect github leo --pat ...`,
`workspace.repos` dans `agent.yaml`) quand vous serez pret a le faire
travailler pour de vrai -- voir [docs/SETUP.md](SETUP.md).

Regardez vos agents locaux, en ligne de commande :

```bash
aziz status
# -> leo
#      agent.yaml : valide
#      secrets    : (aucun)
#      hote       : non demarre
```

... ou dans le tableau de bord web local, en lecture seule :

```bash
aziz dashboard
# -> Dashboard AZIZ (lecture seule) : http://127.0.0.1:4780/?token=<jeton>
# -> Ctrl-C pour arreter.
```

Ouvrez l'URL affichee (avec son `?token=...`) dans votre navigateur : elle
liste vos agents, leur etat et l'integrite de leur journal. Le serveur
n'ecoute que sur `127.0.0.1`, exige le jeton imprime sur chaque requete, et
n'expose rien en ecriture -- `Ctrl-C` pour l'arreter.

... et laissez le superviseur s'occuper d'eux. `aziz watch` tourne en avant-plan
(`Ctrl-C` pour l'arreter) et, toutes les 15 secondes, verifie chaque agent local :
un hote mort est redemarre par le chemin exact de `aziz deploy --local` (avec un
backoff croissant s'il ne tient pas debout), un hote vivant mais muet est signale.
Un agent arrete a la main par `aziz stop` n'est jamais ressuscite -- seul un
nouveau `aziz deploy` le remet sous supervision.

```bash
aziz watch
# -> aziz watch demarre (pid 41234), intervalle 15000ms, journal ~/.aziz/watch-audit.ndjson.

# Dans un autre terminal, pour savoir s'il tourne deja :
aziz watch --status
# -> aziz watch actif (pid 41234)
```

Le superviseur ecrit dans SON propre journal (`~/.aziz/watch-audit.ndjson`,
scelle par sa propre cle HMAC) : `watch.restarted`, `watch.unhealthy`,
`watch.stopped`. Le journal d'un agent n'a qu'un seul redacteur, son hote.

C'est le critere NON-ASSISTE : install en une commande, agent cree, bilan de
sante explicable, agents visibles -- en moins de 5 minutes, sans intervention
humaine au-dela du clonage et de la lecture de l'ecran.

## Chemin ASSISTE -- avoir une vraie reponse

`leo` herite par defaut du login abonnement de la machine qui lance son
hote. Si `claude` est deja connecte en abonnement sur ce poste (voir
[docs/SETUP.md](SETUP.md)), passez directement a `aziz chat leo` plus bas.

Sur une machine sans terminal interactif (conteneur, VPS) ou pour donner a
l'agent son propre compte, generez un jeton d'abonnement depuis votre poste :

```bash
claude setup-token
# ouvre le navigateur, imprime un jeton sk-ant-oat...
```

Puis connectez-le a l'agent -- jamais par argv (visible dans `ps`, garde en
clair dans l'historique du shell), toujours par fichier ou stdin :

```bash
printf %s "$CLAUDE_TOKEN" | aziz connect claude leo --oauth-token-file -
```

Le jeton est chiffre dans le coffre de l'agent (`secrets.age`) et n'est
jamais ecrit en clair sur disque par le CLI.

Parlez a l'agent :

```bash
aziz chat leo
```

C'est une session Claude reelle (pas de mock) : `leo` repond avec sa propre
identite et son propre guide de voix. Tapez une ligne, il repond ; `Ctrl+D`
pour quitter.

## Et ensuite : Slack

Pour que `leo` reponde dans un canal Slack plutot qu'au terminal, voir la
section "Compte Claude de l'agent" et suivantes de
[docs/SETUP.md](SETUP.md) -- creation de l'app Slack depuis le manifeste
genere (`~/.aziz/agents/leo/slack-manifest.yaml`), puis
`aziz connect slack leo --bot-token ... --app-token ...` et
`aziz deploy --local leo`.
