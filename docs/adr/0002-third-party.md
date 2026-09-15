# ADR 0002 : Politique de chaîne d'approvisionnement

Date : 2026-09-05
État : Acceptée
Révision : 3 (2026-09-09 — réécriture après le constat H10 du modèle de menaces)

## Contexte

AZIZ consomme 604 paquets npm (dont 54 dépendances directes), des binaires et des plugins Claude.
Chacun est du code que nous n'avons pas écrit et qui tourne avec nos droits.

La révision 1 de cette ADR affirmait que « tous les tiers sont épinglés dans `stack.lock.json` ».
C'était faux, et l'écart était massif : `stack.lock.json` couvrait **23** des 568 paquets installés,
sans **aucun** hash d'intégrité, et le script qui prétendait le vérifier (`scripts/scan-skills.mjs`)
ne lisait ni `pnpm-lock.yaml` ni un seul `package.json` — il vérifiait que des champs étaient
remplis. Une politique qui ne se vérifie pas n'est pas une politique : c'est une intention, et une
intention documentée comme un fait est pire que rien, parce qu'elle fait cesser de chercher.

Cette révision dit ce qui est vrai, et rend chaque affirmation vérifiable par un script qui échoue.

## Décision

### 1. `pnpm-lock.yaml` est la source de vérité technique

C'est le seul fichier du dépôt qui porte, pour **chacun** des 604 paquets résolus, une version
exacte **et** un hash d'intégrité `sha512`. `--frozen-lockfile` (installation locale, CI, image
Docker) rejoue exactement cet arbre et rien d'autre. Toute affirmation sur « ce qui est installé »
se lit là, pas ailleurs.

### 2. `stack.lock.json` est le registre de revue des dépendances **directes**

Il ne prétend plus être un inventaire ni une preuve d'intégrité. Il enregistre ce qu'un humain a
décidé, pour chaque dépendance que nous avons choisie nous-mêmes :

```json
{
  "name": "zod",
  "kind": "npm|binary|claude-plugin|container-image",
  "version": "4.5.4",
  "license": "MIT",
  "scan": "green|yellow|red",
  "status": "pinned|planned",
  "role": "pourquoi cette dépendance existe"
}
```

Il porte en plus trois listes de dérogations, chacune justifiée par écrit :

- `allowed_install_scripts` — les paquets de l'arbre porteurs d'un script d'installation ;
- `license_exceptions` — les licences hors allowlist explicitement acceptées ;
- `release_age_grandfathered` — les versions dérogées de la fenêtre de quarantaine, **avec une date
  `expires`**.

### 3. `scripts/scan-supply-chain.mjs` relie les deux, et échoue

Écrit en Node pur, sans aucune dépendance : une porte de chaîne d'approvisionnement qui aurait
besoin d'une chaîne d'approvisionnement saine pour démarrer ne prouverait rien. Elle lit un
sous-ensemble suffisant de YAML avec son propre lecteur, volontairement minimal.

Ce qu'elle refuse, en nommant le paquet fautif :

| Contrôle               | Refus                                                                                                                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Intégrité              | un paquet résolu sans `integrity`, ou avec un hash d'un autre algorithme que sha512                                     |
| Épinglage              | une dépendance **directe** déclarée en plage (`^`, `~`, `*`) dans n'importe quel `package.json` du workspace            |
| Cohérence du registre  | une dépendance directe absente de `stack.lock.json`, en dérive de version, ou marquée autrement que `pinned`            |
| Registre périmé        | une entrée `npm`/`pinned` du registre qui n'est plus une dépendance directe de personne                                 |
| Scripts d'installation | un paquet **installé** portant `preinstall`/`install`/`postinstall` sans entrée justifiée dans l'allowlist              |
| Licences               | une licence hors allowlist sans exception justifiée, ou une exception qui ne correspond plus à ce que déclare le paquet |
| Quarantaine            | une dérogation `minimumReleaseAge` non miroitée dans les deux fichiers, sans `expires`, ou expirée                      |
| Arbre partiel          | un paquet du lock ni installé ni déclaré spécifique à une plateforme (`os`/`cpu`/`libc`)                                |

Ce dernier point compte autant que les autres : sans lui, les contrôles de licence et de script
porteraient silencieusement sur un sous-ensemble de l'arbre.

Branchement : `pnpm scan:supply-chain` (mode `--check`) dans `pnpm verify`. **L'étape CI reste à
ajouter** dans `.github/workflows/ci.yml` — le fichier est modifié par un autre lot au moment de
cette révision ; l'étape à insérer est exactement `pnpm scan:supply-chain`.

Régénération du rapport : `pnpm report:supply-chain`.

### 4. Licences

Allowlist par défaut, permissives sans obligation au-delà de l'attribution : `MIT`, `MIT-0`, `ISC`,
`BSD-2-Clause`, `BSD-3-Clause`, `Apache-2.0`, `0BSD`, `CC0-1.0`, `Unlicense`, `Python-2.0`.

