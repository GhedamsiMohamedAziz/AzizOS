import { defineConfig } from 'vitest/config';

/**
 * Test files that spawn real `claude` sessions on the shared subscription.
 * They live in their own project with fileParallelism disabled: at most ONE
 * claude session runs at a time, so the flagship e2e can't flake against
 * five sibling sessions racing the same account's rate limit. Coverage is
 * merged across projects by vitest, so thresholds still see the whole suite.
 */
const CLAUDE_SUITES = [
  'packages/agent-host/src/claude-cli-backend.test.ts',
  'packages/agent-host/src/runtime.test.ts',
  'packages/agent-host/src/runtime-ambient.test.ts',
  'packages/agent-host/src/runtime-enqueue-drain.test.ts',
  'packages/agent-host/src/e2e.test.ts',
  'packages/agent-host/src/autonomy-e2e.test.ts',
  'packages/agent-host/src/autonomy-company-e2e.test.ts',
  'packages/agent-host/src/retro.test.ts',
  'packages/agent-host/src/phase3-e2e.test.ts',
  'packages/agent-host/src/phase4-e2e.test.ts',
  'packages/agent-host/src/skills-e2e.test.ts',
  // Lot « jeton hors de l'environnement du modele » : rejeu du scenario C1
  // contre de vraies sessions (le modele execute vraiment `env`).
  'packages/agent-host/src/token-fd-e2e.test.ts',
  'packages/cli/src/evals-cli.test.ts',
  // Phase 5, lot E: runs the whole `gate 3 agents` demo as a child process —
  // several real sessions on the shared subscription, one after the other.
  'packages/cli/src/startup-demo-e2e.test.ts',
  'packages/evals/test/runner.test.ts',
];

export default defineConfig({
  test: {
    projects: [
      {
        // The architecture tests (ARCHITECTURE.md §5): package graph, size
        // ratchet, SQLite openers, `process.env` readers. Free, fast, never
        // gated -- they are the one suite that must be green everywhere.
        test: {
          name: 'architecture',
          include: ['architecture/*.test.ts'],
        },
      },
      {
        test: {
          name: 'unit',
          include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
          exclude: [...CLAUDE_SUITES, '**/node_modules/**'],
        },
      },
      {
        test: {
          name: 'claude-serial',
          include: CLAUDE_SUITES,
          fileParallelism: false,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: [
        '**/*.test.ts',
        // - packages/dashboard-ui is the React front-end bundle. It has no
        //   vitest suite by design: it runs in a browser, and it IS exercised
        //   for real by the Playwright suite (`pnpm --filter @aziz/web e2e`)
        //   against a real dashboard serving a real build. Counting its
        //   modules here would measure browser code with a Node runner and
        //   drag the thresholds down for coverage no vitest test can produce.
        'packages/dashboard-ui/src/**',
        // Exercised for real, but invisible to v8 attribution:
        // - server-main.ts runs as a child process in its integration tests
        // - slack-port.ts live paths require Slack tokens (gated live suite);
        //   its pure logic (translate/shouldDeliver/manifest) IS measured.
        'packages/agent-host/src/mcp/server-main.ts',
        // - company-server-main.ts ("azizco") is the same case as
        //   server-main.ts above: it runs as a child process spawned by the
        //   `claude` CLI, and IS exercised for real (a task really moves in a
        //   real company database) by autonomy-e2e.test.ts — which v8 cannot
        //   attribute back to this process.
        'packages/agent-host/src/mcp/company-server-main.ts',
        // - skills-server-main.ts ("azizsk") is the same case again: it runs
        //   as a child process spawned by the `claude` CLI, and IS exercised
        //   for real by skills-e2e.test.ts (a real session really calls
        //   mcp__azizsk__skill_acquire and a skill really lands on disk) —
        //   which v8 cannot attribute back to this process. Every decision it
        //   could make lives in skills/acquirer.ts, measured.
        'packages/agent-host/src/mcp/skills-server-main.ts',
        'packages/agent-host/src/slack/slack-port.ts',
        // - agent-host/main.ts is the process shell (env, signals, stdin
        //   loop, exit codes). It IS exercised for real, as a detached child
        //   process, by the `aziz deploy --local` / `aziz stop` lifecycle
        //   test — which v8 cannot attribute back to this process. Every
        //   decision it makes lives in host-config.ts / runtime.ts, both
        //   measured.
        'packages/agent-host/src/main.ts',
        // - cli/commands/chat.ts spawns the host and drives a readline REPL
        //   bound to process.stdin; there is no TTY in a vitest worker, and
        //   faking one would mean mocking the very thing under test. The
        //   equivalent spawn path (deploy.ts) IS measured end to end.
        'packages/cli/src/commands/chat.ts',
        // - azizd/main.ts is the process shell (env, signals, exit codes),
        //   same reasoning as agent-host/main.ts above: exercised for real,
        //   as a detached child process, by the azizd CLI lifecycle test.
        'packages/azizd/src/main.ts',
      ],
      // Thresholds are enforced where the FULL suite can run (a machine with
      // a subscription-logged-in claude CLI and Docker). CI has no Claude
      // credentials, so its gated integration suites skip and mechanical
      // coverage drops; CI sets AZIZ_RELAX_COVERAGE=1 (see ci.yml) instead of
      // us faking the tests. Never set this locally.
      thresholds: process.env['AZIZ_RELAX_COVERAGE']
        ? undefined
        : {
            statements: 80,
            branches: 80,
            functions: 80,
            lines: 80,
          },
    },
  },
});
