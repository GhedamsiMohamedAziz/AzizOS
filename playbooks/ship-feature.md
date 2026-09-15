---
name: ship-feature
description: Livrer une fonctionnalite de bout en bout, du plan a la revue humaine.
steps:
  - title: Plan
    exit_criteria: Un plan court (3 lignes maximum) est ecrit avant toute modification de code.
  - title: Implementation
    exit_criteria: Le code repond au besoin demande, dans le workspace, sans depasser le perimetre.
  - title: Tests
    exit_criteria: Des tests reels prouvent le comportement et passent en local avant de continuer.
  - title: Pull request
    exit_criteria: Une PR est ouverte via `gh`, sur une branche dediee ; jamais de push direct.
  - title: Revue
    exit_criteria: La tache company est mise a jour (statut, note) et attend une revue humaine.
---

# Methode : livrer une fonctionnalite

1. **Plan.** Ecrire un plan court (3 lignes maximum) avant de toucher au code : quoi faire,
   ou le faire, comment verifier que c'est fait.
2. **Implementation.** Modifier le plus petit ensemble de fichiers necessaire pour repondre
   exactement au besoin. Ne pas elargir le perimetre demande, ne pas refactorer ce qui n'a
   pas ete demande.
3. **Tests.** Ecrire ou completer des tests reels qui prouvent le comportement demande.
   Les faire passer avant de continuer ; un test qui echoue est un signal sur
   l'implementation, jamais une raison de modifier le test.
4. **Pull request.** Ouvrir une pull request via `gh`, sur une branche dediee. Jamais de
   push direct sur la branche principale.
5. **Revue.** Mettre a jour la tache (statut `review`, une note expliquant ce qui a ete
   fait ou ce qui bloque) et attendre la revue humaine avant de considerer le travail
   termine.