Tout le reste exige une entrée `license_exceptions` **avec justification écrite**. Quatre familles
sont aujourd'hui dérogées : `MPL-2.0` (`lightningcss` et ses binaires de plateforme — copyleft de
fichier, aucun fichier modifié), `CC-BY-4.0` (`caniuse-lite` — base de données, pas du code),
`(MIT OR EUPL-1.1+)` (`mailsplit` — nous retenons la branche MIT), `BlueOak-1.0.0` (`minimatch` —
permissive, simplement peu courante). L'AGPL et les GPL ne sont dans aucune de ces listes : les y
mettre serait une décision d'architecture, pas une exception de registre.

### 5. Rien ne s'exécute à l'installation

`.npmrc` pose `ignore-scripts=true` — appliqué aussi si quelqu'un lance `npm install` par réflexe.
`pnpm-workspace.yaml` pose `onlyBuiltDependencies: []` : allowlist vide, refus par défaut. Il faut
lever les deux pour qu'un script tourne. Un seul paquet de l'arbre en porte un (`esbuild`, dont le
`postinstall` ne fait que relier un binaire déjà installé comme dépendance optionnelle normale) ; le
build complet passe script refusé.

### 6. Fenêtre de quarantaine de 7 jours

`minimumReleaseAge: 10080` dans `pnpm-workspace.yaml` : aucune version publiée depuis moins d'une
semaine n'est acceptée. La grande majorité des compromissions de registre npm sont détectées et
dépubliées en quelques heures à quelques jours ; attendre une semaine transforme cette fenêtre en
protection automatique.

Constat de mise en œuvre : pnpm 11 applique ce réglage **aussi à la revérification du lock
existant**, à chaque `pnpm install`, `--frozen-lockfile` compris. Les 34 versions déjà épinglées le
jour de la pose sont donc dérogées le temps de vieillir, via une liste **datée, miroitée et
expirante** que la porte vérifie.

### 7. `scripts/scan-skills.mjs` reste, sur son périmètre

Il garde la validation du registre (licence, épinglage, `scan ≠ red`) et surtout celle de
`skills-catalog.json`, racine de confiance de `skill_acquire` (commit 40-hex, `tree_hash` de l'arbre
réellement installé). Les deux portes sont complémentaires : l'une regarde les paquets npm, l'autre
les skills et plugins.

## Ce qui n'est PAS garanti

Nommé ici pour que personne ne le redécouvre en incident :

- **La revue humaine des 550 dépendances transitives n'existe pas.** La porte dit ce qui est
  installé, sous quelle licence, et ce qui pourrait s'exécuter. Elle ne dit pas si le code est digne
  de confiance. Un transitif compromis dont la version est ancienne, la licence MIT et le
  `package.json` sans script passe la porte.
- **Les CVE ne sont pas couvertes ici.** `pnpm audit` est le constat H9, traité séparément.
- **Les binaires destinés à d'autres plateformes** (74 sur cette machine) ne sont pas inspectés ici :
  leur licence est vérifiée sur la machine qui les installe. C'est pourquoi les exceptions de licence
  couvrent nommément toute la famille `lightningcss`, y compris les variantes Linux du runner CI.
- **`pnpm-lock.yaml` garantit l'intégrité, pas la provenance.** Un hash prouve que le tarball n'a pas
  changé depuis la résolution ; il ne prouve pas que le mainteneur était de bonne foi ce jour-là.
  C'est exactement ce que la fenêtre de quarantaine atténue, et rien d'autre ne le fait.

## Conséquences

**Positives.** Chaque affirmation de cette ADR est vérifiée par un script qui échoue, et le rapport
généré rend l'état lisible sans lire le lock. Ajouter une dépendance sans la revoir est devenu
impossible en silence.

**Négatives.** Ajouter une dépendance coûte trois gestes (version exacte, entrée de registre,
régénération du rapport) — c'est le prix voulu. La fenêtre de quarantaine retarde de sept jours
l'adoption d'une version fraîche, y compris un correctif de sécurité : lever le réglage pour un
correctif urgent est une décision explicite, pas un contournement.

## Alternatives rejetées

- **Écrire les 604 paquets à la main dans `stack.lock.json`** : recopier `pnpm-lock.yaml` sans ses
  hashes, à la main, et le laisser dériver. C'est le problème d'origine, en plus grand.
- **Garder la revendication et ne rien vérifier** : c'était la révision 1.
- **Dépendances flottantes** : reproductibilité impossible, dérive silencieuse.
- **Une porte CVE uniquement** : ne voit ni les licences, ni les scripts d'installation, ni les
  versions publiées la veille.

## Révisions

- 2026-09-05 : ADR initiale, politique green/yellow/red, `stack.lock.json` centralisé.
- 2026-09-09 (r2) : encart de correction — la revendication « tous les tiers épinglés » signalée
  comme fausse, sans encore de vérification.
- 2026-09-09 (r3) : réécriture. `pnpm-lock.yaml` source de vérité, `stack.lock.json` registre de
  revue, `scripts/scan-supply-chain.mjs` comme porte, `ignore-scripts` + allowlist vide,
  quarantaine de 7 jours, limites nommées. Voir `docs/security/threat-model.md` §9.
