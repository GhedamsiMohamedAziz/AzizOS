# ADR-0014 — Deux jetons sur le socket hôte : modèle et opérateur

**Date :** 2026-09-09 · **Statut :** accepté · **Remplace :** rien
**Contexte de sécurité :** [`docs/security/threat-model.md`](../security/threat-model.md), constat **C2** (critique)

---

## Le problème

Le socket hôte (`state/host.sock`, 0600 dans un répertoire 0700) porte
**dix-sept** types de trames. Jusqu'ici, `dispatchLine` n'en vérifiait qu'une
chose : l'égalité d'un jeton unique, `state/host.token`.

Ce jeton est remis au processus enfant `claude` : `writeMcpConfig` l'écrit dans
l'environnement des trois serveurs MCP (`aziz`, `azizco`, `azizsk`), parce que
c'est ainsi que le modèle appelle `slack_reply`, `mail_send` ou
`memory_note`. Un agent capable d'exécuter du code — ce que la revue C1 a
montré être atteignable depuis le titre d'une issue GitHub — lit donc ce jeton,
puis parle **tout** le protocole :

- il résout ses propres demandes d'approbation (`approvals_resolve`), ce qui
  contourne d'un coup les trois couches de politique ;
- il débloque les étapes `approval` de workflows (`workflow_approval`) ;
- il se pose à lui-même des questions de workflow (`workflow_ask`) ;
- et il **signe la piste d'audit du nom qu'il choisit** : `by` était une chaîne
  libre, et `onApprovalsResolve` forçait `isAuthorized: true`.

La revue résume cela ainsi : « le jeton de session est une capacité unique ».

---

## La décision

**Le socket porte deux capacités distinctes, pas une.**

| Fichier                | Porteur                                                    | Trames autorisées                                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state/host.token`     | le processus `claude` (env des serveurs MCP)               | `approve`, `slack_reply`, `slack_react`, `slack_status`, `mail_send`, `memory_note`, `memory_recall`, `memory_forget`, `task_update`, `task_note`, `skill_acquire`, `account_request`, `workflow_reply` |
| `state/operator.token` | `aziz approvals`, le dashboard, `aziz watch` (superviseur) | `approvals_list`, `approvals_resolve`, `workflow_ask`, `workflow_approval`                                                                                                                              |

Les deux sont 32 octets de CSPRNG, écrits en 0600 dans le répertoire d'état
0700 de l'agent, régénérés à chaque démarrage et supprimés à l'arrêt.
**Rien n'écrit le jeton opérateur dans l'environnement de l'enfant** : il n'a
aucune variable d'environnement, et `writeMcpConfig` ne le voit jamais.

Une trame présentée sur la mauvaise moitié est refusée avec
`frame '<kind>' interdite sur ce jeton (<principal>)` et journalisée
`socket.forbidden` avec le type de trame et le principal fautif.

### Trois choix qui méritent d'être écrits

**1. Le contrôle de capacité passe AVANT le contrôle de forme.** Un modèle qui
sonde la moitié opérateur apprend seulement que c'est interdit, jamais si sa
trame était bien formée.

**2. `by` est un PRINCIPAL, plus une chaîne libre.** Le transport exige
`dashboard:<id>`, `cli:<uid>`, `slack:<Uxxx>` ou `system:<…>`. L'hôte ne peut
pas _vérifier_ cette identité — il ne lit pas `users.json`, et ce n'est pas son
rôle : le contrôle appartient à la surface qui a authentifié l'humain (le rôle
du dashboard, le compte local qui lance le CLI). Ce qu'il peut exiger, et
exige, c'est que seul un détenteur du jeton opérateur en affirme une, et que
l'affirmation nomme son canal. Le dashboard nomme désormais l'utilisateur qu'il
a authentifié (`dashboard:<user id>`) et non le compte système sous lequel
tourne le serveur.

**3. `isAuthorized` reste `true` dans `onApprovalsResolve` — et c'est
maintenant fondé.** La revue proposait de le dériver d'`allow_users` ; l'hôte
n'a pas cette information pour un opérateur de CLI ou de dashboard. Ce qui a
changé est plus fort qu'un booléen : la trame ne peut plus venir du modèle, et
son auteur est nommé par canal. Le clic Slack, lui, prend un chemin entièrement
différent (`handleApprovalClick`) où `allow_users` **est** consulté et où le
clic d'un agent pair est explicitement refusé.

---

## Ce qui a été écarté

**`getpeereid` / `SO_PEERCRED`.** La revue le suggérait. Node n'expose aucune
API pour les identifiants du pair d'un socket Unix, ni en core ni dans
`net.Socket`. Une dépendance native pour l'obtenir serait une dépendance
supplémentaire sur le chemin le plus sensible du produit — et surtout, **elle
n'apporterait rien ici** : le processus `claude` et l'opérateur tournent sous
le **même UID** par construction (c'est le constat 4 du modèle de menaces). Un
contrôle d'UID autoriserait les deux. C'est la séparation des jetons qui achète
la séparation ; le mode 0600 du socket dans un répertoire 0700 reste ce qui
garantit que le pair est bien cet UID-là. La limite est écrite en tête de
`host-server.ts` plutôt que passée sous silence.

**Un seul jeton avec une liste de trames autorisées transmise à la connexion.**
Cela déplace la décision chez le client, c'est-à-dire chez celui dont on se
méfie.

**Signer chaque trame.** Une signature demande une clé, donc le même problème
de garde de secret, pour une propriété (l'intégrité de la trame) que le socket
0600 local donne déjà.

---

## Migration

Un hôte antérieur à ce lot n'écrit **que** `host.token`. Les clients opérateur
lisent `operator.token` : son absence est rapportée comme
« hôte non initialisé », avec l'instruction de redéployer, et non comme une
erreur de protocole opaque. Il n'y a pas de repli sur l'ancien jeton — un repli
serait exactement la faille, disponible sur demande.

Concrètement : après la mise à jour, `aziz deploy --local <agent>` (ou le
redémarrage de l'hôte) suffit. Les jetons ne survivent pas à un arrêt, donc il
n'y a rien à révoquer.

`operator.token` rejoint `host.token` dans les artefacts de vivacité exclus des
sauvegardes.

---

## Conséquences

- Un agent qui obtient l'exécution de code n'obtient plus la gouvernance. Il
  garde ce qu'il avait déjà le droit de faire, et rien de plus.
- La piste d'audit nomme toujours un canal ; un `by` inventé est refusé par le
  transport avant d'atteindre la porte d'approbation.
- Le journal porte une trace positive de la tentative (`socket.forbidden`) :
  avant, un modèle qui s'auto-approuvait ne laissait qu'une approbation
  accordée, indiscernable d'une vraie.
- La refonte hors lots — sortir le jeton d'abonnement de l'espace d'adressage
  du modèle — reste la seule fermeture réelle de C1. Cette ADR ferme C2.
