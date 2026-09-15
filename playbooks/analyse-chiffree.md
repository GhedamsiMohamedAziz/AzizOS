---
name: analyse-chiffree
description: Produire une analyse chiffree verifiable -- cadrer, sourcer, qualifier, recommander, prouver.
steps:
  - title: Cadrer
    exit_criteria: La question posee est reformulee en une phrase, et chaque hypothese de travail est ecrite explicitement.
  - title: Sourcer
    exit_criteria: Chaque chiffre retenu a une unite, une date de validite et une source verifiable ; aucun chiffre de memoire.
  - title: Qualifier
    exit_criteria: Chaque affirmation est marquee fait, estimation ou opinion ; une estimation dit sur quels chiffres elle repose.
  - title: Recommander
    exit_criteria: Une recommandation unique et actionnable est ecrite, et elle decoule des chiffres presentes.
  - title: Prouver
    exit_criteria: L'artefact JSON est ecrit au chemin de livrable et passe le check `schema_valid` ; sinon il n'est pas livre.
---

# Methode : produire une analyse chiffree

Ce playbook produit un **artefact structure**, pas une note en prose. La difference
compte : une note se juge a l'oeil, un artefact se verifie en code. Le contrat exact
(`hypotheses`, `figures`, `statements`, `recommendation`) est fixe dans
`docs/plans/phase-5.md` et controle par le check `schema_valid`.

1. **Cadrer.** Reformuler la demande en une phrase : de quoi doit-on decider ? Puis
   ecrire les hypotheses de travail, une par une, dans `hypotheses`. Une hypothese non
   ecrite est une hypothese que le lecteur ne peut pas contester -- c'est la premiere
   facon de rendre une analyse fausse et invisible.

2. **Sourcer.** Tout chiffre entre dans `figures` avec cinq choses : `label`, `value`,
   `unit`, `as_of`, `source`. Une valeur sans unite ne veut rien dire ; une valeur sans
   date melange des periodes sans que personne le voie. **Ne jamais ecrire un chiffre de
   memoire** : si la source n'est pas retrouvable, le chiffre ne rentre pas dans
   l'artefact -- il devient une estimation, marquee comme telle a l'etape suivante.

3. **Qualifier.** Chaque affirmation va dans `statements` avec son `kind` :
   - `fact` -- verifiable dans une source citee en `figures`.
   - `estimate` -- derive de chiffres cites, avec le raisonnement dit en clair.
   - `opinion` -- jugement assume, qui ne pretend pas etre mesure.

   Melanger les trois est la faute la plus courante d'une note d'analyse, et la seule
   que ce format rend impossible a cacher. Aucun score de confiance : un nombre entre 0
   et 1 habille une opinion en mesure.

4. **Recommander.** Une seule recommandation, actionnable, dans `recommendation`. Elle
   doit decouler des chiffres presentes -- si elle tient debout sans eux, l'analyse
   n'a servi a rien. Dire aussi ce qui la ferait changer d'avis.

5. **Prouver.** Ecrire l'artefact JSON au chemin de livrable, puis verifier qu'il passe
   `schema_valid` : tableaux non vides, `unit`/`as_of`/`source` presents sur chaque
   chiffre, `kind` dans l'enum, recommandation non vide. Un artefact qui ne passe pas le
   check n'est pas un livrable en retard, c'est un livrable absent -- le corriger avant
   de passer la tache en `review`.

## Ce qui n'est pas de ce role

Executer du code, toucher au repo produit, ouvrir une PR. Ce role lit, cherche, calcule
et ecrit un fichier ; la policy le refuse pour le reste, et c'est voulu. Si une analyse
demande de faire tourner quelque chose, le dire dans `statements` et laisser un humain
assigner la tache a un role qui en a le droit.
