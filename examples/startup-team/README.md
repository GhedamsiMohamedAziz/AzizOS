# Startup team (exemple)

Trois agents pour le gate a 3 (voir `docs/plans/phase-5.md`) : `sam`
(engineer, execution), `robin` (problem-solver, execution) et `casey` (pm,
conversation).

---

## La demo « gate 3 agents » : une commande

```bash
pnpm build                       # la demo lance le binaire `aziz` construit
node examples/startup-team/demo.mjs
```

C'est tout. `demo.mjs` cree son propre `AZIZ_HOME` ephemere, monte l'equipe,
fait travailler deux agents pour de vrai, verifie le resultat par code, nettoie
derriere lui et sort non nul au moindre echec. **Une execution verte EST la
preuve du critere de phase** — il n'y a pas de rapport a rediger a cote.

### Ce qu'elle fait, dans l'ordre

1. `aziz team create --file team.yaml` (d'abord en `--dry-run`) : les trois
   agents, avec leur identite age, leur cle git et leur `agent.yaml` de
   modele.
2. `gh auth token` -> `aziz connect github sam --pat-file` : **l'humain qui
   lance la demo est le porteur du jeton**. Il va dans le coffre de sam et
   nulle part ailleurs — robin analyse, il n'a besoin d'aucun credential, et ne
   pas lui en donner est ce qui l'empeche de deriver vers l'action.
3. Le workspace de sam devient un vrai clone du depot de test.
4. `aziz goal add` / `project add` / `task add --assign robin` /
   `task status ... ready` : la demande entre dans la company.
5. `aziz deploy robin --local` : un vrai hote detache, en mode idle, qui bat
   toutes les 30 s. Personne ne pousse robin : c'est **sa** boucle d'autonomie
   qui voit la tache et la prend.
6. La demo attend `workspace/analysis.md` et le valide : les quatre sections
   `## Hypothèses`, `## Options`, `## Recommandation`,
   `## Faits vs estimations`, dans l'ordre, non vides. C'est une expression
   reguliere, pas un juge LLM (plan, Q1) : on mesure la forme, pas le fond.
7. **Le point de controle humain.** La tache de sam n'existait pas encore :
   elle est creee ici, apres validation du livrable de robin. Un agent
   n'assigne pas de travail a un autre (`task.assign` est refuse aux
   non-humains) ; c'est le script, lance par un humain, qui assigne. C'est
   aussi lui qui porte l'analyse dans le workspace de sam — un agent ne peut
   pas lire le repertoire d'un collegue, et la demo ne contourne pas cette
   regle.
8. `aziz deploy sam --local` : robin est deja arrete. **Un seul agent tourne a
   la fois**, parce qu'il n'y a qu'un abonnement. Sam lit l'analyse, ecrit
   `demo-<ts>.md`, pousse sa branche et ouvre une **vraie PR**.
9. Verifications finales : la PR existe et porte le fichier — **elle est
   retrouvee par `demo-<ts>.md`, pas par le nom de branche** : ce nom est
   seulement _demande_ a sam, qui reste libre d'en choisir un meilleur, et
   verifier dessus ferait echouer un travail parfaitement fait ; le total de
   `aziz cost --verify` est sous le plafond et concorde avec les journaux ;
   les trois journaux passent `verify()` ; les `session.rate_limited`
   eventuels sont nommes.
10. Nettoyage : PR fermee, branche supprimee, `AZIZ_HOME` efface.

### Les plafonds, tous durs

| Plafond | Valeur | Comportement au depassement                                                                                                  |
| ------- | ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Argent  | 3 $    | Somme des `session.usage.costUsd` relue a chaque sondage ; arret immediat des hotes, sortie non nulle.                       |
| Temps   | 25 min | « Hors throttling » : un depassement accompagne d'un `session.rate_limited` est rapporte comme throttle — et reste un echec. |

### Reglages

| Variable               | Defaut                                          |
| ---------------------- | ----------------------------------------------- |
| `AZIZ_DEMO_REPO`       | `GhedamsiMohamedAziz/aziz-test-playground`      |
| `AZIZ_DEMO_MAX_USD`    | `3`                                             |
| `AZIZ_DEMO_TIMEOUT_MS` | `1500000` (25 min)                              |
| `AZIZ_DEMO_KEEP=1`     | conserve l'`AZIZ_HOME` ephemere pour inspection |

### Prerequis

- `pnpm build`
- `claude` sur le PATH, connecte **en abonnement** (jamais de clef API)
- `gh auth login`, avec le droit de pousser sur le depot de test
- `git`

Sans l'un d'eux, la demo s'arrete avant de depenser quoi que ce soit et dit
lequel manque. Aucun substitut n'est fabrique.

### Sous vitest

`packages/cli/src/startup-demo-e2e.test.ts` lance ce meme script en process
fils. Il appartient au projet `claude-serial` (`fileParallelism: false`) : une
seule session `claude` a la fois sur le compte partage.

```bash
npx vitest run --project claude-serial packages/cli/src/startup-demo-e2e.test.ts
```

---

## Mise en place manuelle (sans la demo)

```bash
# 1. Voir le plan sans rien creer
aziz team create --file examples/startup-team/team.yaml --dry-run

# 2. Creer les trois agents (identite, agent.yaml, voice.md, manifeste Slack)
aziz team create --file examples/startup-team/team.yaml

# 3. Pour chaque agent : creer l'app Slack depuis son manifeste, puis
aziz connect slack <name> --bot-token xoxb-... --app-token xapp-...
aziz connect github sam --pat-file <fichier>   # execution seulement

# 4. Une fois tous les agents connectes a Slack : lier les pairs
aziz team link --file examples/startup-team/team.yaml

# 5. Verifier que chaque agent peut reellement executer avant de le lancer
aziz doctor sam && aziz doctor robin && aziz doctor casey

# 6. Deployer
aziz deploy sam --local
```

