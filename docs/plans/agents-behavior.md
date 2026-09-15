# Plan — comportement des agents en conversation (issu de l'observation live des 2026-09-05/06)

Source : journaux réels de leo/abedaziz (113 messages, ~35 $), analyse des anomalies. Sept problèmes, deux volets.

## Volet 1 — Quick wins (config/persona, appliqués immédiatement aux deux agents)

| #   | Problème observé                                        | Correctif                                                                                                                                   |
| --- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 3   | « Je n'ai pas accès » au lieu d'utiliser ses capacités  | Section « Tes capacités » dans la persona : skill_acquire, account_request, task_update/note, création de tâche de suivi (l'ACL l'autorise) |
| 4   | Promesses sans suite (« j'attends Aziz » puis rien)     | Règle de persona : toute promesse ou attente = créer une tâche azizco de suivi, la citer dans la réponse                                    |
| 5   | Bavardage de politesse facturé (« 👍 », « noté merci ») | Règle de voix : ne pas répondre si rien à ajouter ; un fil conclu reste conclu                                                              |
| 7   | Mémoire éteinte (self_improvement off, scopes réduits)  | scopes complets [people, projects, tasks, lessons] + rétro nocturne activée                                                                 |

## Volet 2 — Structurels (code runtime, lot dédié)

| #   | Problème                                                           | Correctif                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Aucun contexte de fil à l'entrée (« j'ai pas le message d'avant ») | À l'ouverture d'une session sur un fil existant : l'hôte récupère l'historique réel (`conversations.replies`, scope présent), le tronque (≤ 20 messages, ≤ 2000 caractères), le fence comme non fiable, l'injecte au premier tour uniquement (le `--resume` porte la suite) |
| 2   | Ignorance de l'état du projet en conversation                      | Digest « état de l'équipe » injecté par tour de conversation : objectifs actifs, tâches in_progress/review de l'agent ET de ses pairs, 3 derniers événements marquants — construit depuis company.sqlite, borné en tokens, fencé                                            |
| 6   | Small talk sur Opus (1 $/tour)                                     | Routage de tier par nature du tour : conversation (mention/dm/thread_reply/ambient) = standard ; tâche autonome/playbook = tier du profil ; le juge d'ambiance reste fast. Champ optionnel `tier_conversation` (défaut standard)                                            |

Contraintes : aucun mock ; e2e bornés ; contrat ChannelPort gelé (l'historique passe par le port concret Slack, narrowing documenté comme openDm) ; tout texte externe fencé.

Critères : plus de « pas de contexte » sur fil existant (e2e réel) ; digest visible dans le prompt (test) ; un tour de conversation d'un agent tier high part sur standard (test d'args réels) ; les 4 quick wins actifs chez leo/abedaziz.
