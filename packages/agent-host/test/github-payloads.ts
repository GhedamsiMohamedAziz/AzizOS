/**
 * Real GitHub REST payloads, recorded once from `api.github.com` (phase 3,
 * lot G).
 *
 * These are NOT hand-written fakes and there is NO local HTTP server anywhere
 * near them: every object below is the verbatim response GitHub returned,
 * trimmed to the fields `autonomy.ts` and `watchers.ts` actually read. They
 * exist so the *pure* mapping functions (`issueToCandidate`,
 * `ciFailureToCandidate`, `mapIssueToEvent`, `mapCheckRunToEvent`) can be
 * exercised against real API shapes without spending an API call — the live
 * REST path itself is proven for real, against the real repository, by
 * `phase3-e2e.test.ts`.
 *
 * Provenance:
 *
 * - `ISSUES_ASSIGNED` — `GET /repos/GhedamsiMohamedAziz/aziz-test-playground
 *   /issues?assignee=GhedamsiMohamedAziz&state=open` (a plain issue, and a
 *   pull request carrying the `pull_request` marker: GitHub really does
 *   return PRs from the issues endpoint, which is why the mapper filters).
 * - `OWN_PULLS` — `GET /repos/GhedamsiMohamedAziz/aziz-test-playground
 *   /pulls?state=open`.
 * - `THIRD_PARTY_PULL` — one open PR of the public `vitest-dev/vitest`, i.e.
 *   a PR whose `user.login` is somebody else.
 * - `CHECK_RUNS` — `GET /repos/vitest-dev/vitest/commits/<sha>/check-runs`
 *   for that PR's head commit: a real mixed run set with real failures.
 *
 * The recorded artefacts of the playground repository (issue #31, PR #32,
 * branch `aziz-e2e-record-pr`) were closed and deleted after recording.
 */

/** The GitHub login every recorded payload is scoped to. */
export const RECORDED_LOGIN = 'GhedamsiMohamedAziz';

/** The repository slug the playground payloads came from. */
export const RECORDED_REPO = 'GhedamsiMohamedAziz/aziz-test-playground';

/** `GET /repos/{repo}/issues?assignee=…&state=open` — one issue, one PR. */
export const ISSUES_ASSIGNED = [
  {
    id: 5358016296,
    number: 32,
    title: 'aziz-e2e-record-pr',
    body: 'Recording pulls payload. Closes #31',
    html_url: 'https://github.com/GhedamsiMohamedAziz/aziz-test-playground/pull/32',
    pull_request: {
      url: 'https://api.github.com/repos/GhedamsiMohamedAziz/aziz-test-playground/pulls/32',
    },
  },
  {
    id: 5358014942,
    number: 31,
    title: 'aziz-e2e-record-payload',
    body: 'Payload recording.',
    html_url: 'https://github.com/GhedamsiMohamedAziz/aziz-test-playground/issues/31',
  },
] as const;

/** `GET /repos/{repo}/pulls?state=open` — the agent's own open PR. */
export const OWN_PULLS = [
  {
    number: 32,
    title: 'aziz-e2e-record-pr',
    body: 'Recording pulls payload. Closes #31',
    html_url: 'https://github.com/GhedamsiMohamedAziz/aziz-test-playground/pull/32',
    user: {
      login: 'GhedamsiMohamedAziz',
    },
    head: {
      sha: '8ed1d95feb175ffae118b5d6670287237655f5e8',
    },
  },
] as const;

/** One open PR of `vitest-dev/vitest`: a PR the agent does NOT own. */
export const THIRD_PARTY_PULL = {
  number: 11125,
  title: 'fix(ui): fix explorer file summary count',
  body: "### Description\r\n\r\n- closes https://github.com/vitest-dev/vitest/issues/11118\r\n\r\nThere are some oddity in current explorer file summary count. We could interpret the previous approach is intended design, but it looks like unnecessary logic to me. This PR just surfaces the file level summary stats as is to keep the honest number.\r\n\r\n### Please don't delete this checklist! Before submitting the PR, please make sure you do the following:\r\n- [ ] It's really useful if your PR references an issue where it is discussed ahead of time. If the feature is substantial or introduces breaking changes without a discussion, PR might be closed.\r\n- [ ] Ideally, include a test that fails without this PR but passes with it.\r\n- [ ] Please, don't make changes to `pnpm-lock.yaml` unless you introduce a new test example.\r\n- [ ] Please check [Allow edits by maintainers](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/allowing-changes-to-a-pull-request-branch-created-from-a-fork) to make review process faster. Note that this option is not available for repositories that are owned by Github organizations.\r\n\r\n### Tests\r\n- [ ] Run the tests with `pnpm test:ci`.\r\n\r\n### Documentation\r\n- [ ] If you introduce new functionality, document it. You can run documentation with `pnpm run docs` command.\r\n\r\n### Changesets\r\n- [x] Changes in changelog are generated from PR name. Please, make sure that it explains your changes in an understandable manner. Please, prefix changeset messages with `feat:`, `fix:`, `perf:`, `docs:`, or `chore:`.\r\n",
  html_url: 'https://github.com/vitest-dev/vitest/pull/11125',
  user: {
    login: 'hi-ogawa',
  },
  head: {
    sha: '344936be9614649bced086b9c62fb3b9482f1be8',
  },
} as const;

/** `GET /repos/vitest-dev/vitest/commits/{sha}/check-runs` — real mixed results. */
export const CHECK_RUNS = [
  {
    id: 100619378389,
    name: 'Merge Reports',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100619378389',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100615492198,
    name: 'zizmor',
    html_url: 'https://github.com/vitest-dev/vitest/runs/100615492198',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100615081897,
    name: 'Browsers: shard 2/2, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100615081897',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100615081860,
    name: 'Test: vite@7, browser, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100615081860',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100615081815,
    name: 'Browsers: shard 1/2, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100615081815',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100615081770,
    name: 'Test: vite@7, e2e, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100615081770',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940249,
    name: 'Test: coverage, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940249',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940164,
    name: 'Test: e2e, node-24, windows-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940164',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940085,
    name: 'Test: e2e, node-24, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940085',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940081,
    name: 'Test: unit, node-26, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940081',
    conclusion: 'failure',
    status: 'completed',
  },
  {
    id: 100614940061,
    name: 'Test: coverage, node-24, windows-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940061',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940041,
    name: 'Test: e2e, node-24, macos-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940041',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940035,
    name: 'Test: coverage, node-26, ubuntu-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940035',
    conclusion: 'success',
    status: 'completed',
  },
  {
    id: 100614940034,
    name: 'Test: unit, node-24, windows-latest',
    html_url: 'https://github.com/vitest-dev/vitest/actions/runs/33744811294/job/100614940034',
    conclusion: 'failure',
    status: 'completed',
  },
] as const;