`aziz team create` est idempotent : relancez-le sans risque, un agent deja
present est ignore.

---

## La variante 6 agents, pas a pas (avec Slack manuel)

Le gate a 3 est **automatise** ; l'extension a 6 ne peut pas l'etre, parce que
chaque app Slack demande une creation manuelle sur `api.slack.com` (il n'y a
pas d'API pour creer une app, seulement pour la configurer une fois creee).
Elle est donc documentee ici pas a pas, et ne se lance qu'apres un gate a 3
vert — six agents sans handoff prouve, c'est six fois le meme risque non teste.

### 1. Elargir `team.yaml`

Aux trois existants, ajoutez trois roles supplementaires. Le modele `support`
est livre ; les autres se derivent d'un modele existant, en changeant le role
et la voix :

```yaml
team:
  - { name: sam, template: engineer, first_name: Sam, email: sam@example.com }
  - { name: robin, template: problem-solver, first_name: Robin, email: robin@example.com }
  - { name: casey, template: pm, first_name: Casey, email: casey@example.com }
  - { name: alex, template: support, first_name: Alex, email: alex@example.com }
  - { name: jules, template: pm, first_name: Jules, email: jules@example.com } # growth
  - { name: nour, template: engineer, first_name: Nour, email: nour@example.com } # ops
channels:
  - C0123456789 # le canal partage de l'equipe
```

Puis :

```bash
aziz team create --file examples/startup-team/team.yaml --dry-run
aziz team create --file examples/startup-team/team.yaml
```

Les trois premiers sont ignores (idempotence), les trois nouveaux sont crees.

### 2. Une app Slack par agent (manuel, ~3 min chacun)

Pour **chaque** nouvel agent :

1. Ouvrez `https://api.slack.com/apps` -> **Create New App** -> **From an app
   manifest**.
2. Collez le contenu de `$AZIZ_HOME/agents/<name>/slack-manifest.yaml`. Il est
   genere par `buildSlackManifest`, la meme source que le reste du produit :
   n'editez pas les scopes a la main, ils sont deja les bons.
3. **Install to Workspace**, puis relevez :
   - le **Bot User OAuth Token** (`xoxb-...`), onglet _OAuth & Permissions_ ;
   - un **App-Level Token** (`xapp-...`) a creer dans _Basic Information_ ->
     _App-Level Tokens_, avec le scope `connections:write` (Socket Mode).
4. Activez **Socket Mode**.
5. Invitez le bot dans le canal partage : `/invite @<display_name>`.

```bash
aziz connect slack <name> --bot-token xoxb-... --app-token xapp-...
```

### 3. Les credentials d'execution

Seuls les agents `profile: execution` qui doivent toucher le code recoivent un
jeton GitHub :

```bash
aziz connect github nour --pat-file <fichier>
```

Un agent conversationnel (pm, support) n'en recoit pas. C'est ce qui rend sa
derive impossible plutot qu'improbable.

### 4. Lier les pairs

Une fois **tous** les agents connectes a Slack :

```bash
aziz team link --file examples/startup-team/team.yaml
```

Cette commande interroge `auth.test` pour chaque agent, retient son `user_id`
reel, et remplit `slack.peer_agents` chez tous les autres. C'est ce qui rend le
repondant designe calculable : sans les `user_id`, un agent ne sait pas
distinguer un collegue d'un humain, et soit tous repondent, soit aucun.

### 5. Verifier avant de lancer

```bash
for a in sam robin casey alex jules nour; do aziz doctor "$a" || echo "$a NE PEUT PAS executer"; done
```

`aziz doctor` sort non nul quand un agent `execution` ne peut pas executer
(budget trop bas, credentials manquants, cadrage conversationnel). C'est le
diagnostic de « il planifie au lieu d'executer », pose avant de perdre une
session a le constater.

### 6. Deployer

```bash
for a in sam robin casey alex jules nour; do aziz deploy "$a" --local; done
```

Avec de vrais jetons Slack, l'hote demarre en **mode Slack** (et non idle) :
chaque agent ecoute son canal, repond aux mentions, et les gardes de pairs
s'appliquent (fence `<peer_message>`, repondant designe, compteur anti-boucle
remis a zero par tout message humain).

### 7. Ce qu'il faut surveiller a 6

- **Un seul abonnement** : les sessions se serialisent de toute facon. A six
  agents dans un canal actif, attendez-vous a des `session.rate_limited` — ils
  sont journalises distinctement de `session.failed`, et c'est exactement pour
  ce cas que la distinction existe.
- **Le budget** : `aziz cost --by day` puis `aziz cost --verify` (ecart
  ledger/journal). Les profils `execution` partent a 4 $ par tache et 15 $ par
  jour ; a six, le `per_day` est le garde-fou qui compte.
- **La garde anti-boucle** : par defaut 6 echanges entre pairs sur un meme fil,
  puis un unique message « un humain doit trancher » et un `peer.loop_guard`
  au journal. Tout message d'un humain dans le fil remet le compteur a zero.
- **Les approbations** partent en DM au premier humain de `allow_users`, avec
  une reaction ⏳ dans le fil ; sans DM possible, elles retombent dans le
  canal.
