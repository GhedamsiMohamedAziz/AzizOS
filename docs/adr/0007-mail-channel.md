# ADR 0007 : Canal mail (boîtes grand public) — second canal réel, `InboundMessage.kind: 'mail'`

Date : 2026-09-08
État : Approuvée
Révision : 1

## Contexte

ADR-0006 différait Telegram/Discord faute de demande et de testeur réel, tout en
nommant explicitement `email` parmi les adaptateurs candidats et « autre
adaptateur (email…) devient prioritaire pour l'ICP » parmi ses critères de
réouverture. C'est exactement ce qui arrive : un agent doit pouvoir recevoir et
envoyer du courrier sur une boîte grand public (Gmail, Yahoo, Outlook.com),
comme un collègue humain — c'est le canal par lequel un client, un fournisseur
ou un partenaire écrit, et il n'exige de personne d'entrer dans le Slack de
l'entreprise.

Les deux blocages d'ADR-0006 ne s'appliquent pas ici : il existe un serveur
mail réel, libre et pilotable (GreenMail : vrai SMTP + vrai IMAP), donc la
règle « aucun mock » est tenable en CI ; et une boîte grand public se crée en
deux minutes, sans sandbox à négocier.

## Décision

1. **Un second adaptateur `ChannelPort`, pas un canal spécial.**
   `MailChannelPort` (IMAP via `imapflow`, SMTP via `nodemailer`, tous deux
   épinglés dans `stack.lock.json`) implémente le contrat gelé. La moitié
   « traduction » est pure (`mail-parse.ts`), comme `translateSlackEvent`.

2. **`InboundMessage.kind: 'mail'` — extension additive du contrat gelé.**
   Même forme qu'ADR-0005 pour `'ambient'` : aucun `kind` existant ne change de
   sens, `InboxRow.kind` et la contrainte `CHECK` SQLite sont élargis par une
   migration (rebuild-via-temp-table, la seule forme possible en SQLite).

3. **Composition, pas remplacement.** `buildChannel` renvoie Slack, Mail, les
   deux (`CompositeChannelPort`, routage par `channelId`) ou rien. Un hôte peut
   donc parler les deux langues ; la construction reste dictée par ce que
   l'agent DÉTIENT (section `mail:` **et** `MAIL_USER`/`MAIL_APP_PASSWORD` au
   coffre), jamais par un drapeau.

4. **Mots de passe d'application, pas OAuth.** Les trois fournisseurs
   authentifient IMAP et SMTP avec le même mot de passe d'application : deux
   entrées au coffre, aucun client OAuth à enregistrer, aucune rotation de
   refresh token, et une révocation en un clic côté fournisseur. Le prix payé
   est la 2FA obligatoire sur la boîte — ce qui est de toute façon souhaitable.

5. **Idempotence par `Message-ID` + déplacement de dossier.** La clé primaire
   de l'inbox EST le `Message-ID` ; un mail traité est **déplacé** vers
   `folder_processed` (jamais supprimé). Un crash entre livraison et
   déplacement fait rejouer le mail, que l'`INSERT OR IGNORE` reconnaît : deux
   défenses indépendantes, aucune session en double.

6. **Réception fail-closed.** `allow_senders` vide n'entend personne. Un
   expéditeur non listé est journalisé (`mail.ignored_sender`) et rangé dans
   `folder_ignored` — jamais livré. `allow_senders` dit QUI est entendu, jamais
   CE QUI est dit : le corps est fencé en `<external_content source="mail">`,
   au même titre qu'un corps d'issue GitHub.

7. **Les pièces jointes ne sont jamais ouvertes** : nom, type et taille sont
   listés, rien n'est téléchargé. Le HTML est aplati sans rendu.

8. **L'envoi est gouverné, en trois barrières ordonnées** (`mail_send`, outil
   MCP du même espace de noms que `slack_reply`) : boîte existante → plafond
   quotidien persisté (50/jour/agent, vérifié avant l'approbation, consommé
   après) → `send_policy`. `auto` ne dispense d'approbation que vers
   `auto_send_domains` ; tout le reste, y compris le défaut `ask`, attend un
   humain (`approval.requested`). Le journal garde `{to, subject, messageId}`,
   jamais le corps.

9. **Une demande d'approbation part par mail quand il n'y a pas de Slack.**
   La porte d'approbation refuse (fail-closed) toute demande qu'elle n'a pas pu
   notifier ; sans repli, `send_policy: ask` — le défaut — aurait refusé chaque
   mail d'un agent sans Slack. La demande est donc envoyée à la première
   adresse complète de `allow_senders`, et la décision se prend là où elle se
   prenait déjà (tableau de bord, `aziz approvals`), jamais par réponse au mail.

## Conséquences

- Un agent sans section `mail:` ne change en rien : aucun coût, aucun code
  supplémentaire à l'exécution, `agent.yaml` inchangé.
- La règle « aucun mock » tient de bout en bout : la suite d'intégration lance
  un VRAI serveur mail (GreenMail, image épinglée par digest) et skippe
  bruyamment sans Docker ; une seconde suite, gatée sur `MAIL_TEST_*`, vérifie
  les presets contre une vraie boîte grand public.
- SPF/DKIM et la réputation d'envoi appartiennent au fournisseur : rien à
  configurer, mais ses quotas s'appliquent, d'où un plafond interne (50/jour)
  très en dessous des ~500/jour d'un compte gratuit.
- ADR-0006 reste valable pour Telegram/Discord ; ce canal-ci est précisément
  le cas de réouverture qu'elle avait prévu.
- Un `allow_senders` ne contenant que des domaines rend `send_policy: ask`
  inutilisable sans Slack (personne à qui poser la question) : c'est un refus
  documenté, pas un envoi silencieux.
