/**
 * Read-only smoke test against the user's own LIVE `aziz dashboard`
 * instance (started separately, outside this suite). No mutation is ever
 * sent: a route guard fails the test the instant a non-GET request leaves
 * the page, and every flow exercised here is a pure navigation/read.
 *
 * Skips loudly (not silently) if the live instance isn't reachable -- this
 * spec is meant to run against a human's real dashboard, not a fixture.
 *
 * ONE UI. Lot 2 finished the React migration and the pre-React page (and its
 * `/legacy` route) is gone, so this is a single suite against a single
 * dashboard. Everything is asserted through ROLE and TEXT selectors
 * (`getByRole`, `getByText`) rather than `#id` / `.class` hooks: the React
 * tree exposes no stable ids, and role-based selectors are what keeps this
 * spec from re-breaking on every markup change.
 *
 * PREREQUISITE: the UI is a BUILT bundle. Run `pnpm ui:build` (or
 * `pnpm --filter @aziz/dashboard-ui build`) before this suite, or `GET /`
 * answers a 503 "interface non construite" page and every test fails on it.
 */
import { expect, test, type ConsoleMessage, type Page, type Request } from '@playwright/test';

const LIVE_ORIGIN = process.env.AZIZ_DASHBOARD_ORIGIN ?? 'http://127.0.0.1:4780';
const LIVE_TOKEN = process.env.AZIZ_DASHBOARD_TOKEN ?? 'c3b900ac19b715be027fa55e2923953b';

const LIVE_URL = `${LIVE_ORIGIN}/?token=${LIVE_TOKEN}`;

let liveReachable = true;
let bundleBuilt = true;

test.beforeAll(async ({ request }) => {
  try {
    const res = await request.get(LIVE_URL, { timeout: 5_000 });
    liveReachable = res.status() !== 0;
    // 503 is the server's explicit "the front-end bundle is not built" answer.
    bundleBuilt = res.ok();
    if (!res.ok() && res.status() !== 503) liveReachable = false;
  } catch {
    liveReachable = false;
    bundleBuilt = false;
  }
  if (!liveReachable) {
    // eslint-disable-next-line no-console
    console.warn(
      `SKIP (loud): live dashboard at ${LIVE_ORIGIN} did not respond -- ` +
        'run `aziz dashboard` first if you want this spec to execute.',
    );
  } else if (!bundleBuilt) {
    // eslint-disable-next-line no-console
    console.warn(
      'SKIP (loud): the dashboard answered 503 on / -- the front-end bundle is not built. ' +
        'Run `pnpm ui:build` first.',
    );
  }
});

interface Violation {
  kind: string;
  detail: string;
}

/**
 * Routes a LIVE dashboard may legitimately answer 404 on: additive ones a
 * running server predates until the operator restarts it.
 *
 * The bundle is built from this working tree; the server behind
 * `LIVE_ORIGIN` is whatever process the operator started, possibly hours or
 * days ago. A newer front-end asking an older server for a route it does not
 * have yet is EXACTLY the backward-compatibility contract this lot is
 * supposed to honour ("l'UI ne doit pas crasher face à un serveur plus
 * ancien"), so a 404 on one of these is the contract working, not a defect.
 *
 * Scoped as narrowly as possible on purpose: any other 4xx/5xx, on any other
 * path, still fails the suite. When the live server is restarted on this
 * build, these stop appearing on their own.
 */
