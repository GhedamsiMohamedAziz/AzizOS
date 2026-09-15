# ADR-0016 — Le jeton d'abonnement passe par un descripteur, pas par l'environnement

**Date :** 2026-09-10 · **Statut :** accepté · **Remplace :** rien
**Contexte de sécurité :** [`docs/security/threat-model.md`](../security/threat-model.md), constat **C1** (critique), §9.4
**Plan :** [`docs/plans/token-broker.md`](../plans/token-broker.md) (lots A, B, C, D)
**Directive absolue du projet :** abonnement Claude Code uniquement, **jamais de clé API**.

---

## Le problème

`runtime.ts` mettait `CLAUDE_CODE_OAUTH_TOKEN` et `GITHUB_TOKEN`/`GH_TOKEN` dans l'environnement du
processus `claude`. Tout ce que le modèle obtient comme exécution de code hérite de ce bloc.

Les règles `deny` ajoutées le 2026-09-09 (`secretEnvDenyRules()`) arrêtent `env`, `printenv`,
`declare -x`, `process.env`, `/proc/*/environ` et les noms de variables épelés. Ce sont des **motifs
textuels sur une ligne de commande**, et un shell n'est pas une grammaire qu'une liste ferme. Le
modèle de menaces le disait lui-même : « tant que le modèle et le secret partagent un espace
d'adressage et un UID, C1 et C2 restent des atténuations, pas des fermetures ».

La question posée était donc une seule : **peut-on ne plus jamais mettre le secret dans
l'environnement de l'enfant, sans clé API, avec le `claude` réellement installé ?**

---

## La décision

**Oui, par `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`.** L'hôte ouvre un quatrième tuyau au `spawn`
(`stdio: ['pipe','pipe','pipe','pipe']`), écrit le jeton du coffre sur le descripteur 3 suivi d'un
saut de ligne, et ferme immédiatement. L'environnement de l'enfant ne porte plus que le nombre
« 3 ».

Le CLI consomme ce descripteur pendant son propre bootstrap — avant que le modèle n'ait le moindre
outil — d'une lecture **destructive** (le tuyau est vidé), puis supprime la variable de son propre
`process.env`.

Le jeton GitHub suit la même logique par un autre chemin : il est écrit avant chaque tour dans le
`GH_CONFIG_DIR` isolé de l'agent (`state/gh/hosts.yml`, 0600), et `GH_TOKEN`/`GITHUB_TOKEN`
disparaissent de l'environnement. `git` passait déjà par le helper de credential.

### Ce qui a été mesuré, et non supposé

Le mécanisme **n'est pas documenté publiquement**. Il a donc été vérifié empiriquement sur cette
machine, contre le binaire 2.1.261 réellement installé, avec un témoin :

```
CLAUDE_CONFIG_DIR et HOME neufs (aucun login), prompt « ping »
  sans le descripteur : "Not logged in · Please run /login"
  avec le descripteur : api_retry, error_status 401, authentication_failed
```

Le témoin est ce qui rend la mesure décisive. Sans descripteur, le CLI n'a **aucune**
authentification à tenter dans ce répertoire ; avec, il part en requête et se fait refuser **en tant
que jeton OAuth**. Le mécanisme est donc branché, et branché sur le chemin **abonnement**.

C'est aussi le mécanisme que Claude Code utilise **pour ses propres enfants** (`claude plugin eval` :
`var Pf = 3` dans le binaire). Bon signe de stabilité, pas une garantie — d'où le garde-fou ci-dessous.

---

## Pourquoi pas `apiKeyHelper`

C'était la forme évidente : un helper que le CLI interroge, donc un secret jamais posé nulle part.
Elle est **interdite**, et la preuve est du même ordre que ci-dessus. Le **même** faux jeton produit :

| chemin         | `apiKeySource` rapporté | réponse                             |
| -------------- | ----------------------- | ----------------------------------- |
| descripteur 3  | `none`                  | `401 OAuth access token is invalid` |
| `apiKeyHelper` | `apiKeyHelper`          | `401 **API key** is invalid`        |

La sortie du helper est envoyée **à la fois** en `x-api-key` et en `Authorization: Bearer`, et la
documentation officielle le confirme (« configure the `apiKeyHelper` setting to run a shell script
that returns an API key »). `apiKeyHelper` est structurellement le chemin **facturé à l'API** : il
viole la directive absolue du projet.

