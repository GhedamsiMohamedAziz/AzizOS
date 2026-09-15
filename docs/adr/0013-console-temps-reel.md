# ADR-0013 — Console temps réel de l'agent

Statut : accepté. Lot « Console temps réel ».

## Contexte

Le journal d'audit (`state/audit.ndjson`, ADR-0001) est append-only, chaîné et
signé, et il est conservé indéfiniment. C'est pourquoi il n'enregistre que des
_formes_ : `session.text` porte un `textLength` et pas un mot du texte,
`tool.call` porte le nom de l'outil et les _clés_ de son entrée, jamais une
valeur (voir la note de `approval-gate.ts` : le journal ne doit jamais devenir
un puits à secrets).

C'est le bon choix pour une pièce à conviction, et cela laisse une question
sans réponse — celle que l'exploitant pose pendant qu'un agent travaille :
**« qu'est-ce qu'il fait, là, maintenant ? »**. Jusqu'ici la seule réponse
était `tail -f ~/.aziz/agents/<nom>/state/host.log` depuis la machine hôte.

## Décision

### 1. Une console par session, à part du journal

La moitié lisible d'une session est écrite dans
`state/console/<sessionId>.ndjson` par `ClaudeCliBackend`, avec un contrat de
rétention volontairement différent de celui du journal :

|           | journal       | console                   |
| --------- | ------------- | ------------------------- |
| contenu   | formes        | contenu réel, borné       |
| intégrité | chaîné + HMAC | aucune                    |
| rétention | indéfinie     | 5 Mo/session, 50 sessions |
| rôle      | preuve        | scrollback                |

La rotation se fait **par fichier entier** : une session ne sert que complète,
et une transcription tronquée par la tête commencerait au milieu d'une phrase.

Les passes internes `fast` (juge ambiant, `reformulate`) n'écrivent pas de
console : un seul appel modèle caché chacune, que personne ne regarde, et qui
évinceraient en une après-midi les 50 sessions réellement utiles.

### 2. SSE plutôt que WebSocket

Le flux est **unidirectionnel** (serveur → navigateur) et le besoin de reprise
est exactement celui que SSE traite nativement :

- `Last-Event-ID` est la primitive de reprise dont ce lot a besoin ; en
  WebSocket il faudrait la réécrire à la main, ainsi que la reconnexion, le
  battement et la renumérotation ;
- SSE passe partout où HTTP passe, sans négociation d'`Upgrade` ;
- rien ne remonte du navigateur vers le serveur sur ce canal, donc le
  bidirectionnel du WebSocket serait une capacité en trop — et une capacité en
  trop sur une surface qui expose du contenu privilégié est un coût, pas un
  gain.

Le curseur est un **offset d'octets par fichier** (plus le `seq` du journal),
pas un numéro de ligne : les fichiers sont append-only, un offset est stable,
il évite de relire ce qui a déjà été envoyé, et il s'auto-corrige — un offset
au-delà de la fin signifie « fichier tourné » et le lecteur repart de zéro.

**Consommé par `fetch`, pas par `EventSource`.** `EventSource` ne sait pas
poser d'en-tête, et le jeton de ce tableau de bord ne voyage que dans
`x-aziz-token` : l'URL est nettoyée à l'arrivée précisément pour qu'aucun
justificatif ne traîne dans la barre d'adresse, l'historique ou une capture
d'écran. Utiliser `EventSource` remettrait `?token=` dans l'URL de la
connexion la plus longue de l'application. Côté CSP les deux sont identiques :
`connect-src 'self'` les couvre, et aucun `unsafe-*` n'est nécessaire.

### 3. Masquage par ligne, à l'écriture et à la lecture

Une sortie d'outil n'est pas structurée (un `cat`, un `env`, un `git remote
-v`) : il n'y a aucune clé à rédiger par son nom comme le fait `inputPreview`.
La seule granularité disponible est la ligne, et la seule réponse sûre à cette
granularité est de la remplacer entièrement par
`[ligne masquée : matériel secret]`.

La détection est celle du journal (`looksLikeSecretMaterial`, mêmes motifs,
étendus à `sk-ant-…`) : deux listes de motifs de secrets, c'est une liste qu'on
oubliera de mettre à jour. Elle est appliquée **deux fois** — à l'écriture par
le backend, et à la lecture par le serveur — parce que la lecture couvre aussi
les deux sources que personne ne masque en amont (`host.log`, le journal) et
les fichiers écrits par un hôte plus ancien.

Les entrées d'outil, elles, passent par `inputPreview` : exactement la fonction
qui protège déjà le journal, pour que la console et une demande d'approbation
ne puissent pas être en désaccord sur ce qui est montrable.

### 4. Rôle `operator`, pas `viewer`

C'est le **seul READ de ce serveur qui coûte plus que `viewer`**. Toutes les
autres lectures sont des _projections_ de ce qu'un agent a fait (un résumé de
fil, un coût, un type d'événement). La console est la chose elle-même : le
texte brut de l'assistant, les entrées d'outils, les 2 premiers Ko de chaque
réponse d'outil, la sortie d'erreur de l'hôte. Le masquage borne ce qu'une
ligne peut contenir, il ne rend pas le contenu moins privilégié — le contenu
d'un dépôt, le message d'un client et une délibération interne y transitent
verbatim. Un `viewer` est quelqu'un à qui l'on confie la surveillance du
comportement de la flotte, pas la lecture par-dessus l'épaule d'un agent.

Deux bornes complètent le rôle : **une connexion par principal et par agent**
(une nouvelle évince la précédente, ce qui fait qu'un rechargement d'onglet
fonctionne au lieu d'échouer) et **dix flux au total** sur le serveur.

## Conséquences

- Un exploitant voit ce que fait un agent sans accès SSH à la machine hôte.
- Un `viewer` perd l'accès à une information qu'il n'avait jamais eue.
- Un agent qui tourne écrit désormais un fichier de plus par session ; le
  plafond de 50 × 5 Mo borne le pire cas à 250 Mo par agent.
- La console n'est pas une preuve : elle n'est pas chaînée et elle est purgée.
  Ce qui doit être opposable reste dans le journal.