const ADDITIVE_ROUTE_PATTERNS: readonly RegExp[] = [
  /\/api\/admin\/audit(\?|$)/,
  /\/api\/agents\/[^/]+\/now(\?|$)/,
  /\/api\/admin\/persona\/history/,
  // Lot « Utilisateurs & rôles ». A server without `/api/me` has no roles at
  // all -- one shared token, every holder an admin -- and the bundle falls
  // back to exactly that identity rather than showing an error page. This
  // entry is what proves that fallback works against a REAL older server.
  /\/api\/me(\?|$)/,
  // Same lot: with no `/api/me`, the bundle falls back to `admin`, so the
  // « Utilisateurs » card asks for a list the older server has no route for.
  /\/api\/admin\/users(\?|$)/,
  // Lot 4 « workflows ». `/api/workflows` and `/api/workflows/runs` existed
  // from lot 2; everything BELOW them is new, and a server started before
  // this build answers 404 on each. That is the tolerance the lot is required
  // to have (« routes absentes → carte "fonction indisponible" »), so the
  // page must render — which is what the two workflow tests assert — while
  // the request itself is excused here.
  //
  // Deliberately NOT excusing `/api/workflows` or `/api/workflows/runs`: a
  // 404 on either of those against a lot-2-or-later server would be a real
  // regression, and this list must not hide it.
  /\/api\/workflows\/(upcoming|examples)(\?|$)/,
  /\/api\/workflows\/[^/]+\/history/,
  /\/api\/workflows\/runs\/[^/]+\/events(\?|$)/,
];

function isAdditiveRoute404(status: number, url: string): boolean {
  return status === 404 && ADDITIVE_ROUTE_PATTERNS.some((pattern) => pattern.test(url));
}

/** Install cross-cutting listeners (console errors, page errors, >=400 responses, non-GET guard) on `page`. */
function watch(page: Page): { violations: Violation[] } {
  const state = { violations: [] as Violation[] };
  /** URLs whose 404 was excused above, so the browser's own console echo of them is excused too. */
  const excused404 = new Set<string>();

  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    // Chromium logs "Failed to load resource: ... 404" for the SAME response
    // the handler below already decided was legitimate. Counting it here
    // would turn one excused 404 into an unexcused console error.
    const text = msg.text();
    if (
      /Failed to load resource: the server responded with a status of 404/.test(text) &&
      [...excused404].some((url) => msg.location().url === url)
    ) {
      return;
    }
    state.violations.push({ kind: 'console.error', detail: text });
  });
  page.on('pageerror', (err: Error) => {
    state.violations.push({ kind: 'pageerror', detail: err.message });
  });
  page.on('response', (res) => {
    if (!res.url().startsWith(LIVE_ORIGIN) || res.status() < 400) return;
    if (isAdditiveRoute404(res.status(), res.url())) {
      excused404.add(res.url());
      return;
    }
    state.violations.push({ kind: 'http>=400', detail: `${String(res.status())} ${res.url()}` });
  });
  page.on('request', (req: Request) => {
    if (req.url().startsWith(LIVE_ORIGIN) && req.method() !== 'GET') {
      state.violations.push({
        kind: 'MUTATION-GUARD',
        detail: `${req.method()} ${req.url()} -- this spec is read-only, mutations are forbidden`,
      });
    }
  });

  return state;
}

/** Fail the test immediately with every violation collected so far, if any. */
function assertClean(state: { violations: Violation[] }): void {
  if (state.violations.length > 0) {
    const detail = state.violations.map((v) => `[${v.kind}] ${v.detail}`).join('\n');
    throw new Error(
      `Live smoke spec collected ${String(state.violations.length)} violation(s):\n${detail}`,
    );
  }
}

/**
 * Settled when nothing is still declaring itself busy.
 *
 * Every loading surface in the app renders `LoadingRows`, which sets
 * `aria-busy="true"` -- including the `<Suspense>` fallback each lazily
 * loaded route chunk shows while it downloads. So this is one assertion for
 * the whole app instead of a list of skeleton class names that drifts.
 */
async function waitForLoaded(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      for (const el of document.querySelectorAll('[aria-busy="true"]')) {
        const rect = (el as HTMLElement).getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) return false;
      }
      return true;
    },
    { timeout: 20_000 },
  );
}

/** Navigate by the hash router and wait for the destination to settle. */
async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await page.waitForTimeout(50);
  await waitForLoaded(page);
}

