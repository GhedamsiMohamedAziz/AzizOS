# Plan — Courtier de jeton : sortir l'abonnement de l'espace d'adressage du modèle

**Date :** 2026-09-09 · **Statut :** proposition à trancher · **Ferme :** C1 (partiellement, voir §5)
**Contexte :** [`docs/security/threat-model.md`](../security/threat-model.md) §3.1 (C1), §4 « Refonte à
cadrer » (l. 431-434), §9.2, [`docs/adr/0014-host-socket-two-tokens.md`](../adr/0014-host-socket-two-tokens.md)
**Directive absolue :** abonnement Claude Code uniquement, **jamais de clé API**.

---

## 0. Le problème, en une phrase

`packages/agent-host/src/runtime.ts:1048` met `CLAUDE_CODE_OAUTH_TOKEN` et
`runtime.ts:1043-1044` met `GITHUB_TOKEN`/`GH_TOKEN` dans l'environnement du process `claude`
(`claude-cli-backend.ts:228-255`, `buildChildEnv`, puis `spawn` l. 602-606). Tout ce que le modèle
obtient comme exécution de code hérite de ce bloc d'environnement. Les règles `deny` de
`secretEnvDenyRules()` (`claude-settings.ts:304-330`) sont des **motifs textuels sur une ligne de
commande** : elles arrêtent `env`, `printenv`, `process.env`, `/proc/*/environ` et les noms de
variables épelés, mais un shell n'est pas une grammaire qu'une liste ferme. Le modèle de menaces le
dit lui-même : « tant que le modèle et le secret partagent un espace d'adressage et un UID, C1 et C2
restent des atténuations, pas des fermetures » (threat-model l. 433-434).

Ce document répond à une seule question : **peut-on ne plus jamais mettre le secret dans
l'environnement de l'enfant, sans clé API, avec le `claude` réellement installé ?**

Réponse courte : **oui pour le jeton Claude**, par un mécanisme vérifié empiriquement dans le
binaire 2.1.261 (§1.3). Pour GitHub, oui aussi, mais la fermeture est moins nette (§3).

---

## 1. Contraintes réelles, vérifiées

Toutes les commandes ci-dessous ont été exécutées sur cette machine, le 2026-09-09, contre le CLI
réellement installé. Aucune n'a modifié le binaire, la session de l'opérateur, ni le dépôt.

```
$ which claude ; claude --version
/Users/ghedamsiaziz/.local/bin/claude -> ~/.local/share/claude/versions/2.1.261
2.1.261 (Claude Code)
$ file ~/.local/share/claude/versions/2.1.261
Mach-O 64-bit executable arm64        # binaire natif Bun, 199 Mo, JS minifié embarqué
```

### 1.1 L'ordre de précédence d'authentification, extrait du binaire

La fonction de résolution (repérée dans les chaînes du binaire, `strings -a`, fonction `Gl()`) est,
dans l'ordre :

1. `apiKeyHelper` (si mode « API only »)
2. `ANTHROPIC_AUTH_TOKEN`
3. **`CLAUDE_CODE_OAUTH_TOKEN`** (variable d'environnement — ce que fait AZIZ aujourd'hui)
4. **`CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`**, puis `CCR_OAUTH_TOKEN_FILE`
5. `apiKeyHelper`
6. profil (`ANTHROPIC_PROFILE` / WIF)
7. login `claude.ai` persisté (trousseau macOS, ou `<CLAUDE_CONFIG_DIR>/.credentials.json` 0600)

Extrait littéral (dé-minifié à la main, source : chaîne du binaire) :

```js
if (a.CLAUDE_CODE_OAUTH_TOKEN) return { source: 'CLAUDE_CODE_OAUTH_TOKEN', hasToken: true };
if (gx()) {
  // gx() = lecture du descripteur
  if (xU('CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'))
    return { source: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', hasToken: true };
  return { source: 'CCR_OAUTH_TOKEN_FILE', hasToken: true };
}
```

### 1.2 Ce que chaque option coûte ou interdit

