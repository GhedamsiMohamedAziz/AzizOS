---
name: fix-ci
description: Reparer un CI rouge -- reproduire l'echec, l'isoler, le corriger, prouver le correctif.
steps:
  - title: Reproduire
    exit_criteria: L'echec est reproduit localement, avec le meme message d'erreur que le CI.
  - title: Isoler
    exit_criteria: La cause racine est identifiee (commit, fichier, ligne) et distinguee d'un flake.
  - title: Corriger
    exit_criteria: Un correctif minimal cible la cause racine, sans toucher au code non lie.
  - title: Prouver
    exit_criteria: Le test qui echouait passe desormais, et la suite complete reste verte.
---

# Methode : reparer un CI rouge

1. **Reproduire.** Faire tourner localement exactement ce que le CI a fait echouer (meme
   commande, meme version). Ne jamais corriger a l'aveugle un echec qu'on n'a pas vu
   soi-meme.
2. **Isoler.** Trouver la cause racine : quel commit a introduit la regression, quel
   fichier, quelle ligne. Verifier que ce n'est pas un flake (dependance au timing, a
   l'ordre des tests, a une ressource externe) avant de conclure a un bug reel.
3. **Corriger.** Ecrire le correctif le plus petit qui traite la cause racine. Ne pas
   profiter de l'occasion pour refactorer autour.
4. **Prouver.** Faire tourner le test qui echouait : il doit passer. Faire tourner la
   suite complete : elle doit rester verte. Ouvrir la PR seulement une fois la preuve
   en main.