/** Every route the sidebar can reach, in nav order. */
const ROUTES = [
  '#/overview',
  '#/agents',
  '#/work',
  '#/approvals',
  '#/costs',
  '#/supervision',
  '#/system',
] as const;

test.describe('AZIZ dashboard -- LIVE smoke (read-only)', () => {
  test.beforeEach(function (this: unknown) {
    test.skip(!liveReachable, 'live dashboard not reachable');
    test.skip(!bundleBuilt, 'front-end bundle not built (`pnpm ui:build`)');
  });

  test('overview: KPIs, Claude card, event feed and fleet health all carry real data', async ({
    page,
  }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await waitForLoaded(page);

    // The four KPI cards, found by their visible French titles.
    for (const title of ['Agents', 'Approbations', 'Dépense', 'Alertes critiques']) {
      await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
    }

    await expect(page.getByRole('heading', { name: 'Claude Code' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Derniers événements' })).toBeVisible();

    const fleet = page.getByRole('heading', { name: 'Santé de la flotte' });
    await expect(fleet).toBeVisible();
    // One row per live agent, plus the header row.
    const fleetRows = page.locator('table tbody tr');
    await expect(fleetRows.first()).toBeVisible({ timeout: 15_000 });

    assertClean(state);
  });

  test('agents: the roster lists the live agents and one can be selected', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/agents');

    const roster = page.getByRole('list', { name: 'Liste des agents' });
    await expect(roster).toBeVisible();
    const items = roster.getByRole('listitem');
    await expect(items.first()).toBeVisible({ timeout: 15_000 });

    // Selecting the first agent puts it in the URL and opens its detail pane.
    const firstLink = roster.getByRole('link').first();
    // The row carries an avatar and a status dot besides the name, so read the
    // NAME, not the row's whole text.
    const agentName = (
      (await firstLink.getByTestId('roster-agent-name').textContent()) ?? ''
    ).trim();
    await firstLink.click();
    await waitForLoaded(page);
    await expect(page).toHaveURL(new RegExp(`#/agents/${encodeURIComponent(agentName)}`));
    await expect(page.getByRole('heading', { name: agentName, exact: true })).toBeVisible();

    assertClean(state);
  });

  test.describe('agent detail: all 6 tabs render', () => {
    let agentName: string;

    test.beforeEach(async ({ page }) => {
      await page.goto(LIVE_URL);
      await gotoHash(page, '#/agents');
      const firstLink = page
        .getByRole('list', { name: 'Liste des agents' })
        .getByRole('link')
        .first();
      agentName = ((await firstLink.getByTestId('roster-agent-name').textContent()) ?? '').trim();
      await firstLink.click();
      await waitForLoaded(page);
    });

    for (const tab of [
      'Aperçu',
      'Activité',
      'Configuration',
      'Politique',
      'Prompt système',
      'Avancé',
    ]) {
      test(`the "${tab}" tab opens and settles`, async ({ page }) => {
        const state = watch(page);
        await page.getByRole('tab', { name: tab }).click();
        await waitForLoaded(page);
        // The selected tab is the one Radix marks selected, and its panel is live.
        await expect(page.getByRole('tab', { name: tab })).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByRole('tabpanel')).toBeVisible();
        expect(agentName.length).toBeGreaterThan(0);
        assertClean(state);
      });
    }
  });

  /**
   * Lot « Console temps réel », against the operator's LIVE dashboard.
   *
   * The live instance serves whatever bundle was last built and deployed
   * there, which is routinely older than the working tree — this suite is
   * explicitly read-only and must not restart it. So a live dashboard without
   * the tab is not a failure, it is an instance predating the lot, and it
   * SKIPS LOUDLY (the convention this whole file already uses for "the thing
   * under test is not reachable") rather than reporting a bug that is not one.
   *
   * When the tab IS there, what is asserted is that it opens, settles and
   * raises no console error — never that it shows a given line: a live agent
   * that happens to be idle legitimately has nothing to say.
   */
  test.describe('agent detail: the Console tab', () => {
    test('opens and settles, or says the live instance predates the lot', async ({ page }) => {
      await page.goto(LIVE_URL);
      await gotoHash(page, '#/agents');
      const firstLink = page
        .getByRole('list', { name: 'Liste des agents' })
        .getByRole('link')
        .first();
      await firstLink.click();
      await waitForLoaded(page);

      const consoleTab = page.getByRole('tab', { name: 'Console' });
      if ((await consoleTab.count()) === 0) {
        // eslint-disable-next-line no-console
        console.warn(
          'SKIP (loud): the live dashboard has no « Console » tab — it is serving a bundle ' +
            'built before the lot « Console temps réel ». Rebuild and redeploy it to exercise ' +
            'this test against the live instance.',
        );
        test.skip();
        return;
      }

      const state = watch(page);
      await consoleTab.click();
      await waitForLoaded(page);
      await expect(consoleTab).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel')).toBeVisible();
      // The stream either connects or says why; either way the pane renders.
      await expect(page.getByTestId('console-output')).toBeVisible({ timeout: 20_000 });
      assertClean(state);
    });
  });

  /* ---------------------------------------------------- lot 2 sections --- */

  test('work: the six kanban columns render and carry task cards', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/work');

    // Scoped to <main>: the shell's breadcrumb <h1> carries the same word.
    await expect(
      page.getByRole('main').getByRole('heading', { name: 'Travail', exact: true }),
    ).toBeVisible();
    // Each column is a <section aria-label="…"> -- i.e. an accessible region.
    // "terminée" is a real column now, fed by `?include=done`.
    for (const column of ['backlog', 'prête', 'en cours', 'en revue', 'bloquée', 'terminée']) {
      await expect(page.getByRole('region', { name: column, exact: true })).toBeVisible();
    }
    // At least one real task card on the live board.
    await expect(page.locator('article').first()).toBeVisible({ timeout: 15_000 });

    assertClean(state);
  });

  test('approvals: the pending panel and the history table both render', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/approvals');

    await expect(page.getByRole('heading', { name: 'En attente' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Historique' })).toBeVisible();

    const historyRows = page.locator('table tbody tr');
    await expect(historyRows.first()).toBeVisible({ timeout: 15_000 });

    assertClean(state);
  });

  test('costs: the stacked chart renders bars, and budgets render', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/costs');

    await expect(page.getByRole('heading', { name: /Dépense par jour/ })).toBeVisible();
    await expect(page.locator('svg[role="img"] rect').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Répartition' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Budgets' })).toBeVisible();

    assertClean(state);
  });

  test('supervision: the watch timeline has at least one item, journal and evals render', async ({
    page,
  }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/supervision');

    await expect(page.getByRole('heading', { name: 'Superviseur' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Derniers événements' })).toBeVisible();
    await expect(page.locator('ol li').first()).toBeVisible({ timeout: 15_000 });

    await expect(page.getByRole('heading', { name: 'Journal', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Évaluations récentes' })).toBeVisible();

    assertClean(state);
  });

  test('système: health, services, alerts and the access cards render', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/system');

    await expect(page.getByRole('heading', { name: 'Santé', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Services' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Alertes', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Agents archivés' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Thème' })).toBeVisible();
    // The token is rotated from the CLI, never from here.
    await expect(page.getByText('aziz dashboard rotate-token')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Journal d’audit' })).toBeVisible();

    assertClean(state);
  });

  /**
   * Workflows (lot 4). READ-ONLY, like everything in this file: the page is
   * opened and left alone. It must render on the live fleet whether or not a
   * definition has ever been installed there — an installation with none gets
   * the empty state, one that predates lot 4's server gets the « fonction
   * indisponible » card, and NEITHER is a console error.
   */
  test('workflows: la page se charge sans erreur, avec ou sans définition installée', async ({
    page,
  }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/workflows');

    // `level: 1` is the shell's breadcrumb; the card's own <h2> carries the
    // same word, so an unqualified role selector matches two elements.
    await expect(page.getByRole('heading', { level: 1, name: 'Workflows' })).toBeVisible();
    // One of the three legitimate outcomes, and no third state in between.
    await expect(
      page
        .getByTestId('workflow-row')
        .first()
        .or(page.getByText('Aucun workflow installé.', { exact: false }))
        .or(page.getByText('Fonction indisponible sur ce serveur.', { exact: false })),
    ).toBeVisible({ timeout: 20_000 });

    assertClean(state);
  });

  test('workflows: le graphe ne déborde pas la page à 390 px', async ({ page }) => {
    const state = watch(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/workflows');

    // The DAG and the runs table both live inside their own `overflow-x-auto`
    // box, so a wide graph scrolls in place instead of widening the document.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);

    assertClean(state);
  });

  /* --------------------------------------------------------- the shell --- */

  test('theme toggle switches the light/dark class on <html>', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await waitForLoaded(page);

    const html = page.locator('html');
    await page.getByRole('radio', { name: 'Thème clair' }).first().click();
    await expect(html).not.toHaveClass(/dark/);
    await page.getByRole('radio', { name: 'Thème sombre' }).first().click();
    await expect(html).toHaveClass(/dark/);

    assertClean(state);
  });

  test('sidebar collapses and expands, and remembers it', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await waitForLoaded(page);

    const collapse = page.getByRole('button', { name: 'Replier la navigation' });
    await expect(collapse).toBeVisible();
    await collapse.click();

    const expand = page.getByRole('button', { name: 'Déplier la navigation' });
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(collapse).toBeVisible();

    assertClean(state);
  });

  test('the sidebar links to every section, and to nothing else', async ({ page }) => {
    const state = watch(page);
    await page.goto(LIVE_URL);
    await waitForLoaded(page);

    const nav = page.getByRole('navigation', { name: 'Navigation principale' });
    for (const label of [
      "Vue d'ensemble",
      'Agents',
      'Travail',
      'Approbations',
      'Workflows',
      'Coûts',
      'Supervision',
      'Système',
    ]) {
      await expect(nav.getByRole('link', { name: label })).toBeVisible();
    }
    // The pre-React dashboard is gone: no link may still point at it.
    await expect(nav.getByRole('link', { name: 'Ancien tableau de bord' })).toHaveCount(0);

    assertClean(state);
  });

  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 1920, height: 1080 },
  ]) {
    test(`responsive: no horizontal scroll at ${String(viewport.width)}x${String(viewport.height)}`, async ({
      page,
    }) => {
      const state = watch(page);
      await page.setViewportSize(viewport);
      await page.goto(LIVE_URL);
      await waitForLoaded(page);

      const overflow = await page.evaluate(
        () => document.scrollingElement!.scrollWidth <= window.innerWidth,
      );
      expect(overflow).toBe(true);

      assertClean(state);
    });
  }

  /**
   * Audit bug 10: the agent tab strip is wider than a phone. Because
   * `TabsList` is `inline-flex` (width = content), letting it wrap pushed the
   * whole page 46px wide at 390px. The strip scrolls now, so the PAGE must
   * not.
   */
  test('responsive: the agent Politique tab does not scroll the page at 390px', async ({
    page,
  }) => {
    const state = watch(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/agents');

    const firstAgent = page.getByRole('main').getByRole('link').first();
    await expect(firstAgent).toBeVisible({ timeout: 15_000 });
    await firstAgent.click();
    await waitForLoaded(page);

    await page.getByRole('tab', { name: 'Politique' }).click();
    await waitForLoaded(page);

    const noOverflow = await page.evaluate(
      () => document.scrollingElement!.scrollWidth <= window.innerWidth,
    );
    expect(noOverflow).toBe(true);

    assertClean(state);
  });

  /**
   * The CSP is strict: `script-src` is a per-request nonce only, and
   * `style-src` is `'self' 'nonce-<n>'` with NO `'unsafe-inline'`. That only
   * holds because (a) Tailwind is a real CSS file we serve, (b) React applies
   * `style={{...}}` through CSSOM, which CSP does not govern, and (c)
   * `main.tsx` hands the nonce to `get-nonce` so `react-remove-scroll`'s
   * runtime `<style>` (Radix Dialog/Select/DropdownMenu scroll lock) carries
   * it.
   *
   * It must ALSO hold for every lazily loaded route chunk: each page is a
   * `React.lazy` import, so its script element is injected at runtime by the
   * module loader rather than stamped into the served HTML. Hence the walk
   * over all seven routes -- a chunk loading without a nonce would be refused
   * by the browser and logged here.
   */
  test('no CSP violations on any route, including lazily loaded chunks and a Radix overlay', async ({
    page,
  }) => {
    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content Security Policy/.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });
    await page.goto(LIVE_URL);
    await waitForLoaded(page);

    for (const route of ROUTES) {
      await gotoHash(page, route);
    }

    // A dropdown menu is the cheapest way to exercise the scroll-lock <style>.
    await gotoHash(page, '#/agents');
    const more = page.getByRole('button', { name: "Plus d'actions" }).first();
    if (await more.isVisible()) {
      await more.click();
      await expect(page.getByRole('menu')).toBeVisible();
      await page.keyboard.press('Escape');
    }

    expect(cspErrors).toHaveLength(0);
  });

  test('the served index.html carries one fresh nonce and no leftover placeholder', async ({
    request,
  }) => {
    const res = await request.get(LIVE_URL);
    expect(res.ok()).toBe(true);
    const html = await res.text();
    expect(html).not.toContain('__AZIZ_CSP_NONCE__');

    const nonces = [...html.matchAll(/nonce="([^"]+)"/g)].map((m) => m[1]);
    expect(nonces.length).toBeGreaterThan(0);
    expect(new Set(nonces).size).toBe(1);

    const csp = res.headers()['content-security-policy'] ?? '';
    expect(csp).toContain(`script-src 'nonce-${String(nonces[0])}'`);
    expect(csp).not.toContain("'unsafe-inline'");
  });
});