Conséquence pratique : `apiKeyHelper` rejoint `--bare` comme valeur interdite, refusée à la fois
dans l'objet `settings` d'un backend et dans tout argument de ligne de commande (`--settings`
compris) — parce que c'est la seule porte qu'un agent pourrait pousser.

---

## Pourquoi pas un courtier appelable

La forme demandée à l'origine — socket Unix 0600 + helper `aziz auth-helper` — a la faiblesse que
l'[ADR-0014](0014-host-socket-two-tokens.md) avait déjà nommée pour le socket hôte : **le helper
tourne sous le même UID que le modèle**, Node n'expose ni `getpeereid` ni `SO_PEERCRED`, et même
s'il les exposait, `claude` et le modèle ont le même UID — un contrôle d'UID autoriserait les deux.
Une généalogie par PID/PPID est contournable : le modèle s'exécute **déjà** comme descendant de
`claude`.

> **Un helper appelable est un helper que le modèle appelle.**

Le descripteur retourne le problème : il n'y a **rien à appeler**. Le secret est remis une fois, à
la naissance du processus, dans un tuyau que le CLI vide avant que le modèle n'existe. Le
« courtier » est le code d'hôte qui possède déjà le coffre, et il n'expose aucune surface au modèle.

---

## Fail-closed, sans repli

Si le jeton ne peut pas être remis (coffre illisible, `EPIPE` parce que l'enfant est mort avant de
lire), l'enfant est **tué** et la session échoue. Il n'y a **aucun repli automatique** vers
`CLAUDE_CODE_OAUTH_TOKEN` — un repli serait exactement la faille, disponible sur demande.

L'enfant est tué plutôt que laissé tourner sans authentification, parce qu'un `claude` non
authentifié répond « Not logged in », ce qui se lit comme une erreur de configuration et appelle
précisément le mauvais correctif : remettre le secret dans l'environnement, à la main.

### Le garde-fou du contrat non documenté

Au démarrage, pour un agent qui s'authentifie par jeton de coffre, l'hôte lance un vrai `claude`
avec un `HOME` et un `CLAUDE_CONFIG_DIR` jetables — donc où le descripteur est la **seule**
authentification possible — et lui remet le vrai jeton. Si le CLI répond « Not logged in »,
**l'hôte refuse de démarrer** avec `claude.token_fd.unsupported` plutôt que de dégrader.

« Not logged in » est le **seul** refus : c'est la réponse exacte du témoin, donc la signature exacte
de « le descripteur a été ignoré ». Tout le reste — une vraie réponse, un `api_retry`, un 401, une
panne réseau — signifie que la credential a bien été lue (ou que la machine est hors ligne, ce qui
ne doit pas empêcher un hôte de démarrer). La sonde est tuée dès que la question est tranchée.

---

## Ce que cela ferme, et ce que cela ne ferme pas

**Fermé — définitivement, et c'est le seul point du dossier qui passe d'atténuation à fermeture :**
toute exfiltration par lecture de l'environnement. `env`, `printenv`, `declare -x`,
`node -e 'process.env'`, `os.environ`, `cat /proc/<pid>/environ`, `ps -E`, `docker inspect`, un dump
d'environnement dans le log d'un outil tiers, une variable recopiée par un script de build. Ce n'est
plus une question de motifs `deny` : **il n'y a rien à lire.**

**Non fermé, et il faut le dire :**

1. **Le tas du processus.** `claude` détient le jeton en mémoire, et le `Bash` du modèle tourne sous
   le même UID, en fils de ce processus. `lldb -p`, `gdb -p`, `/proc/<pid>/mem` restent
   théoriquement possibles. Coût très élevé, acte bruyant, et désormais refusé par nom
   (`debuggerDenyRules`) — mais un `deny` textuel n'est pas une fermeture. **La seule fermeture est
   un UID (ou un conteneur) par agent : phase 7.**
2. **Le fichier `hosts.yml`.** Le `deny` sur `state/**` est textuel :
   `cd "$GH_CONFIG_DIR" && cat hosts.yml` ne nomme pas le chemin et passe. Même classe que H8,
   assumée.
3. **L'usage.** Le modèle ne peut plus emporter l'abonnement, mais il peut toujours le consommer
   dans la session en cours. C'est la fonction du produit ; le plafond est budgétaire
   (`--max-budget-usd`), pas cryptographique.

Ce que le mécanisme ne donne **pas** non plus : un jeton court. Le jeton en coffre vient de
`claude setup-token` (un an), et le binaire dit lui-même de ce chemin qu'il « n'a pas de jeton de
rafraîchissement ». Aucune API ne permet à un tiers de frapper un jeton d'abonnement à durée de vie
courte. Toute promesse de « TTL 5 minutes » côté Claude serait fausse.

