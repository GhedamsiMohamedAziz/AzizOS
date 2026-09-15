# ADR-0005 — `InboundMessage.kind: 'ambient'` : interventions spontanées, contrat gelé étendu

## Statut

Accepté (phase 5).

## Contexte

`InboundMessage` (`packages/core/src/interfaces.ts`) est un contrat gelé (ADR-0003 en documente une première révision) : `kind: 'mention' | 'dm' | 'thread_reply' | 'action'`. Le besoin phase 5 : un agent doit pouvoir intervenir sur un message de canal ordinaire — sans en être l'agent adressé — quand il détecte un besoin réel ou une idée pertinente dans son domaine, avec des garde-fous anti-spam stricts (aucun mock, coût borné, jamais dans un fil non possédé, plafond `max_proactive_per_hour` appliqué AVANT toute session).

## Décision

1. **`kind: 'ambient'` ajouté, additif.** `InboundMessage.kind` et `InboxRow.kind` (`packages/agent-host/src/protocol.ts`) gagnent `'ambient'` ; tout `kind` existant garde son sens exact. `slack.listen` (`packages/core/src/schema.ts`) gagne `'ambient'` dans son enum, opt-in, absent du template par défaut (`packages/cli/src/templates.ts`).
2. **Traduction (`translateSlackEvent`)** : un `message` de canal ordinaire (pas de `thread_ts`, pas `channel_type: im`, ni bot ni l'agent lui-même) devient `kind: 'ambient'` SI `'ambient' ∈ listen` ET que le texte BRUT ne contient aucun jeton de mention Slack (`<@U…>`) — mentionner quiconque en fait une conversation adressée, pas une opportunité ambiante. Sinon, comportement inchangé (`null`).
3. **Allow-list identique aux ordres.** `shouldDeliverInboundMessage` ne connaît pas de cas spécial pour `'ambient'` : comme `mention`/`dm`/`thread_reply`, il tombe sous la règle générale (`allowUsers.includes(userId)`) — on n'écoute pas les inconnus, ambient ou non.
4. **Pas de garde thread ownership.** `AgentRuntime.handleInbound` applique le garde « thread ownership » (phase 3) uniquement à `thread_reply` : un message `ambient` EST la racine de son propre fil, il ne peut pas empiéter sur le fil de quelqu'un d'autre.
5. **Chemin dédié `ambientTurn`, coût borné en trois temps :**
   - Le budget du throttle (`ProactiveThrottle.canSend`, partagé — jamais dupliqué — avec `HostRhythm` via `AgentRuntime.proactiveThrottleForSharing()` et le même `state/proactive.json`) est vérifié **avant** toute session : sans créneau, aucune session n'est lancée (`ambient.skipped_throttle`, gratuit).
   - Le juge de pertinence est une session `fast`, `max_turns: 1`, **sans aucun outil** (ni MCP, ni fichier) : ni `mcpConfigPath` ni `pluginDirs` ne sont fournis au backend, exactement comme la passe de reformulation du lint de voix (`reformulate`) — aucun serveur MCP n'existe pour cette session, donc aucun outil n'est atteignable, quel que soit ce que la politique autoriserait en théorie.
   - Le créneau du throttle n'est consommé (`record`) qu'**après** la décision INTERJECT, juste avant l'envoi réel — jamais au moment du simple contrôle de budget (même règle « commit après la décision d'envoi » que `DeferredQueue.commit`, leçon phase 3).
6. **Réponse au fil du déclencheur.** Un `INTERJECT` passe le lint de voix puis est posté avec `threadId = messageId` du message ambient — jamais dans un thread arbitraire.
7. **Journalisation** : `ambient.skipped_throttle`, `ambient.pass`, `ambient.interjected`, `ambient.malformed` (réponse mal formée du juge, traitée comme `PASS`), chacun avec le `costUsd` du juge ; un `INTERJECT` journalise aussi `slack.message.out` (`ambient: true`).

## Conséquences

- Le contrat `InboundMessage`/`InboxRow` reste rétrocompatible : aucun consommateur existant ne voit son comportement changer pour les kinds déjà en place.
- Un agent qui n'active jamais `'ambient'` dans `slack.listen` ne voit aucun changement de comportement, de coût ou de bruit Slack.
- Le coût d'une intervention ratée (juge qui dit PASS, ou throttle plein) est nul ou borné à une seule session `fast` à 1 tour sans outil.
- Le budget d'interjections spontanées est un SEUL compteur partagé entre les watchers/cron (`HostRhythm`) et les interventions ambiantes — un opérateur qui règle `max_proactive_per_hour: 3` sait qu'il borne le bruit proactif TOTAL de l'agent, pas seulement une de ses sources.