/**
 * Audit fix, read-only: several agents of a real fleet routinely watch ONE
 * repository, so `/api/github/prs` returns the same pull request once per
 * agent. The overview must fold those into a single row.
 */
test.describe('AZIZ dashboard -- open pull requests are deduplicated (audit bug 4)', () => {
  test.beforeEach(function (this: unknown) {
    test.skip(!liveReachable || !bundleBuilt, 'live dashboard not reachable / bundle not built');
  });

  test('lists each pull request once, with one CI banner', async ({ page }) => {
    await page.goto(LIVE_URL);
    await gotoHash(page, '#/overview');

    // The overview is the only surface carrying pull-request links, so the
    // page itself is the right scope -- and a scope that survives restyling
    // of the card, unlike a structural `div` selector.
    await expect(
      page.getByRole('main').getByRole('heading', { name: 'Pull requests', exact: true }),
    ).toBeVisible({ timeout: 15_000 });

    // Every PR link is a repo+number URL; the same one must not appear twice.
    const hrefs = await page
      .getByRole('main')
      .locator('a[href*="/pull/"]')
      .evaluateAll((nodes) => nodes.map((n) => (n as HTMLAnchorElement).href));
    expect(new Set(hrefs).size).toBe(hrefs.length);

    // And the "CI en échec" warning is stated once, not once per agent.
    const banners = await page
      .getByRole('main')
      .getByText(/Au moins une PR a une CI en échec/)
      .count();
    expect(banners).toBeLessThanOrEqual(1);
  });
});