---

## Conséquences

- **Rotation sans redéploiement.** Le jeton n'étant plus figé dans un `env` de conteneur, une
  rotation (`claude setup-token` puis `aziz connect claude`) prend effet **au tour suivant**.
- **Deux assertions de tests inversées, sciemment** (décision D5 du plan). Elles affirmaient que le
  jeton **est** dans l'environnement : elles documentaient la faille comme un contrat. Elles sont
  retournées, pas supprimées.
- **`session.secrets.injected` change de forme** : il comptait des NOMS de variables, il annonce
  maintenant des CANAUX (`claude:fd3`, `github:gh_config_dir`). Un journal qui imprimerait encore
  ces noms décrirait un spawn qui n'a plus lieu.
- **Les `deny` de `secretEnvDenyRules()` sont conservés** alors qu'ils ne protègent plus rien de
  présent. Ils ne sont plus la défense : ils sont ce qui rend une **tentative** visible dans le
  journal au lieu de silencieuse, et ce qui tient encore si un changement futur remettait un secret
  dans le bloc. Les retirer échangerait un signal d'audit contre rien.
- **`gh` devient dépendant d'un fichier bien formé.** Le format écrit est celui que `gh` lit
  réellement, vérifié contre le vrai binaire 2.92.0 (`gh api user` et `gh pr list` répondent avec
  `env -i`, donc sans aucune variable GitHub).

### Écart assumé avec la lettre du plan

Le plan nommait `gh auth login --with-token`. Le fichier est écrit directement, pour deux raisons
mesurées : cette commande **valide le jeton en ligne** (`HTTP 401: Bad credentials`), ce qui
transformerait chaque tour en aller-retour réseau et échouerait sur une panne GitHub passagère pour
une credential que le tour n'utilisera peut-être jamais ; et elle ferait de `gh` une dépendance du
processus hôte, ce qu'il n'a jamais été. Le résultat sur disque est le même.

---

## Alternatives écartées

| Option                                   | Pourquoi non                                                                                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKeyHelper` interrogeant un courtier  | Chemin **clé API**, mesuré (`"apiKeySource":"apiKeyHelper"`, « 401 API key is invalid »). Viole la directive absolue.                                                        |
| Socket courtier + helper appelable       | Même UID, pas de `getpeereid`, généalogie contournable. Un helper appelable est un helper que le modèle appelle (ADR-0014).                                                  |
| Enveloppe `gh` interrogeant le courtier  | Réintroduit le helper appelable, avec en plus une CLI tierce à filtrer (`gh auth token`, `gh api`, `gh alias`). Surface plus grande pour un gain marginal.                   |
| `HOME` isolé + `.credentials.json` 0600  | Lisible par le modèle pendant toute la fenêtre utile, et le CLI **relit** ce fichier pour rafraîchir. Sur macOS le login part au trousseau : deux comportements à maintenir. |
| Supprimer `gh` (tout par MCP)            | Ferme tout, **usage compris** — c'est la cible à moyen terme. Coût fonctionnel élevé et non chiffré : il faut porter les usages réels de `gh` en outils.                     |
| Statu quo GitHub (`GH_TOKEN` dans l'env) | Garder une variable secrète dans l'env annule la propriété qu'on vient d'acheter : « il n'y a rien à lire » redevient faux.                                                  |

---

## Références

- `packages/agent-host/src/token-broker.ts` — le descripteur, la remise, le test de fumée.
- `packages/agent-host/src/claude-cli-backend.ts` — `isForbiddenChildEnv`, `stdio` à quatre entrées.
- `packages/agent-host/src/github-identity.ts` — `writeGhCredential` / `clearGhCredential`.
- `packages/agent-host/src/claude-settings.ts` — `FORBIDDEN_SETTING_KEYS`, `debuggerDenyRules`.
- `packages/agent-host/src/token-broker.test.ts` — un vrai enfant lit fd 3 et dumpe son propre `env`.
- `packages/agent-host/src/token-fd-e2e.test.ts` — lot D : le modèle exécute vraiment `env`.
- [`docs/plans/token-broker.md`](../plans/token-broker.md) — le plan, les mesures, les décisions D1-D5.
- [ADR-0014](0014-host-socket-two-tokens.md) — pourquoi `getpeereid` ne sert à rien ici.