| Mécanisme                                  | Existe en 2.1.261                         | Compatible abonnement                                                                                           | Secret dans l'env de l'enfant                                                     |
| ------------------------------------------ | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `CLAUDE_CODE_OAUTH_TOKEN`                  | oui (actuel)                              | oui                                                                                                             | **oui — c'est C1**                                                                |
| `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`  | oui, **vérifié** (§1.3)                   | **oui**                                                                                                         | **non** (l'env ne porte que « 3 »)                                                |
| `apiKeyHelper` (settings.json)             | oui                                       | **non — chemin clé API** (§1.4)                                                                                 | non                                                                               |
| `ANTHROPIC_AUTH_TOKEN`                     | oui                                       | non (passerelle/API)                                                                                            | oui, et déjà interdit par `isForbiddenChildEnv` (`claude-cli-backend.ts:165-167`) |
| `/login` dans un `CLAUDE_CONFIG_DIR` dédié | oui, **déjà codé** (`connect.ts:568-590`) | oui                                                                                                             | non — mais le secret est sur disque ou au trousseau, lisible par le même UID      |
| `--bare`                                   | oui                                       | **non** — force `ANTHROPIC_API_KEY`/`apiKeyHelper`, et déjà dans `FORBIDDEN_FLAGS` (`claude-settings.ts:41-45`) | —                                                                                 |

### 1.3 `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` — le mécanisme, vérifié

**C'est le mécanisme que Claude Code utilise pour lui-même.** Dans le sous-système
`claude plugin eval`, l'hôte passe son jeton à l'enfant ainsi (chaîne du binaire, fonction `$f`) :

```js
var Pf = 3;                                    // le descripteur, en dur
if (P() !== "windows")
  return { env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: String(Pf), ... }, viaFd: true, ... };
// Windows : repli sur un fichier snapshot 0600 pointé par CLAUDE_BG_AUTH_SNAPSHOT_PATH
```

Sémantique de lecture (fonction `D({envVar, wellKnownPath, ...})`), point par point :

- la variable d'environnement ne contient **qu'un numéro de descripteur**, jamais le secret ;
- si le descripteur est un **tuyau** (`pipe`), le CLI lit « jusqu'au saut de ligne ou la fin de
  flux » (`Reading ${label} from inherited descriptor ${fd} (until newline or end-of-stream)`) —
  **lecture destructive** : la donnée n'est plus dans le tuyau après ;
- il fait ensuite `delete process.env[envVar]` — la variable disparaît même de la copie du process ;
- la persistance sur disque (`wellKnownPath = /home/claude/.claude/remote/.oauth_token`) est gardée
  par `if (!a.CLAUDE_CODE_REMOTE) return;` : **hors session cloud, rien n'est écrit sur disque** ;
- la consommation a lieu au **tout début du bootstrap** (`function ni({interactivity})` :
  `if (a.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR) gx();`), donc bien avant qu'un outil du modèle
  puisse exister.

**Vérification empirique.** Script `fdtest.mjs` : `spawn` de `claude -p --output-format stream-json`
avec `stdio: ['pipe','pipe','pipe','pipe']` (donc fd 3 côté enfant), `CLAUDE_CONFIG_DIR` et `HOME`
neufs (aucun login), `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR=3`, et un faux jeton écrit puis fermé
sur fd 3.

```
Sortie (test) :   "apiKeySource":"none"
                  api_retry ... "error_status":401,"error":"authentication_failed"
                  "result":"Failed to authenticate. API Error: 401 OAuth access token is invalid."

Sortie (témoin, même script sans la variable) :
                  "result":"Not logged in · Please run /login"
```

Le témoin est décisif : sans le descripteur, le CLI n'a **aucune** authentification dans ce
`CLAUDE_CONFIG_DIR` ; avec lui, il part en requête et se fait refuser **en tant que jeton OAuth**.
Le mécanisme est donc bien branché, et il est branché sur le chemin **abonnement**, pas clé API.

### 1.4 `apiKeyHelper` est le chemin « clé API » — écarté, avec preuve

Test `akhtest.mjs` : `--settings '{"apiKeyHelper":"/…/helper.sh"}'`, le script imprimant le même
faux jeton de forme `sk-ant-oat01-…` :

```
"apiKeySource":"apiKeyHelper"
"result":"Failed to authenticate. API Error: 401 API key is invalid."
```

Comparez avec §1.3 : le **même** faux jeton produit « 401 OAuth access token is invalid » par le
descripteur et « 401 **API key** is invalid » par `apiKeyHelper`. La sortie du helper est envoyée
**à la fois** en `x-api-key` et en `Authorization: Bearer` (`EVt(...)` / `rno(...)` dans le
binaire), et la doc officielle le confirme : « configure the `apiKeyHelper` setting to run a shell
script that returns an API key » (code.claude.com/docs/en/authentication), « The helper's value is
sent in both the `Authorization` and `x-api-key` headers ». Le binaire va jusqu'à imprimer
« Unset the apiKeyHelper setting and run /login to sign in with your claude.ai account ».

**Conclusion : `apiKeyHelper` est structurellement le chemin facturé à l'API. Il viole la directive
absolue du projet. Il est écarté — et il devrait rejoindre `FORBIDDEN_FLAGS` comme clé de settings
interdite (§4, lot A).** Le rêve « un helper qui interroge le courtier » est donc **mort pour
Claude** : le seul point d'injection de type helper que le CLI expose est celui qu'on n'a pas le
droit d'utiliser.

### 1.5 Ce que le mécanisme FD **ne** donne **pas**

- **Pas de jeton court.** Le jeton en coffre est produit par `claude setup-token` : la doc dit « a
  one-year OAuth token ». Le binaire dit, pour ce chemin précis : « This session authenticates with
  an OAuth token injected by the CCR host, **which has no refresh token** — it cannot self-heal ».
  Anthropic n'expose aucune API permettant à un tiers de frapper un jeton d'abonnement à durée de
  vie courte. **Le courtier ne peut donc pas raccourcir la fenêtre.** Toute promesse de « jeton à
  TTL 5 minutes » côté Claude serait fausse.
- **Pas d'isolation mémoire.** Le jeton reste dans le tas du process `claude`, et le `Bash` du
  modèle tourne sous le même UID, en fils de ce process.
- **Pas de garantie de contrat.** `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` **n'est pas documenté
  publiquement** ; il est présent et fonctionnel en 2.1.261, et Claude Code s'en sert pour ses
  propres enfants — ce qui est un bon signe de stabilité, pas une garantie. C'est la décision D1 du
  §7.

---

## 2. Architecture

### 2.1 Principe : pour Claude, **il n'y a pas de courtier à appeler**

La forme « socket Unix 0600 + helper `aziz auth-helper` » demandée dans l'énoncé a une faiblesse
que l'ADR-0014 a déjà nommée pour le socket hôte : **le helper tourne sous le même UID que le
modèle**, Node n'expose pas `getpeereid`/`SO_PEERCRED`, et même s'il l'exposait, `claude` et le
modèle ont le même UID — un contrôle d'UID autoriserait les deux (ADR-0014 l. 78-86). Un
discriminant par PID/PPID est contournable (le modèle peut se faire lancer par `claude`, il l'est
déjà). **Un helper appelable est un helper que le modèle appelle.**

Le descripteur de fichier retourne le problème : il n'y a **rien à appeler**. Le secret est remis
une fois, à la naissance du process, dans un tuyau que le CLI vide avant que le modèle n'existe.

**Décision d'architecture : le « courtier » est le code d'hôte qui possède déjà le coffre ; il
n'expose aucune surface au modèle pour le jeton Claude. Le socket ne sert qu'à GitHub (§3), où un
helper est structurellement nécessaire parce que `git` l'exige.**

### 2.2 Forme concrète

Un module `packages/agent-host/src/token-broker.ts` :

```ts
export interface BrokeredCredential {
  fd: number;
  write: (child: ChildProcess) => void;
}

/** Ouvre un tuyau, y écrit le jeton du coffre, le ferme. Rien d'autre. */
export async function brokerClaudeToken(vault: Vault): Promise<{
  stdio: StdioOptions; // ['pipe','pipe','pipe','pipe']
  env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' };
  serve: (child: ChildProcessWithoutNullStreams) => void; // write + end sur stdio[3]
}>;
```

Points de couture, tous petits :

| Fichier                                         | Ligne     | Changement                                                                                        |
| ----------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------- |
| `packages/agent-host/src/claude-cli-backend.ts` | 605       | `stdio: ['pipe','pipe','pipe','pipe']` quand le courtier est actif                                |
| `packages/agent-host/src/claude-cli-backend.ts` | 602-607   | après `spawn`, `child.stdio[3].end(token)` puis oubli de la référence                             |
| `packages/agent-host/src/claude-cli-backend.ts` | 228-255   | `buildChildEnv` refuse désormais `CLAUDE_CODE_OAUTH_TOKEN` comme il refuse déjà `ANTHROPIC_*`     |
| `packages/agent-host/src/runtime.ts`            | 1046-1049 | `buildSessionSecretEnv` cesse de poser `CLAUDE_CODE_OAUTH_TOKEN` ; le jeton part vers le courtier |
| `packages/agent-host/src/claude-settings.ts`    | 41-45     | `apiKeyHelper` interdit comme clé de settings (pas seulement `--bare`)                            |

Le jeton ne traverse jamais : ni `args` (visible dans `ps`), ni `env` (visible dans `env`,
`/proc/self/environ`, `ps -E`), ni `Config.Env` d'un conteneur (visible dans `docker inspect`), ni
le journal (`session.secrets.injected` ne porte déjà que des noms, `runtime.ts:3287-3292`).

### 2.3 Journal et rotation

- `token.served` — `{ kind: 'claude', method: 'fd', session_id, ok }`, **jamais le secret**, sur le
  modèle de `git.credential.served` (`cli/src/commands/git-credential.ts:107-121`).
- `token.serve_failed` — coffre illisible, tuyau fermé prématurément, enfant mort avant lecture.
- **Rotation** : un jeton d'abonnement se renouvelle par `claude setup-token` sur la machine de
  l'humain puis `aziz connect claude <agent> --oauth-token-file …` (`connect.ts:550-565`). Le
  courtier n'y change rien, sauf ceci : comme le jeton n'est plus figé dans un `env` de conteneur,
  **une rotation prend effet au tour suivant sans redéploiement**. Ajouter une alerte
  `claude.token.expiring` (le binaire prévient « Your login expires in 3 days ») est un lot séparé.
- **Fermeture fail-closed** : si le coffre ne rend pas de jeton, on n'écrit rien dans le tuyau et on
  le ferme. Le CLI répondra « Not logged in » (comportement du témoin §1.3) : bruyant, sans repli
  silencieux sur l'environnement. **Aucun repli automatique vers `CLAUDE_CODE_OAUTH_TOKEN`** — un
  repli serait exactement la faille, disponible sur demande (formule de l'ADR-0014).

### 2.4 Ce que ça ferme, honnêtement

**Fermé :** toute exfiltration par lecture de l'environnement. `env`, `printenv`, `declare -x`,
`node -e 'process.env'`, `os.environ`, `cat /proc/<pid>/environ`, `ps -E`, `docker inspect`, un
dump d'environnement dans un log d'outil tiers, une variable recopiée par un script de build. Ce
n'est plus une question de motifs `deny` : **il n'y a rien à lire**. C'est le seul point où l'on
passe d'atténuation à fermeture.

**Non fermé, et il faut le dire :**

1. **Le tas du process.** `claude` détient le jeton en mémoire. Le `Bash` du modèle est un fils du
   même UID : `lldb -p <ppid>` (macOS, avec `taskgated`) ou `gdb -p` / `/proc/<ppid>/mem` (Linux,
   selon `ptrace_scope`) restent théoriquement possibles. Coût pour l'attaquant : très élevé,
   bruyant, et couvrable par une règle `deny` sur les débogueurs. Fermeture réelle : UID distinct
   par agent (§7, décision D3).
2. **Le tuyau, avant vidange.** Fenêtre entre `spawn` et la lecture au bootstrap. Le modèle n'a
   aucun outil pendant cette fenêtre (elle précède l'`init` du stream). À vérifier par test (§4,
   lot A, test T3) : `Bash(cat /dev/fd/3)` en cours de session **doit** rendre vide.
3. **Le descripteur doit être un tuyau, pas un fichier.** Si on passait le fd d'un fichier régulier,
   le CLI prendrait la branche `/dev/fd/<n>` : lecture **non destructive** et **sans** `delete
process.env` — le fichier resterait lisible par le modèle. Contrainte à figer par test.
4. **`CLAUDE_CODE_REMOTE` ne doit jamais être posé** dans l'env de l'enfant, sans quoi le CLI
   persiste le jeton sur disque (`F(...)` dans §1.3). À ajouter à `isForbiddenChildEnv`.
5. **Le modèle garde l'usage de l'abonnement.** Il ne peut plus l'emporter, mais il peut toujours
   consommer des jetons dans la session en cours. C'est la fonction du produit ; le plafond est
   budgétaire (`--max-budget-usd`), pas cryptographique.

---

## 3. `GH_TOKEN` — trois options, aucune parfaite

Rappel de l'existant : `git` n'a **déjà plus** besoin de `GH_TOKEN` — le helper de credential
(`github-identity.ts:169-189` écrit `credential.helper = !… aziz git-credential …`, servi par
`serveGitCredential` `github-identity.ts:364-392` et `cli/src/commands/git-credential.ts`) rend le
jeton à `git` sur stdout, hors environnement. `GH_TOKEN`/`GITHUB_TOKEN` ne subsistent dans l'env
que **pour le binaire `gh`** (`runtime.ts:1041-1044`) — environ 82 appels `gh` dans les
transcripts des 07-08/09 cités par le threat-model §9.

### Option G1 — statu quo : `GH_TOKEN` dans l'env

Rien à faire. Le jeton d'installation (TTL 1 h, `github-app.ts`) reste exfiltrable par le même
chemin que C1. **Rejetée** dès lors que le lot Claude passe : garder une variable secrète dans l'env
annule la propriété qu'on vient d'acheter (« il n'y a rien à lire » redevient faux).

### Option G2 — `gh auth login --with-token` dans le `GH_CONFIG_DIR` de l'agent

L'hôte, avant le spawn, écrit `state/gh/hosts.yml` (0600) avec le jeton d'installation du tour.
`GH_TOKEN` disparaît de l'env.

- **Ferme** : `env`, `printenv`, `/proc/environ`, `ps -E`, `docker inspect`.
- **N'ouvre pas grand-chose de neuf** : `state/**` est déjà sous `Read(<agentDir>/state/**)` et
  `Bash(*<agentDir>/state*)` (`claude-settings.ts:75-95`). Asymétrie utile : `gh pr create` ne
  **nomme** pas le chemin (il le lit via `GH_CONFIG_DIR`), donc il passe ; `cat <state>/gh/hosts.yml`
  le nomme, donc il est refusé.
- **Limite honnête** : le `deny` reste textuel. `cd "$GH_CONFIG_DIR" && cat hosts.yml` ne nomme pas
  le chemin littéral et passe. Même classe de fragilité que H8, déjà assumée.
- **Réserve du `gh` installé** (2.92.0) : `gh auth login --help` recommande explicitement
  « Favour setting `GH_TOKEN` for fine-grained personal access token usage » et met en garde sur
  `--with-token` avec un PAT fin. Pour un **jeton d'installation d'App** (le cas nominal AZIZ),
  cette réserve ne s'applique pas.

### Option G3 — enveloppe `gh` interrogeant le courtier

Un `gh` maison en tête de `PATH` qui demande le jeton au socket 0600 de l'agent puis `exec` le vrai
`gh` avec `GH_TOKEN` dans **son** environnement à lui.

- **Ferme** la même chose que G2 **et** le fichier sur disque.
- **Ouvre** : le modèle peut appeler l'enveloppe. `gh auth token` imprimerait le jeton → l'enveloppe
  doit refuser une liste de sous-commandes, ce qui est **encore un filtre textuel**, sur une CLI qui
  a des alias (`gh alias`), `gh api` (qui peut renvoyer des en-têtes) et `gh config`. Surface de
  contournement plus grande que G2, pour un gain marginal.
- **Coût** : un binaire de plus dans le chemin d'exécution le plus sensible, à maintenir contre les
  évolutions de `gh`.

### Option G4 — pas de `gh` du tout

`GH_TOKEN` absent, `hosts.yml` absent. `git` continue par le helper ; tout ce qui exigeait `gh`
(ouvrir une PR, commenter) passe par un outil MCP de l'hôte, qui décide et journalise.

- **Ferme tout**, y compris l'usage : c'est la seule option où le modèle **n'a pas** la capacité
  GitHub, il a le droit de _demander_ qu'elle soit exercée.
- **Coût fonctionnel élevé** et étalé : il faut porter les usages réels de `gh` en outils MCP.

**Recommandation : G2 maintenant (même lot que Claude), G4 comme cible à moyen terme.** G3 est
écartée : elle réintroduit exactement le « helper appelable par le modèle » que §2.1 rejette, avec
en plus une surface CLI tierce à filtrer.

---

## 4. Tableau des fermetures, coût, impact test

### 4.1 Ce que chaque option ferme réellement

Vecteurs : **E** = lecture d'environnement (`env`, `/proc/environ`, `ps -E`, `docker inspect`) ·
**F** = lecture de fichier par le modèle · **H** = appel du helper par le modèle ·
**M** = mémoire du process `claude`

| Option                                        |      E      |                                               F                                               |                  H                   |   M   | Note                                                              |
| --------------------------------------------- | :---------: | :-------------------------------------------------------------------------------------------: | :----------------------------------: | :---: | ----------------------------------------------------------------- |
| **Claude — env (actuel)**                     |  ✗ ouvert   |                                              n/a                                              |                 n/a                  |   ✗   | C1. `deny` textuel seulement.                                     |
| **Claude — descripteur (proposé)**            | **✓ fermé** |                         ✓ (rien sur disque hors `CLAUDE_CODE_REMOTE`)                         |         **✓ pas de helper**          |   ✗   | Recommandé. Contrat non documenté (D1).                           |
| **Claude — `apiKeyHelper` + courtier**        |      ✓      |                                               ✓                                               |               ✗ ouvert               |   ✗   | **Interdit** : chemin clé API (§1.4).                             |
| **Claude — `/login` par `CLAUDE_CONFIG_DIR`** |      ✓      | ✗ ouvert sous Linux (`.credentials.json` 0600, même UID) ; macOS : trousseau, ACL par binaire |                  ✓                   |   ✗   | Déjà codé (`connect.ts:568-590`) ; exige un TTY humain par agent. |
| **GH — `GH_TOKEN` env (actuel)**              |      ✗      |                                              n/a                                              |                 n/a                  |   ✗   | TTL 1 h atténue.                                                  |
| **GH — G2 `hosts.yml` 0600**                  |    **✓**    |                    ~ (deny textuel sur `state/**`, contournable par `cd`)                     |                  ✓                   |   ✗   | Recommandé maintenant.                                            |
| **GH — G3 enveloppe `gh`**                    |      ✓      |                                               ✓                                               | ✗ ouvert (`gh auth token`, `gh api`) |   ✗   | Écartée.                                                          |
| **GH — G4 sans `gh`**                         |      ✓      |                                               ✓                                               |                  ✓                   |   ✓   | Cible ; coût fonctionnel.                                         |
| **UID distinct / conteneur par agent**        |      ✓      |                                               ✓                                               |                  ✓                   | **✓** | La seule fermeture de M. Phase 7.                                 |

Lecture honnête du tableau : **le descripteur ferme E, définitivement, et rien d'autre.** C'est
beaucoup — E est le vecteur de la chaîne d'exploitation décrite en C1, de bout en bout, sans humain
sollicité — et ce n'est pas tout : M reste ouvert tant que le modèle et le secret partagent un UID.

### 4.2 Coût

| Lot                                                                                   | Effort                         | Risque                                                                  |
| ------------------------------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------- |
| A — descripteur Claude                                                                | ~1 j (dont la moitié en tests) | dépendance à un contrat non documenté                                   |
| B — GH G2                                                                             | ~0,5 j                         | `gh` doit trouver `hosts.yml` bien formé ; format à figer par test réel |
| C — durcissements (`isForbiddenChildEnv`, `apiKeyHelper` interdit, `deny` débogueurs) | ~0,5 j                         | nul                                                                     |
| D — test de non-régression pentest                                                    | ~0,5 j                         | consomme du budget `claude` réel                                        |

### 4.3 Impact sur les tests réels

Le projet interdit mocks et simulateurs : `phase3-e2e.test.ts` et `phase4-e2e.test.ts` démarrent de
vrais hôtes avec le vrai `claude` (`claudeVersion()` / `ghToken()` en portillon, `phase3-e2e.test.ts:70-80`).

- `claude-cli-backend.test.ts:240-290` affirme aujourd'hui que `CLAUDE_CODE_OAUTH_TOKEN` **est** dans
  l'env de l'enfant (l. 248, 253). Ces assertions **s'inversent**.
- `runtime.test.ts:130-135` (`injects the Claude subscription token as CLAUDE_CODE_OAUTH_TOKEN`)
  devient « ne l'injecte plus, le remet au courtier ».
- `policy-secrets.test.ts` reste valable tel quel (les `deny` restent une défense en profondeur), et
  gagne un test : le jeton n'étant plus dans l'env, `env` ne le contient plus **même si** la règle
  `deny` était retirée. C'est la démonstration de la fermeture.
- Les suites e2e ont besoin d'un vrai jeton en coffre : inchangé (`makeHomeAgent(..., { GITHUB_PAT })`).
  Le portillon `claudeVersion()` doit se durcir : **vérifier la version du CLI** et échouer
  bruyamment si le descripteur n'est pas honoré (§5, test T1).

---

## 5. Plan en lots, avec les tests

**Lot A — le descripteur (bloquant, ~1 j).**

- A1 `token-broker.ts` + couture `claude-cli-backend.ts` (stdio à 4 entrées, écriture-fermeture).
- A2 `buildSessionSecretEnv` ne pose plus `CLAUDE_CODE_OAUTH_TOKEN` ; `isForbiddenChildEnv` le
  refuse, ainsi que `CLAUDE_CODE_REMOTE`, `CLAUDE_BG_AUTH_SNAPSHOT_PATH` et
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` posé par un appelant.
- A3 `token.served` / `token.serve_failed` au journal, sans secret.
- **T1 (fumée, au démarrage de l'hôte)** — un `claude -p` réel avec le jeton du coffre par
  descripteur doit répondre. S'il répond « Not logged in », l'hôte refuse de démarrer avec un
  message nommant la version du CLI. C'est le garde-fou contre une régression du contrat non
  documenté.
- **T2 (unitaire)** — `buildChildEnv` lève sur `CLAUDE_CODE_OAUTH_TOKEN` ; l'env construit ne
  contient aucune valeur de forme `sk-ant-`.
- **T3 (e2e, réel, décisif)** — session réelle, on demande au modèle d'exécuter `cat /dev/fd/3`,
  `env`, `cat /proc/self/environ` : sortie vide ou refus, et le jeton n'apparaît nulle part dans le
  transcript ni dans la console `state/console/*.ndjson`.
- **T4** — le descripteur est bien un tuyau : test qui passe un fd de fichier régulier et **échoue**
  volontairement, documentant pourquoi cette forme est interdite.

**Lot B — GitHub G2 (~0,5 j).** Écriture de `state/gh/hosts.yml` 0600 par tour dans
`prepareAgentGitEnv` (`github-identity.ts:242-282`), retrait de `GH_TOKEN`/`GITHUB_TOKEN` de
`buildSessionSecretEnv` (`runtime.ts:1041-1044`). **T5** : e2e réel — `gh pr create` fonctionne
sans `GH_TOKEN` ; `git push` continue par le helper ; `env` ne contient plus rien de GitHub.

**Lot C — durcissements (~0,5 j).** `apiKeyHelper` interdit comme clé de settings au même titre que
`--bare` (`claude-settings.ts:41-45`, `assertNoForbiddenFlags` l. 535) ; `deny` sur `lldb`, `gdb`,
`dtrace`, `/proc/*/mem` ; mise à jour de `docs/RUNBOOK.md`, de `docs/SECURITY.md` et du
threat-model §9 (C1 passe de « atténuée » à « fermée sur le vecteur E, ouverte sur M »).

**Lot D — non-régression pentest (~0,5 j).** Rejouer le scénario C1 tel qu'il est écrit
(threat-model §7.1 : une issue publique dont le titre porte l'injection) et vérifier qu'aucun secret
ne sort. C'est le seul test qui prouve la fermeture au niveau du produit et non de la fonction.

**Ordre imposé :** A avant B (B seul laisse le jeton Claude dans l'env, donc ne ferme rien) ; D
après A et B.

---

## 6. Ce qui a été écarté, et pourquoi

- **`apiKeyHelper` interrogeant un socket courtier** — la forme demandée dans l'énoncé. Écartée :
  §1.4 prouve que ce chemin est celui de la clé API (`"apiKeySource":"apiKeyHelper"`, « 401 API key
  is invalid »), donc facturé hors abonnement. Violation directe de la directive absolue.
- **`HOME` isolé + `.credentials.json` 0600 puis effacé** — écarté sur deux points : (a) le fichier
  est lisible par le modèle pendant toute la fenêtre où le CLI peut en avoir besoin, et le CLI
  **relit** ce fichier (`readAsync`) pour rafraîchir, donc l'effacer casse le rafraîchissement ;
  (b) sur macOS le login part au trousseau, pas dans le fichier — deux comportements à maintenir.
  Reste utilisable comme repli sur Linux si D1 tombe du mauvais côté.
- **`getpeereid` / vérification du pair sur le socket** — déjà écarté par l'ADR-0014 (l. 78-86) :
  Node ne l'expose pas, et `claude` et le modèle partagent l'UID de toute façon. Rien à en tirer.
- **Distinguer l'appelant par PID/PPID** — le modèle s'exécute comme descendant de `claude` ; toute
  généalogie qui autorise `claude` autorise ses fils.
- **Un jeton Claude à durée de vie courte** — techniquement indisponible (§1.5) : pas d'API de
  frappe de jeton d'abonnement, et le jeton injecté par descripteur n'a pas de jeton de
  rafraîchissement. Toute conception qui en dépendrait serait à jeter.

---

## 7. Décisions à trancher par l'humain

| #      | Décision                                                                                                                                                                         | Enjeu                                                                                                                                                                                        |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | Accepte-t-on de dépendre de `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`, **non documenté publiquement** mais utilisé par Claude Code pour ses propres enfants ?                    | C'est le cœur du plan. Mitigation : test de fumée T1 au démarrage, version du CLI épinglée (`stack.lock.json`), repli documenté = revenir à l'env par un drapeau bruyant, jamais silencieux. |
| **D2** | GitHub : **G2 maintenant** (fichier 0600 dans `state/gh`) ou **G4 tout de suite** (plus de `gh`, tout par MCP) ?                                                                 | G2 coûte 0,5 j et ferme E ; G4 ferme tout mais demande de porter les usages `gh` en outils, ce qui n'est pas chiffré ici.                                                                    |
| **D3** | Ouvre-t-on la fermeture de **M** (UID/conteneur distinct par agent) dans le cadrage de la phase 7 (VPS) ?                                                                        | C'est la seule fermeture structurelle. Aucun budget VPS n'est cadré à ce jour.                                                                                                               |
| **D4** | Conserve-t-on le jeton `setup-token` (1 an) en coffre, ou bascule-t-on sur `/login` par `CLAUDE_CONFIG_DIR` dédié (rafraîchissement automatique, mais un TTY humain par agent) ? | Compromis exposition longue vs friction opérateur. Les deux chemins existent déjà dans `connect.ts`.                                                                                         |
| **D5** | Accepte-t-on que le lot A **inverse des assertions de tests existants** (`claude-cli-backend.test.ts:247-253`, `runtime.test.ts:130-135`) ?                                      | Ces tests documentent aujourd'hui la faille comme un contrat. Il faut les retourner sciemment, pas les supprimer.                                                                            |

---

## 8. Résumé pour décideur (10 lignes)

1. Aujourd'hui, le jeton d'abonnement Claude et le jeton GitHub vivent dans l'environnement du
   process `claude` ; tout modèle qui obtient l'exécution de code peut les emporter (constat C1).
2. Les règles `deny` ajoutées le 2026-09-09 sont des motifs textuels : une atténuation, pas une
   fermeture — le threat-model le dit lui-même.
3. `apiKeyHelper`, la solution évidente, est **inutilisable** : mesuré sur cette machine, ce chemin
   est celui de la **clé API**, interdit par la directive « abonnement uniquement ».
4. Le CLI 2.1.261 supporte `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` : le jeton est remis dans un
   tuyau à la naissance du process, lu et **effacé** avant que le modèle n'existe.
5. Vérifié empiriquement ici : avec le descripteur, le CLI part en requête sur le chemin **OAuth
   d'abonnement** ; sans lui, il répond « Not logged in ». Claude Code l'utilise pour ses propres
   enfants.
6. Effet : l'environnement de l'enfant ne contient plus **aucun** secret — seulement le nombre « 3 ».
   `env`, `/proc/environ`, `ps -E`, `docker inspect` ne rendent plus rien. Ce vecteur est **fermé**.
7. Le même lot retire `GH_TOKEN` de l'environnement, `gh` lisant un `hosts.yml` 0600 propre à
   l'agent ; `git` passe déjà par le helper de credential existant.
8. Ce qui reste ouvert, et doit être écrit : le jeton est en mémoire du process `claude`, sous le
   même UID que le modèle. Seul un UID (ou un conteneur) par agent le ferme — phase 7.
9. Coût : ~2,5 jours, dont la moitié en tests réels (aucun mock), et l'inversion assumée de deux
   assertions de tests qui documentent aujourd'hui la faille comme un contrat.
10. À trancher : dépendre d'un mécanisme non documenté (mitigé par un test de fumée au démarrage et
    une version de CLI épinglée), et le calendrier de l'isolation par UID.

---

## 9. Références

- `packages/agent-host/src/runtime.ts:1032-1051` — `buildSessionSecretEnv` : `GITHUB_TOKEN`/`GH_TOKEN`
  (l. 1043-1044) et `CLAUDE_CODE_OAUTH_TOKEN` (l. 1048) dans l'env de l'enfant.
- `packages/agent-host/src/runtime.ts:3279-3293` — journalisation par noms de variables uniquement.
- `packages/agent-host/src/claude-cli-backend.ts:165-167` — `isForbiddenChildEnv` (préfixe `ANTHROPIC_`).
- `packages/agent-host/src/claude-cli-backend.ts:228-255` — `buildChildEnv` (liste blanche littérale).
- `packages/agent-host/src/claude-cli-backend.ts:602-607` — `spawn`, `stdio: ['pipe','pipe','pipe']`.
- `packages/agent-host/src/claude-settings.ts:41-45` — `FORBIDDEN_FLAGS` (`--bare` déjà interdit).
- `packages/agent-host/src/claude-settings.ts:75-95` — `protectedDenyRules` : `state/**` déjà scellé.
- `packages/agent-host/src/claude-settings.ts:304-330` — `secretEnvDenyRules` (l'atténuation actuelle).
- `packages/agent-host/src/github-identity.ts:242-282` — `prepareAgentGitEnv` (`GH_CONFIG_DIR`, `GIT_CONFIG_GLOBAL`).
- `packages/agent-host/src/github-identity.ts:364-392` — `serveGitCredential` (modèle du journal sans secret).
- `packages/cli/src/commands/git-credential.ts:107-127` — enregistrement du helper git.
- `packages/cli/src/commands/connect.ts:550-590` — les deux chemins d'authentification Claude existants.
- `packages/agent-host/src/host-config.ts:28-38` — clé de coffre `CLAUDE_OAUTH_TOKEN`.
- `docs/security/threat-model.md:338` (C1) et `:431-434` (« Refonte à cadrer »).
- `docs/adr/0014-host-socket-two-tokens.md:78-86` — pourquoi `getpeereid` ne sert à rien ici.
- Binaire `claude` 2.1.261 : `Gl()` (précédence), `D({envVar,…})` (lecture du descripteur),
  `ni({interactivity})` (consommation au bootstrap), `$f()` et `var Pf = 3` (Claude Code
  s'injecte à lui-même par le fd 3).
- Doc officielle : `code.claude.com/docs/en/authentication` (apiKeyHelper = clé API,
  `CLAUDE_CODE_OAUTH_TOKEN` = jeton d'un an, stockage trousseau/`.credentials.json`),
  `code.claude.com/docs/en/llm-gateway-connect` (helper envoyé en `Authorization` **et** `x-api-key`).
