# Rapport de chaîne d’approvisionnement

Généré le 2026-09-14.

<!-- Fichier GÉNÉRÉ par `node scripts/scan-supply-chain.mjs`. Ne pas éditer à la main : toute modification est écrasée à la prochaine exécution. -->

Source de vérité : `pnpm-lock.yaml` (versions exactes + intégrité sha512). `stack.lock.json` est le registre de revue des dépendances directes.

## Inventaire

- Paquets résolus dans `pnpm-lock.yaml` : **603**
- Paquets installés et inspectés, hors binaires de plateforme : **524**
- Paquets spécifiques à une plateforme dans le lock (`os`/`cpu`/`libc`, inspectés mais hors comptes) : **79**
- `package.json` du workspace analysés : **12**
- Dépendances directes externes (versions exactes) : **54**, pour **60** entrées de registre

## Licences des paquets installés

| Licence | Paquets |
| --- | --- |
| `MIT` | 437 |
| `Apache-2.0` | 45 |
| `ISC` | 23 |
| `BSD-2-Clause` | 7 |
| `BSD-3-Clause` | 6 |
| `(MIT OR EUPL-1.1+)` | 1 |
| `0BSD` | 1 |
| `BlueOak-1.0.0` | 1 |
| `CC-BY-4.0` | 1 |
| `MIT-0` | 1 |
| `MPL-2.0` | 1 |

### Exceptions accordées (`stack.lock.json` → `license_exceptions`)

| Paquet | Licence | Justification |
| --- | --- | --- |
| `caniuse-lite` | `CC-BY-4.0` | Transitif de browserslist (via autoprefixer/postcss, chaîne de build CSS). CC-BY-4.0 couvre une BASE DE DONNÉES de compatibilité navigateur, pas du code : la seule obligation est l'attribution, satisfaite par la conservation du paquet et de sa notice dans node_modules. Rien de ce contenu n'est redistribué dans un artefact AZIZ (la donnée est consommée à la compilation). |
| `lightningcss` | `MPL-2.0` | Transitif optionnel de vite (minification CSS). MPL-2.0 est un copyleft de FICHIER : l'obligation ne se déclenche que si l'on modifie un fichier source du paquet, ce que nous ne faisons pas — il est consommé tel quel, à la compilation, et n'entre dans aucun artefact distribué. Aucune contamination du code AZIZ. |
| `lightningcss-android-arm64` | `MPL-2.0` | Binaire de plateforme de lightningcss — même raisonnement, même version. Listé nommément parce que la plateforme installée détermine lequel de ces onze paquets est présent, et que la porte de licence refuse ce qu'elle n'a pas revu. |
| `lightningcss-darwin-arm64` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-darwin-x64` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-freebsd-x64` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-linux-arm-gnueabihf` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-linux-arm64-gnu` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. C'est celui qu'installe le runner CI Linux. |
| `lightningcss-linux-arm64-musl` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-linux-x64-gnu` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. C'est celui qu'installe le runner CI Linux x64. |
| `lightningcss-linux-x64-musl` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-win32-arm64-msvc` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `lightningcss-win32-x64-msvc` | `MPL-2.0` | Binaire de plateforme de lightningcss — voir lightningcss. |
| `mailsplit` | `(MIT OR EUPL-1.1+)` | Transitif de nodemailer/imapflow (découpage MIME). Licence au CHOIX du destinataire : nous retenons la branche MIT, déjà dans l'allowlist. L'exception existe parce que l'identifiant SPDX composite n'est pas reconnu tel quel par la porte, pas parce que la licence pose problème. |
| `minimatch` | `BlueOak-1.0.0` | Transitif d'outillage (glob, eslint). Blue Oak Model License 1.0.0 est une licence permissive sans copyleft, notée « rated gold » par le Blue Oak Council et acceptée comme équivalente à MIT/BSD par l'OSI. Elle n'est pas dans l'allowlist par défaut faute d'être courante, pas faute d'être permissive. |
| `@zone-eu/mailsplit` | `(MIT OR EUPL-1.1+)` | Transitif de nodemailer 9.1.1 (decoupage MIME). Double licence AU CHOIX du consommateur : nous retenons MIT, deja dans l'allowlist ; l'EUPL n'est jamais exercee. Consomme tel quel, jamais modifie. |

## Paquets porteurs d'un script d'installation

| Paquet | Hooks |
| --- | --- |
| `esbuild@0.28.2` | postinstall |

Aucun de ces scripts ne s'exécute : `.npmrc` pose `ignore-scripts=true` et `pnpm-workspace.yaml` pose `onlyBuiltDependencies: []`. Ils sont listés ici parce qu'ils existent dans l'arbre, pas parce qu'ils tournent.

## Fenêtre de quarantaine

`pnpm-workspace.yaml` pose `minimumReleaseAge: 10080` (7 jours) : aucune version publiée depuis moins d'une semaine n'est acceptée, ni à la résolution ni à la revérification du lock existant.

Aucune dérogation en cours.

## Limites connues

- Les **79** paquets binaires destinés à une autre plateforme ne sont pas installés ici : leur licence est vérifiée sur la machine qui les installe, pas sur celle-ci. Leurs familles ont une exception de licence enregistrée lorsque nécessaire.
- La revue **humaine** des dépendances transitives n'est pas automatisée : ce rapport dit ce qui est installé, sous quelle licence, et ce qui pourrait s’exécuter — pas si le code est digne de confiance.
- Les CVE ne sont pas couvertes ici (`pnpm audit`, lot séparé, voir `docs/security/threat-model.md`).
