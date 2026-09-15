# ADR 0006 : Canaux multi (Telegram/Discord) différés

Date : 2026-09-06
État : Approuvée
Révision : 1

## Contexte

L'architecture AZIZ (ChannelPort abstrait, intégration Slack réelle, pas de mocks) le permet : ajouter un adaptateur Telegram ou Discord revient à implémenter l'interface `ChannelPort` et wirer l'inbox, réactions, et messages sortants. La phase 5 demande l'extension à 6 agents et des rôles hétérogènes ; la question se pose : faut-il ouvrir Telegram/Discord parallèlement ?

## Contraintes héritées

1. **Aucun mock** — un testeur réel doit valider tout adaptateur (pas de simulateur Telegram API)
2. **Pas de demande utilisateur** — ICP actuel vit dans Slack ; aucun utilisateur n'a demandé Telegram ou Discord
3. **Capacité de test limitée** — l'équipe n'a pas d'accès pérenne à un bot Discord de test, ni de numéro Telegram dédié

## Décision

**Repousser Telegram et Discord à une future phase.**

### Raison

- Contrat ChannelPort stable → pas de risque techique ; faisabilité prouvée
- Absence de demande utilisateur → pas de risque business
- Règle no-mock exige un testeur réel → absent aujourd'hui (inaccessibilité ou éphéméride)

Les deux canaux n'entrent en backlog produit que si :

1. **Utilisateur demande explicitement** → pas de spéculation
2. **Testeur réel dédié devient disponible** → pas de mock, donc obligation

### Critères de réouverture

La décision de déférer se réevalue si :

- Un client pilote demande Telegram/Discord comme critère de déploiement
- Capacité de test confirmée (accès stable à API sandbox ou test account)
- Autre adaptateur (email, Twilio SMS, webhook entrant) devient prioritaire pour l'ICP

## Conséquences

- **Slack reste l'unique canal de production** en phase 6
- Interface ChannelPort préservée pour extensions futures (aucune régression)
- Documentation listant les adaptateurs possibles (Slack ✓, Telegram •, Discord •, email •)

## Alternateurs documentés

Flux de travail sans Telegram/Discord :

- Agents Slack dans AzizTeam workspace (provisioning via `aziz team create`)
- Approbations en DM Slack (déjà implémentées)
- Intégration GitHub via webhook (socket authentifié, pas entrant externe)
- Mémoire locale et playbooks (pas de stockage multi-agent centralisé)

---

Aucune dette technique n'est créée : la dépendance entre adaptateurs est un motif (builder pattern de ChannelPort). Ajouter Telegram ultérieurement ne redessine rien au cœur.
