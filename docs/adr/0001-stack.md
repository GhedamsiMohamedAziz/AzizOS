# ADR 0001 : Pile technique

Date : 2026-09-05
État : Acceptée
Révision : 1

## Contexte

AZIZ est un système d'exploitation pour agents IA employés. La pile technique doit :

- Être auditable et reproductible
- Supporter la validation de schéma stricte (fail-closed)
- Être minimale en phase 0 (pas de bundler)
- Fournir des fondations pour tests, build et déploiement
- Suivre les directives utilisateur : pas de mock, exécution CLI Claude Code uniquement

## Décision

### Gestionnaire de paquets et workspaces

**pnpm workspaces** pour monorepo. Avantages :

- Partage de dépendances via `node_modules/.pnpm`
- Performances de résolution supérieures à yarn/npm
- Références de projet naturelles pour monorepo TS
- Installation déterministe via `pnpm-lock.yaml`

pnpm >= 11.8.0 requis localement. CI installe la même version.

### Langage et runtime

**TypeScript strict** en mode ESM pur (`"type": "module"` dans package.json).

- Pas de valeurs par défaut `any`, mode strict activé
- ESM uniquement : `"module": "esnext"`, `"moduleResolution": "nodenext"`
- **Node >= 20** requis (spécifié dans `engines`)
- CI teste Node 20 LTS + Node 26 (canary)

Avantages :

- Type-safety complet
- Interopérabilité ESM native
- Futures versions de Node stables

### Build et compilation

**tsc -b** avec project references.

- Chaque package est un projet TS distinct (`tsconfig.json` + `"references"` dans config racine)
- Build incrémental via `tsc -b`
- `"declaration": true` : génère `.d.ts`
- Aucun bundler phase 0

Configuration tsconfig racine :

```json
{
  "compilerOptions": {
    "strict": true,
    "moduleResolution": "nodenext",
    "module": "esnext",
    "target": "ES2022",
    "declaration": true,
    "esModuleInterop": false
  },
  "references": [{ "path": "packages/core" }]
}
```

### Validation de schéma

**zod v4** stricte.

- Types générés via `z.infer<typeof schema>`
- Messages d'erreur exploitables via `z.prettifyError()`
- Zéro codegen
- `.strict()` sur chaque objet : clé inconnue = erreur
- Parsing YAML via `yaml` package (ISC license)

Cas d'usage : parsing et validation `agent.yaml` v2.

### Tests

**vitest** comme runner.

- Exécution rapide (esbuild native)
- Snapshots, table-driven tests
- Coverage via `@vitest/coverage-v8` >= 80% sur core
- Matrice : local (Node 26) + CI (Node 20 + 26)

Aucun mock : tests exercent vraies implémentations (age-encryption réel, FS réel).

### Linting et formatage

**ESLint flat config** avec `@eslint/js` + `typescript-eslint`.

Configuration en `eslint.config.js` (pas de `.eslintrc`), cible ES2022.

**Prettier** pour formatage uniforme. Semi-colons obligatoires, quotes doubles, trailing commas, print-width 100.

Vérification `pnpm format:check` ; écriture `pnpm format`.

### Secrets

**gitleaks v8.24.3** en CI.

- `pnpm scan:secrets` → gitleaks si disponible, sinon fallback regex
- Fallback refusé en CI (`process.env.CI === '1'` → exit 1)
- Fail-closed : aucun secret ne doit passer
- Avertissement si gitleaks absent localement

Patterns additionnels :

- Vault refs `$[A-Z][A-Z0-9_]*` non littéraux
- Age public keys (début par `age1`)
- Tokens JWT (regex simple)

### Scanning de compétences

**scripts/scan-skills.mjs** : squelette en phase 0.

- Porte pour SkillSpector (phase 4)
- Validate `pack: { method, roles, quality, humanize, local }`
- Rejet des packs rouges de stack.lock.json
- À la phase 4, intégration complète des mécanismes de scanning

## Directive utilisateur intégrée

**Exécution CLI Claude Code uniquement, pas d'API key.**

Remplace toute spécification d'API key Anthropic. Chaque agent est un utilisateur Claude Code distinct, authentifié via abonnement. Le schema v2 inclut uniquement :

```yaml
accounts:
  claude:
    config_dir: /path/to/CLAUDE_CONFIG_DIR
```

**Pas de `accounts.anthropic` ou `API_KEY`.** Directive prioritaire.

## Conséquences

### Positives

- **Type-safety** : coût cognitif réduit pour evolutions futures
- **Reproductibilité** : pnpm-lock.yaml garantit versions exacts
- **Fail-closed** : zod strict, gitleaks fail-closed
- **Performance** : vitest + esbuild rapides
- **Pas de dépendances de build** : tsc suffit, aucun bundler en phase 0
- **Compliance** : CLI Code subscription gate, pas d'API key dispersée
- **Audit** : ESLint + Prettier + format uniforme

### Négatives

- **Courbe d'apprentissage** : TypeScript strict, ESM, project references
- **Versioning** : gitleaks doit être installé en CI (automatisé via script)
- **Absence de bundler** : limité à NodeNext/ESM natif jusqu'à phase 1+

### Risques mitigés

- **API age-encryption différente** : lire les types dans `node_modules` avant usage
- **zod v4 breaking change** : épinglage exact en stack.lock.json
- **Node version mismatch** : CI matrice 20 + 26
- **gitleaks absent** : fallback regex + avertissement

## Alternatives rejetées

- **Yarn workspaces** : performances inférieures, résolution moins prévisible
- **CommonJS** : CJS-to-ESM interop complexe, dépendances doubles
- **TypeScript loose** : type-safety insuffisant pour audit trail
- **Esbuild bundler** : phase 0 sans bundler = simplification
- **Anthropic API key** : directive utilisateur obligatoire
- **jest** : plus lent que vitest sur ce projet
- **Rome/Biome** : ESLint + Prettier stables et simples

## Révisions

- 2026-09-05 : ADR initiale, intégration directive CLI Code, fail-closed gitleaks
