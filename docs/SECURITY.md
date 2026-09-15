# Modèle de sécurité AZIZ

## Résumé exécutif

AZIZ est un système d'exploitation pour agents IA employés. Les trois menaces principales sont :

1. **Entrées non fiables** (messages Slack, webhooks, interactions)
2. **Exécution non autorisée** (appels d'outils, changements de configuration)
3. **Fuite de secrets** (tokens, clés privées, données d'agent)

Le modèle de sécurité suit un principe de défense en profondeur : validation au point d'entrée, politique stricte, audit immutable, et refus de contournement.

## Modèle de menace

### Acteur 1 : Message d'inbox non fiable

**Vecteur :** Un message Slack reçu peut contenir du contenu malveillant (injection, XSS, commande shell, prompt injection).

**Riposte :**

- Normalisation `InboundMessage` (validation schéma zod)
- Aucune exécution directe de texte brut
- Parse-then-validate pour chaque commande
- Logging immutable de tous les messages entrants
- **Mail : le fournisseur atteste, `From:` ne suffit pas.** Un mail entrant
  n'est livré que si `Authentication-Results` porte `dmarc=pass`, ou
  `dkim=pass` **et** `spf=pass` ; un en-tête absent est un refus. Réglable par
  `mail.require_auth_results` — `false` par défaut pour `provider: custom`
  uniquement, avec avertissement au `connect check` (modèle de menaces H4).

### Acteur 2 : Approbation usurpée

**Vecteur :** Un utilisateur non autorisé répond à une demande d'approbation ou tente de contourner une politique `deny`.

**Riposte :**

- Liste blanche `allow_users` stricte dans `agent.yaml`
- Réponse d'un non-autorisé : ignorée + journalisée (jamais exécutée)
- Politique `deny` évaluée **avant** `ask` et `auto`, sur **chaque segment** d'une commande composée, corps de substitution compris
- Expiration `ask` → `deny` automatique (pas de default-allow)

> **Correction du 2026-09-09.** Ce document affirmait « politique `deny` non
> contournable ». C'était faux, et le modèle de menaces l'a montré (constat H8) :
> les motifs sont des globs entièrement ancrés, donc `Bash(git push * main*)` ne
> couvrait pas `git push origin HEAD:main`, `git push origin +main` ni
> `git push origin HEAD:refs/heads/main`. Le moteur normalise désormais les
> refspecs avant de comparer, et ces trois formes sont refusées — mais la
> propriété reste **textuelle** : un `deny` porte sur des chaînes, pas sur des
> verbes. Une commande obfusquée (`r''m`, `$(echo … | base64 -d)`, un script
> écrit puis exécuté) n'est pas couverte par un motif sur l'orthographe
> ordinaire. Ce qui est réellement garanti : rien de non décomposable ne devient
> `auto`, et le défaut global est `ask`.
> Voir [`docs/security/threat-model.md`](security/threat-model.md).

### Acteur 3 : Accessibilité du coffre

**Vecteur :** Compromission du processus agent-host ou accès au filesystem.

**Riposte :**

- Chiffrement age (asymétrique, double destinataire)
- Permissions fichier `chmod 0600` + umask restrictif
- Double clé : agent + opérateur (rotation, récupération)
- Clé age stockée hors repo, path dans env var
- Écriture atomique (temp + rename)

### Acteur 4 : Injection de politique

**Vecteur :** Modification de `agent.yaml` ou du journal d'événements.

**Riposte :**

- Schéma zod strict (clé inconnue = erreur)
- Journal HMAC-SHA256 signé
- Chaînage de hash tamper-evident
- Aucune suppression ou modification du journal (append-only)
- Vérification `verify()` au démarrage

### Acteur 5 : Escalade horizontale

**Vecteur :** Un agent compromis tente d'accéder aux secrets ou au journal d'un autre agent.

**Riposte :**

- Conteneur isolé par agent (`agent-host` unique + volume unique + `CLAUDE_CONFIG_DIR` unique)
- Pas de partage de filesystem entre agents
- Tokens d'authentification azizd (phase 1)
- Aucune variable d'environnement partagée entre conteneurs

## Règles de sécurité

### Secrets

#### Aucun secret en clair

- Aucune clé API, token, ou mot de passe dans le code
- Aucun secret dans les commentaires
- Aucun secret dans les logs ou événements
- Référence vault uniquement : `$SLACK_BOT_TOKEN`, `$GITHUB_PRIVATE_KEY`, etc.
- Gitleaks scan obligatoire avant commit (fail-closed en CI)

#### Stockage

- Age chiffrement asymétrique pour `secrets.age`
- Double destinataire : clé agent + clé récupération opérateur
- Fichier `chmod 0600`, aucune lecture du groupe/autres
- Clé privée age stockée **hors du dépôt** (variable d'environnement ou Vault système)

#### Rotation

1. Générer nouvelle clé age
2. Réchiffrer `secrets.age` avec new key + new recovery key
3. Documenter clé précédente + date
4. Tester déchiffrement côté agent
5. Archiver ancienne clé (air-gapped)

### Politique et approbations

#### Princédence : deny > ask > auto > default(ask)

Évaluation inter-tier :

1. Tout motif deny = refus immédiat
2. Sinon, tout motif ask = demande d'approbation
3. Sinon, tout motif auto = exécution
4. Sinon, défaut = ask (jamais allow)

Intra-tier : l'ordre de déclaration est indifférent (toute correspondance gagne).

#### Commandes Bash

Décomposition sur `&&`, `||`, `;`, `|`. Chaque segment évalué séparément. Décision finale = plus restrictive.

Cas adverses :

- `git status && rm -rf /` → deny si deny(rm)
- `echo $(rm -rf /)` → ask minimum ou deny
- Saut de ligne : idem
- Substitution variable : force au minimum ask

#### Demandes d'approbation (`ApprovalGate`)

Règles strictes :

- Utilisateur non-autorisé (pas dans `allow_users`) : réponse ignorée + journal `approval.ignored`
- Expiration `timeoutMs` (défaut configurable par agent) : auto-deny
- Approbation d'un autorisé : exécution + journal `approval.granted`
- Refus : `approval.denied` + note optionnelle
- **Le modèle ne peut pas résoudre une approbation.** Depuis le lot
  « Sécurité 2 » (modèle de menaces C2), le socket hôte porte deux jetons :
  celui remis au processus `claude` n'ouvre pas `approvals_resolve`, et `by`
  doit nommer son canal (`dashboard:`/`cli:`/`slack:`). Voir
  [ADR-0014](adr/0014-host-socket-two-tokens.md).
- **Ce que l'humain voit** : un `mail_send` présente un aperçu du corps et une
  note de mémoire d'équipe son contenu (modèle de menaces H5). L'aperçu est
  éphémère ; la ligne d'audit garde l'enveloppe et un sha256 du corps.

### Audit immutable

#### Format du journal

NDJSON signé par événement :

```
{"seq":1,"ts":"2026-09-05T12:00:00Z","agent":"leo","type":"inbox.received",...,"prevHash":"0000...","hash":"a1b2c3..."}
```

Champs obligatoires :

- `seq` : monotone, incrément 1
- `ts` : ISO-8601 UTC
- `agent` : nom ou "azizd"
- `type` : dot-namespaced (tool.call, approval.granted, etc.)
- `data` : payload JSON (jamais de secret)
- `prevHash` : hash de l'événement précédent (ou zéros pour seq=1)
- `hash` : SHA-256(seq|ts|agent|type|data|prevHash)
- `hmac` (optionnel) : HMAC-SHA256 avec clé du coffre

#### Chaînage et vérification

Chaque événement inclut le hash de son prédécesseur. Vérification `verify()` :

1. Relire tous les événements dans l'ordre
2. Recalculer `hash` pour chacun
3. Vérifier `prevHash` correspond au hash précédent
4. Retourner le premier seq cassé, ou null si intact

Appelé au démarrage de la session.

#### Redaction

Avant journalisation, le `data` est filtré :

- Aucun secret (même si en argument d'outil)
- Aucun token
- Redaction : `"token": "<redacted>"`
- Cas spéciaux documentés (e.g., hash GitHub commit OK, raw Git output redacté)

#### Rétention

Politique par défaut : **jamais supprimer**. Append-only immédiat.

Phase 1+ : archivage aux 12 mois (S3, Glacier). Conservé >= 7 ans.

### Isolation réseau

#### Pas de ports d'écoute

- azizd : pas de socket ou port entrant
- agent-host : pas de socket ou port entrant
- Communication : sondage uniquement (Slack webhook transformé en inbox)

#### Trafic sortant uniquement

- azizd se connecte à agent-host via gRPC (phase 1) ou webhook (phase 0)
- agent-host se connecte à Slack, GitHub, Anthropic Claude API
- Aucun port d'écoute accessible

#### Certificats

Phase 1+ : mTLS entre azizd ↔ agent-host. Certificat par agent, rotation trimestrielle.

### Conteneurisation (phase 2+)

#### Par agent : conteneur, volume, config-dir

- Un agent = un processus = un conteneur
- Volume unique : `/data/{agent_name}`
- `CLAUDE_CONFIG_DIR=/data/{agent_name}/.claude`
- Pas de volumes partagés entre agents

#### Non-root

- Phase 0 : accepté (simplification de développement)
- Phase 2+ : conteneur as UID:GID dédiée, jamais root

#### Limite de ressources

- CPU : 1 core par agent (scaling via réplicas)
- Mémoire : 512 MB minimum, 2 GB maximum
- Timeout session : 6 heures (par défaut)

#### Image de base et installeur (risques assumés)

- L'image de base est épinglée **par digest** (`node:24-slim@sha256:...`, index multi-arch) dans `deploy/docker/agent.Dockerfile` : un tag mouvant rendait la construction non reproductible.
- **Risque assumé** : l'installeur du CLI `claude` est un `curl -fsSL https://claude.ai/install.sh | bash` non signé et sans hash épinglé, exécuté **au build** (jamais au runtime, jamais dans une session d'agent), sous l'utilisateur non privilégié `aziz`, à version épinglée. La seule alternative (`npm install -g @anthropic-ai/claude-code`) échange cette chaîne d'approvisionnement contre celle de npm, elle ne la supprime pas.

## Limites connues (phase 0)

### Politique

Redirection dans les chemins de fichiers non traitée :

```bash
policy.deny = ["Bash(rm)"]
# Contournement possible :
rm -f $ALIAS_TO_RM_COMMAND
```

Mitigé en phase 1 par shell interception au niveau agent-host.

### Variables d'environnement

Policy engine ne regarde pas les variables d'env substitués :

```bash
policy.deny = ["Bash(curl)"]
# Contournement possible :
PROG=curl; $PROG https://...
```

Mitigé par policy inter-argument + AST du shell en phase 2.

### Pas de chaînage de confiance tiers

npm ne signe pas les packages. gitleaks ne contrôle pas les dépendances transitive. Phase 4 : intégration SkillSpector + supply-chain recon.

### CloudSQL/Broker tokens

Tokens d'authentification azizd ↔ agent-host non présents phase 0. Phase 1 : mTLS + HMAC-SHA256.

## Périmètre de confiance du poste opérateur

**Statut : risque résiduel accepté en phase 3, éliminé par le mode conteneur (phase 2).**

Le CLI `aziz` est un **outil humain**. Toutes ses commandes de gouvernance
(`goal`, `project`, `task`, `member`, `budget`, `revise`, `rollback`,
`connect`, `approvals`) s'exécutent en tant qu'acteur `{ kind: 'human' }` —
c'est `humanActor()` dans `packages/cli/src/company-store.ts` — et
`Company.authorize` laisse passer un humain sans contrôle, par construction.
C'est correct : la ligne de commande _est_ l'humain.

Il s'ensuit une conséquence qu'il faut énoncer clairement :

> **Sur le poste opérateur, un agent qui obtient une approbation `Bash`
> arbitraire sort du bac à sable.**

S'il peut lancer une commande quelconque, il peut lancer `aziz task assign`,
`aziz budget set`, `aziz revise` — et se réassigner du travail, relever son
propre plafond de dépense ou réécrire son `agent.yaml`. Ce n'est pas
spécifique à `aziz` : c'est vrai de tout outil local qu'un shell peut
atteindre (`gh`, `kubectl`, `psql`, un `sudo` mis en cache). Une approbation
`Bash` sans contrainte est, littéralement, la permission d'être l'opérateur.

### Ce qui est fait

Trois mesures, aucune ne prétend fermer le trou :

1. **Deny non négociables sur les verbes de gouvernance.** `azizCliDenyRules()`
   (`packages/agent-host/src/claude-settings.ts`) injecte `Bash(*aziz task*)`,
   `Bash(*aziz goal*)`, `Bash(*aziz budget*)`, `Bash(*aziz revise*)`,
   `Bash(*aziz rollback*)`, `Bash(*aziz connect*)`, etc. dans **les deux**
   couches (settings CLI générés + politique réévaluée côté hôte). Ces règles
   ne sont pas configurables depuis `agent.yaml`.
2. **Le CLI reste utilisable pour le reste.** On ne bloque pas `aziz` en bloc,
   ni `Bash(*aziz *)` : `aziz status` et `aziz logs` sont des usages
   légitimes, et un deny trop large pousse l'opérateur à désactiver la règle.
3. **Validation stricte des noms d'agent.** `assertAgentName` (`@aziz/core`,
   `^[a-z][a-z0-9-]{0,31}$`) est appliquée partout où un nom devient un chemin
   (CLI `agentPaths`, `azizd`, schéma `agent.yaml`), ce qui ferme la
   traversée `aziz approvals list ../autre-agent`.

### Ce qui n'est pas fait, et pourquoi

Un deny par motif reste **contournable** : un agent qui peut écrire et
exécuter un script peut appeler le binaire par un autre chemin, un alias, ou
`node` sur le point d'entrée directement. Aucune liste de motifs ne survit à
un attaquant qui contrôle une ligne de commande. Durcir les motifs jusqu'à
l'étanchéité reviendrait à interdire `Bash` — ce qui est une décision
d'opérateur (`autonomy.level`), pas un correctif.

### La vraie parade

Le **mode conteneur (phase 2)** : le binaire `aziz` n'existe pas dans l'image
de l'agent. `$AZIZ_HOME` n'y est pas monté, `company.sqlite` non plus, et le
seul canal vers la company est le serveur MCP `azizco`, dont les outils
passent par `Company.authorize` avec un acteur `{ kind: 'agent' }`. La
frontière y est un processus séparé, pas une chaîne de caractères.

**Recommandation d'exploitation :** sur un poste opérateur, ne pas accorder à
un agent une politique `Bash` non contrainte (`Bash(*)` en `auto`). Le défaut
généré par `aziz agent create` met `Bash(*)` en `ask`, et c'est délibéré.

### Limite connexe : énumération des agents voisins

Les règles interdisant à un agent de lire le répertoire d'un collègue sont une
**énumération** (`resolveForeignAgentDirs`), pas un glob : la syntaxe de
permissions de Claude Code n'a pas de forme d'exclusion, et
`deny Read(<azizHome>/agents/**)` bloquerait aussi le `workspace/` de l'agent
lui-même. L'énumération est donc recalculée **avant chaque spawn**, et une
erreur de lecture du répertoire `agents/` fait échouer le démarrage
(fail-closed) au lieu de produire silencieusement une liste vide.

Fenêtre résiduelle : un agent créé _pendant_ qu'une session tourne déjà n'est
pas refusé à cette session-là. Elle se referme au tour suivant.

## Checklist de lancement

Avant production phase 1+ :

- [ ] Conteneurs non-root testés en local
- [ ] mTLS configuré entre azizd et agent-host
- [ ] Journal archivé (S3, signing key)
- [ ] Secrets Vault testés end-to-end
- [ ] Gitleaks fail-closed en CI
- [ ] Rotation de clé age documentée et testée
- [ ] Audit trail examiné par security team
- [ ] Approvals workflow testé (grant + deny + expiry)
- [ ] Network policies K8s (egress vers Slack/GitHub/Anthropic uniquement)

## Révisions

- 2026-09-05 : Modèle initial, 5 menaces, 7 règles, limites phase 0
- Phase 3 : périmètre de confiance du poste opérateur documenté ; deny non
  négociables sur les verbes de gouvernance `aziz` ; validation stricte des
  noms d'agent ; énumération des agents voisins fail-closed et rafraîchie à
  chaque spawn
