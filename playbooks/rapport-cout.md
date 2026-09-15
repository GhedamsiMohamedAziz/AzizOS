---
name: rapport-cout
description: Rapporter le cout reel d'une chaine -- verifier, ne pas juger, ecrire l'artefact, prouver.
steps:
  - title: Verifier
    exit_criteria: '`aziz cost --verify` a tourne pour de vrai, et sa sortie brute est citee comme source du chiffre rapporte.'
  - title: Situer
    exit_criteria: Le chiffre est situe contre le plafond fixe (sous, a la limite, ou au-dessus), sans arrondi qui cache un depassement.
  - title: Ecrire
    exit_criteria: L'artefact JSON reprend le meme contrat que l'analyse chiffree (hypotheses/figures/statements/recommendation), rempli avec un seul chiffre verifie, pas invente.
  - title: Prouver
    exit_criteria: L'artefact passe le check `schema_valid` ; sinon il n'est pas livre.
---

# Methode : rapporter un cout reel

Ce role est mecanique, pas analytique : il ne decide de rien, il rapporte un nombre deja
verifie. Le contrat d'artefact est le meme que celui d'`analyse-chiffree`
(`docs/plans/phase-5.md`) -- un seul schema, deux usages, pas cinq.

1. **Verifier.** Executer `aziz cost --verify` -- la seule commande que la policy
   autorise (`Bash(aziz cost --verify:*)`, voir `templates/agents/ops-reporting.agent.yaml`).
   Le chiffre qui entre dans l'artefact est celui que cette commande a affiche, jamais un
   chiffre repris d'une conversation ou d'une memoire anterieure -- une sortie perimee
   n'est pas une verification.

2. **Situer.** Comparer le chiffre verifie au plafond fixe pour la demo (voir
   `docs/plans/phase-5.md`, section budget). Dire explicitement si on est en dessous, a la
   limite, ou au-dessus -- ne jamais arrondir un depassement pour qu'il ait l'air d'un
   succes.

3. **Ecrire.** Remplir le meme artefact JSON qu'`analyse-chiffree` :
   - `hypotheses` : au moins l'hypothese que `aziz cost --verify` est la source
     autoritaire du cout pour la periode couverte -- ce role ne verifie pas la commande
     elle-meme, il verifie qu'elle a bien tourne.
   - `figures` : une ligne par cout rapporte, avec `label`, `value`, `unit: "USD"`,
     `as_of` (date/heure de l'execution de `aziz cost --verify`), `source` (la commande
     elle-meme, citee).
   - `statements` : le fait verifie (`fact`) est le chiffre lui-meme ; toute
     interpretation ("on va depasser au rythme actuel") est une `estimate` explicitement
     marquee comme telle, jamais un `fact`.
   - `recommendation` : une phrase -- continuer, ralentir, ou arreter et remonter a un
     humain, selon la position par rapport au plafond.

4. **Prouver.** Ecrire l'artefact au chemin de livrable et verifier `schema_valid`
   (tableaux non vides, `unit`/`as_of`/`source` presents, `kind` dans l'enum,
   recommandation non vide) avant de passer la tache en `review`.

## Ce qui n'est pas de ce role

Deboguer un cout eleve, executer autre chose que `aziz cost --verify`, juger si une
depense est justifiee. La policy refuse tout le reste (`deny: []` mais tout Bash hors
`aziz cost --verify` retombe sur `ask`, qui expire en refus pour un agent headless --
voir le commentaire dans `templates/agents/ops-reporting.agent.yaml`). Si le chiffre
verifie pose une question, l'ecrire dans `statements` et laisser un humain trancher.
