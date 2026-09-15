import js from '@eslint/js';
import tseslint from 'typescript-eslint';

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The ONE layering table (`architecture/layers.json`, ARCHITECTURE.md §2).
 * `architecture/package-graph.test.ts` is the rule; this is its editor-time
 * echo, read from the same file so the two cannot disagree.
 */
const LAYERS = JSON.parse(
  readFileSync(join(import.meta.dirname, 'architecture', 'layers.json'), 'utf8'),
).packages;
const ALL_PACKAGES = Object.keys(LAYERS);

function layeringRules() {
  const rules = Object.entries(LAYERS)
    .filter(([pkg]) => pkg !== 'dashboard-ui')
    .map(([pkg, { imports: allowed }]) => {
      const forbidden = ALL_PACKAGES.filter((name) => name !== pkg && !allowed.includes(name));
      return {
        files: [`packages/${pkg}/src/**/*.ts`],
        // Tests may reach a declared devDependency (the real `AdminActions` for
        // the dashboard suite); the architecture test checks that separately.
        ignores: ['**/*.test.ts', '**/*.spec.ts'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              patterns: forbidden.map((name) => ({
                group: [`@aziz/${name}`, `@aziz/${name}/*`],
                message: `@aziz/${pkg} may not import @aziz/${name} (ARCHITECTURE.md §2). Move the code down instead of copying it.`,
              })),
            },
          ],
        },
      };
    });
  rules.push({
    files: ['packages/dashboard-ui/src/**/*.ts', 'packages/dashboard-ui/src/**/*.tsx'],
    rules: {
      // A browser bundle: nothing from Node, and from the server side only
      // the erased `import type` of the API contract (ADR-0019 §4).
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          // `allowTypeImports` is node-level in typescript-eslint: a type-only
          // import matching the `@aziz/web/api` pattern is skipped for EVERY
          // pattern, which is what lets it through the `@aziz/*` ban. (A
          // gitignore-style `!@aziz/web/api` negation would be inert here:
          // `@aziz/*` excludes the parent directory, and nothing under an
          // excluded parent can be re-included.)
          patterns: [
            {
              group: ['node:*'],
              message: 'dashboard-ui runs in a browser; no node:* import.',
            },
            {
              group: ['@aziz/*'],
              message: 'dashboard-ui may only `import type` from @aziz/web/api.',
            },
            {
              group: ['@aziz/web/api'],
              allowTypeImports: true,
              message:
                'dashboard-ui may only `import type` from @aziz/web/api (a value import would pull the Node server into the bundle).',
            },
          ],
        },
      ],
    },
  });
  return rules;
}

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/*.tsbuildinfo',
      'coverage/**',
      // Playwright e2e suite: its own tsconfig (DOM lib) and its own runner
      // (`pnpm --filter @aziz/web e2e`); not part of the tsc -b project graph
      // the root lint's project service resolves against.
      'packages/web/e2e/**',
      'packages/web/playwright.config.ts',
      'packages/web/test-results/**',
      'packages/web/playwright-report/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          // `packages/dashboard-ui/vite.config.ts` is build tooling: it sits
          // outside that package's `tsconfig.json` (which covers `src` only,
          // under DOM/JSX settings it must not impose on a Node config file),
          // so the project service has no program for it and would otherwise
          // fail to parse it at all.
          allowDefaultProject: ['*.config.ts', 'packages/*/vite.config.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
  // Layering from `architecture/layers.json` (the test is the rule; this is
  // the editor-time echo). A package may only import the packages below it
  // -- ARCHITECTURE.md §2, [R-8]. Dynamic `import()` and `require.resolve()`
  // are outside this rule's reach; the architecture test covers them.
  ...layeringRules(),
  {
    files: ['**/*.mjs', '**/*.js'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // Plain Node scripts run by an operator: `scripts/` (supply-chain scans)
    // and `examples/` (the phase-5 demo). They are not part of any tsconfig
    // project, so their Node globals are declared here rather than inferred.
    files: ['scripts/**/*.mjs', 'examples/**/*.mjs'],
    languageOptions: {
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
);
