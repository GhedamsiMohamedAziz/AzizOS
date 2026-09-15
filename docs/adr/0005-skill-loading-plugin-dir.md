# ADR-0005 — Chargement des skills tierces : plugin reconstruit par l'hôte via `--plugin-dir`

## Statut

Accepté (phase 4, révision 2 après revue critique — REJECT initial du design v1).

## Contexte

Le plan phase 4 v1 acquérait une skill (`skill_acquire`) en clonant un dépôt du catalogue dans `<agentDir>/skills/<name>`, en supposant que le CLI Claude la chargerait sous réglages verrouillés (`--setting-sources ''`). Vérification empirique sur le CLI `claude` 2.1.261 (macOS, abonnement) : `--setting-sources ''` ne charge PAS `CLAUDE_CONFIG_DIR/skills` (13 skills mesurées contre 104 sans le drapeau) — poser un fichier dans ce dossier ne rend donc jamais une skill visible au modèle sous verrouillage.

`--plugin-dir` (répétable, un par plugin) fonctionne, lui, sous verrouillage. Mais un plugin peut définir des `hooks/` qui exécutent du shell avant/après les outils **hors moteur de permissions** (`--permission-prompt-tool` n'est jamais consulté) — rendre chargeable tel quel un clone d'un dépôt tiers, même scanné, ouvrirait une exécution shell arbitraire non gouvernée.

## Décision

1. **L'hôte fabrique le plugin, jamais un clone rendu chargeable tel quel.** `skill_acquire` clone le dépôt en tmp au commit épinglé, puis `plugin-builder.ts` construit `<agentDir>/plugins/<name>/` en copiant UNIQUEMENT une allowlist d'extensions (`SKILL.md`, `*.md`, `references/**`, `scripts/**`) ; jamais `hooks/`, `.mcp.json`, `commands/`, `agents/`, `.git/`, et jamais de champ `hooks` dans le `plugin.json` (minimal, écrit par l'hôte). Symlinks/hardlinks refusés à la copie (lstat), chemins traversants rejetés.
2. **`claude-cli-backend` gagne `pluginDirs: string[]`**, un `--plugin-dir` par entrée, résolu au spawn (une skill acquise pendant un tour est sur disque mais absente de la session en cours — `skill_acquire` le signale explicitement au modèle via `availableNextTurn: true`).
3. **Le répertoire `plugins/` est hors des `protectedPaths` en lecture** (le CLI doit pouvoir le lire) mais en **deny d'écriture** (`Write`/`Edit(<agentDir>/plugins/**)` + motifs Bash), pour qu'aucun outil du modèle ne puisse le modifier après construction.
4. **Le scan de motifs (v1) devient advisory, pas la porte réelle.** La vraie barrière est l'allowlist de copie (aucun hook ne peut physiquement atterrir sur disque) + l'approbation humaine du texte : `skill_acquisition: 'ask'` par défaut crée une approbation contenant le verdict du scan et un extrait de `SKILL.md` ; `'auto'` n'est permis que pour les entrées du catalogue curé (pré-scannées, commit épinglé, hash revérifié à chaque spawn). L'injection de prompt dans `SKILL.md` reste non détectable mécaniquement — c'est documenté comme tel, pas contourné.
5. **Le hash de chaque plugin installé est revérifié à chaque spawn** ; toute dérive déclenche une mise en quarantaine plutôt qu'un chargement silencieux d'un contenu modifié après scan.

## Conséquences

- Une skill acquise ne peut jamais élargir la politique effective de l'agent : un e2e le prouve (frontmatter `allowed-tools` d'une skill acquise vs. `deny` de l'agent — la politique de l'agent gagne toujours).
- Le coût de cette barrière est un plugin reconstruit (pas un clone direct) : toute nouvelle extension de fichier utile à une skill doit être ajoutée explicitement à l'allowlist de `plugin-builder.ts`, jamais ouverte par défaut.
- `stack.lock.json` (chaîne du produit) n'est pas touché par les skills acquises ; chaque agent tient son propre `skills.lock.json` local journalisé (`skill.acquired` / `skill.rejected`), distinct de la chaîne d'approvisionnement du dépôt.
- Leçon générale qui dépasse ce cas : un chargement de contenu tiers sous un moteur de permissions verrouillé doit être vérifié empiriquement contre le CLI réel avant d'être posé en design — le comportement (`--setting-sources` vs `--plugin-dir`) n'était documenté nulle part et a coûté un redesign complet (REJECT initial → révision 2).
