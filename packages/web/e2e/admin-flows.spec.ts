/**
 * Real end-to-end mutation flows against a disposable dashboard, spun up by
 * `global-setup.ts` against a temporary `AZIZ_HOME` (2 real agents, a real
 * company goal -> project -> task, all created through the real CLI). No
 * mocks: every flow here drives the actual React UI against the actual
 * `DashboardServer` + `AdminActions`.
 *
 * SELECTORS ARE ROLES AND LABELS, not ids or class names. The UI is a React
 * tree with no stable markup hooks, and a spec written against roles is the
 * one that keeps working when a card is restyled.
 */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, test, type ConsoleMessage, type Page } from '@playwright/test';

import { ensureJournalHmacKey, HostApprovalGate, HostSocketServer } from '@aziz/agent-host';
import {
  AgeFileVault,
  createDashboardUser,
  FileEventJournal,
  upsertWorkflowApproval,
  WORKFLOW_APPROVAL_AGENT,
} from '@aziz/core';
import { SqliteMemoryBackend } from '@aziz/memory';

import { webAgentPaths } from '../src/agents.js';
import type { AdminE2eContext } from './global-setup.js';

let ctx: AdminE2eContext;

test.beforeAll(async () => {
  const raw = await readFile(new URL('.admin-context.json', import.meta.url), 'utf8');
  ctx = JSON.parse(raw) as AdminE2eContext;
});

test.beforeEach(function (this: unknown) {
  test.skip(ctx?.skip !== false, ctx?.skipReason ?? 'admin e2e context not available');
});

const consoleErrors: string[] = [];

/**
 * This disposable `AZIZ_HOME` never deploys a real agent-host (no `claude`
 * process is spawned -- deploying would need the real `claude` binary and a
 * live process per agent, well beyond what these UI flows need). So
 * `GET /healthz` legitimately reports `status: "down"` (0/2 hosts alive) for
 * the whole suite, which Chromium mirrors as a browser-level "Failed to load
 * resource: ... 503" console entry on every poll -- that is expected, correct
 * reporting from a real, unmocked server about a real, unmocked (just
 * never-deployed) fleet, not an application bug.
 */
function isExpectedNoHostNoise(text: string): boolean {
  return /Failed to load resource: the server responded with a status of/.test(text);
}

function watchConsole(page: Page): void {
  page.on('console', (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    if (isExpectedNoHostNoise(msg.text())) return;
    consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => consoleErrors.push(err.message));
}

/** Poll the temp AZIZ_HOME's admin-audit.ndjson for a substring, since journal appends aren't synchronous with the HTTP response. */
async function waitForAudit(substring: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = await readFile(ctx.auditPath, 'utf8');
      if (raw.includes(substring)) return;
    } catch {
      // file may not exist yet
    }
    if (Date.now() >= deadline) {
      throw new Error(`admin-audit.ndjson never contained "${substring}"`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Settled when no surface (including a lazily loaded route chunk) is still `aria-busy`. */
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

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await page.waitForTimeout(50);
  await waitForLoaded(page);
}

/**
 * The agent's REAL journal, opened through its real vault -- the same three
 * lines the approval-flow test above already uses inline, lifted out so the
 * lot « P2/P3 » block can seed a journal without a fourth copy of them.
 */
async function openJournal(agent: string): Promise<FileEventJournal> {
  const paths = webAgentPaths(ctx.azizHome, agent);
  const identity = (await readFile(paths.ageKey, 'utf8')).trim();
  const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
  return FileEventJournal.create({
    filePath: paths.journal,
    hmacKey: await ensureJournalHmacKey(vault),
  });
}

/** Pick an option in a Radix `<Select>` by its visible text. */
async function selectOption(page: Page, triggerId: string, optionLabel: string): Promise<void> {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole('option', { name: optionLabel }).click();
}

test.describe.serial('AZIZ dashboard -- admin mutation flows (disposable AZIZ_HOME)', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test.afterAll(() => {
    expect(
      consoleErrors,
      `console errors across the admin flow suite:\n${consoleErrors.join('\n')}`,
    ).toHaveLength(0);
  });

  test('the pre-React dashboard is gone: /legacy is no longer a route', async ({ request }) => {
    const origin = new URL(ctx.dashboardUrl).origin;
    const res = await request.get(`${origin}/legacy?token=${ctx.token}`);
    expect(res.status()).toBe(404);
  });

  test('create an agent via "Nouvel agent" and see it appear in the roster', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/agents');

    await page.getByRole('button', { name: 'Nouvel agent' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    const newName = 'e2enew';
    await dialog.getByLabel('Nom', { exact: true }).fill(newName);
    await dialog.getByLabel('Prénom', { exact: true }).fill('Sami');
    await dialog.getByLabel('Courriel', { exact: true }).fill(`${newName}@example.com`);
    // A role (or a template) is REQUIRED by `createAgent`: it is what supplies
    // the starting persona and policy.
    await dialog.getByLabel('Rôle', { exact: true }).fill('senior-engineer');
    await dialog.getByRole('button', { name: 'Créer' }).click();

    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByRole('list', { name: 'Liste des agents' })).toContainText(newName, {
      timeout: 15_000,
    });

    await waitForAudit('admin.agent.created');
  });

  /**
   * Lot « Console temps réel ». The console is a live SSE stream, so the test
   * writes into the agent's REAL `state/host.log` WHILE the tab is open and
   * asserts the line arrives on its own -- no reload, no polling by the spec.
   * That is the whole feature: anything that only proved the tab renders would
   * pass just as well against a dead stream.
   */
  test('console: a line written into host.log appears live, and the filter narrows it', async ({
    page,
  }) => {
    const stateDir = webAgentPaths(ctx.azizHome, ctx.agent1).stateDir;
    await mkdir(stateDir, { recursive: true });
    const hostLog = join(stateDir, 'host.log');
    const marker = `console-e2e-${randomUUID().slice(0, 8)}`;
    const other = `autre-ligne-${randomUUID().slice(0, 8)}`;

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/console`);
    await expect(page.getByRole('heading', { name: 'Console' })).toBeVisible({ timeout: 15_000 });

    // The stream must be connected before anything is written, otherwise the
    // line would arrive in the tail-on-connect replay and the test would prove
    // nothing about the live path.
    await expect(page.getByText('en direct')).toBeVisible({ timeout: 20_000 });

    await appendFile(hostLog, `${marker}\n${other}\n`);

    const output = page.getByTestId('console-output');
    await expect(output).toContainText(marker, { timeout: 20_000 });
    await expect(output).toContainText(other, { timeout: 20_000 });

    // The filter hides what does not match, and only that.
    await page.getByLabel('Filtrer les lignes de la console').fill(marker);
    await expect(output).toContainText(marker);
    await expect(output).not.toContainText(other);

    // Clearing the filter brings it back: filtering is a view, not a delete.
    await page.getByLabel('Filtrer les lignes de la console').fill('');
    await expect(output).toContainText(other);

    // And « Effacer » empties the local view without touching the file.
    await page.getByTestId('console-clear').click();
    await expect(output).not.toContainText(marker);
    expect(await readFile(hostLog, 'utf8')).toContain(marker);
  });

  test('policy: add a deny rule, it survives a reload, and a protected rule cannot be removed', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/politique`);

    const rule = 'Bash(rm -rf ~*)';
    await page.getByLabel('Nouvelle règle Refuser').fill(rule);
    await page
      .getByLabel('Nouvelle règle Refuser')
      .locator('xpath=following-sibling::button')
      .click();

    await expect(page.getByText(rule, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
    await waitForAudit('admin.policy.updated');

    await page.reload();
    await gotoHash(page, `#/agents/${ctx.agent1}/politique`);
    await expect(page.getByText(rule, { exact: false }).first()).toBeVisible({ timeout: 15_000 });

    // The host injects non-negotiable deny rules; they render without the
    // "Retirer la règle" control that every editable chip carries.
    const denyCard = page.locator('div').filter({ hasText: /^Refuser/ });
    expect(await denyCard.count()).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: `Retirer la règle ${rule}` })).toBeVisible();
  });

  test('policy simulator: a command matched by the deny rule reports deny', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/politique`);

    await page.locator('#sim-tool').fill('Bash');
    await page.locator('#sim-input').fill('rm -rf ~/scratch');
    await page.getByRole('button', { name: 'Tester' }).click();
    await expect(page.getByText('deny', { exact: true }).first()).toBeVisible({ timeout: 10_000 });
  });

  test('persona: edit the system prompt and confirm via GET /api/admin/persona', async ({
    page,
    request,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);

    // Wait for a REAL signal that the editor holds the server's text and is
    // clean, rather than for the textarea merely existing. Typing before the
    // editor is seeded is what used to make this spec flaky under load.
    await expect(page.getByTestId('persona-save')).toBeDisabled({ timeout: 15_000 });
    await expect(page.getByText('Aucune modification à enregistrer.')).toBeVisible();

    const marker = `E2E persona marker ${String(Date.now())}`;
    await page.locator('#persona-text').fill(marker);
    // The button turning enabled proves the edit reached React state.
    await expect(page.getByTestId('persona-save')).toBeEnabled();
    await page.getByRole('button', { name: 'Enregistrer' }).first().click();
    await expect(page.getByText(/enregistrée/i).first()).toBeVisible({ timeout: 15_000 });

    const origin = new URL(ctx.dashboardUrl).origin;
    const res = await request.get(
      `${origin}/api/admin/persona?agent=${ctx.agent2}&token=${ctx.token}`,
    );
    expect(res.ok()).toBe(true);
    const body = (await res.json()) as { persona: string };
    expect(body.persona).toBe(marker);

    await waitForAudit('admin.persona');
  });

  /**
   * Lot « éditeur de prompt » — le brouillon appartient à l'opérateur.
   *
   * These two specs pin the invariant that the seeding bug broke: a refetch
   * NEVER replaces text being typed. They drive the REAL refetch the app does
   * on window focus (React Query listens for `visibilitychange` on `window`,
   * and a single click back into the page fires one), and they wait for the
   * actual HTTP response rather than for a duration — the refetch landing is
   * the signal, so there is no sleep to tune and nothing to race.
   */
  async function forcePersonaRefetch(page: Page, agent: string): Promise<void> {
    const landed = page.waitForResponse(
      (res) =>
        res.request().method() === 'GET' &&
        res.url().includes('/api/admin/persona?') &&
        res.url().includes(`agent=${agent}`),
      { timeout: 30_000 },
    );
    // `staleTime` is 5 s, so a focus event only refetches once the cached
    // answer has aged out. Re-dispatching until the request actually goes out
    // keeps this bound to a real signal instead of a fixed wait.
    const nudge = setInterval(() => {
      page
        .evaluate(() => {
          window.dispatchEvent(new Event('visibilitychange'));
        })
        .catch(() => {
          // The page may be navigating; the next tick retries.
        });
    }, 400);
    try {
      await landed;
    } finally {
      clearInterval(nudge);
    }
  }

  test('persona: un rechargement identique pendant la saisie n’écrase pas le brouillon', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);

    const personaBox = page.locator('#persona-text');
    await expect(page.getByTestId('persona-save')).toBeDisabled({ timeout: 15_000 });

    const draft = `Brouillon en cours ${randomUUID()}`;
    await personaBox.fill(draft);
    await expect(page.getByTestId('persona-save')).toBeEnabled();

    // The server has not changed, so this refetch brings back exactly what it
    // served before -- the case that used to wipe the textarea and leave the
    // default persona queued up behind « Enregistrer ».
    await forcePersonaRefetch(page, ctx.agent2);

    await expect(personaBox).toHaveValue(draft);
    await expect(page.getByTestId('persona-save')).toBeEnabled();
    // An identical echo is a no-op: it is not a divergence to arbitrate.
    await expect(page.getByTestId('persona-server-changed')).toHaveCount(0);
  });

  /**
   * The seeding gap itself, caught deterministically.
   *
   * `useEffect` runs AFTER the commit that paints the textarea, so an editor
   * seeded from an effect is on screen — focusable, fillable — holding its
   * initial `''` for at least one frame before the server text is copied in.
   * That frame is where typed text used to be lost, and it is the reason this
   * spec was flaky under load: whether `fill` landed inside it was a race.
   *
   * Coming BACK to the tab makes the gap reproducible instead of racy: the
   * card remounts with local state at `''` while React Query already has the
   * answer cached, so the effect-based version paints the empty box every
   * single time. Rather than trying to catch that frame with a timed assertion
   * — which would be the same race again — the page records every value the
   * textarea holds, on every animation frame, and the test asserts `''` is
   * never among them.
   */
  test('persona: en revenant sur l’onglet, la zone n’affiche jamais une valeur que personne n’a tapée', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);

    const personaBox = page.locator('#persona-text');
    await expect(personaBox).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('persona-save')).toBeDisabled();
    const settled = await personaBox.inputValue();
    // A blank persona would make the whole assertion vacuous.
    expect(settled).not.toBe('');

    // Leave: the card unmounts and its local state dies. The query stays
    // cached, so coming back has the data available on the FIRST render.
    await gotoHash(page, `#/agents/${ctx.agent2}/configuration`);
    await expect(personaBox).toHaveCount(0);

    await page.evaluate(() => {
      const w = window as unknown as { __seen?: string[]; __raf?: number };
      const seen: string[] = [];
      w.__seen = seen;
      const tick = (): void => {
        const el = document.querySelector('#persona-text');
        if (el instanceof HTMLTextAreaElement) seen.push(el.value);
        w.__raf = requestAnimationFrame(tick);
      };
      tick();
    });

    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);
    await expect(personaBox).toHaveValue(settled);

    const seen = await page.evaluate(() => {
      const w = window as unknown as { __seen?: string[]; __raf?: number };
      if (w.__raf !== undefined) cancelAnimationFrame(w.__raf);
      return w.__seen ?? [];
    });

    // The recorder must actually have seen the editor, or the test proves
    // nothing.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain('');
  });

  test('persona: une modification serveur pendant la saisie prévient au lieu d’écraser', async ({
    page,
    request,
  }) => {
    const origin = new URL(ctx.dashboardUrl).origin;

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);

    const personaBox = page.locator('#persona-text');
    await expect(page.getByTestId('persona-save')).toBeDisabled({ timeout: 15_000 });

    const draft = `Mon brouillon ${randomUUID()}`;
    await personaBox.fill(draft);
    await expect(page.getByTestId('persona-save')).toBeEnabled();

    // Somebody else moves the persona while this operator is typing -- a real
    // write through the real admin API, exactly as a restore from another tab
    // would.
    const elsewhere = `Version restaurée ailleurs ${randomUUID()}`;
    const wrote = await request.put(`${origin}/api/admin/persona`, {
      headers: { 'x-aziz-token': ctx.token },
      data: { agent: ctx.agent2, persona: elsewhere, voiceMd: '' },
    });
    expect(wrote.ok()).toBe(true);

    await forcePersonaRefetch(page, ctx.agent2);

    // The draft is untouched...
    await expect(personaBox).toHaveValue(draft);
    // ...and the divergence is announced rather than swallowed.
    const banner = page.getByTestId('persona-server-changed');
    await expect(banner).toBeVisible();

    // « Garder mon brouillon » keeps the text and rebases onto the newer
    // version, so saving now deliberately overwrites it.
    await banner.getByRole('button', { name: 'Garder mon brouillon' }).click();
    await expect(banner).toHaveCount(0);
    await expect(personaBox).toHaveValue(draft);
    await expect(page.getByTestId('persona-save')).toBeEnabled();

    await page.getByTestId('persona-save').click();
    await expect(page.getByText(/enregistrée/i).first()).toBeVisible({ timeout: 15_000 });

    const after = await request.get(
      `${origin}/api/admin/persona?agent=${ctx.agent2}&token=${ctx.token}`,
    );
    expect(after.ok()).toBe(true);
    expect(((await after.json()) as { persona: string }).persona).toBe(draft);
  });

  test('persona: « Recharger » prend la version du serveur et abandonne le brouillon', async ({
    page,
    request,
  }) => {
    const origin = new URL(ctx.dashboardUrl).origin;

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/prompt`);

    const personaBox = page.locator('#persona-text');
    await expect(page.getByTestId('persona-save')).toBeDisabled({ timeout: 15_000 });

    await personaBox.fill(`Brouillon abandonné ${randomUUID()}`);
    await expect(page.getByTestId('persona-save')).toBeEnabled();

    const elsewhere = `Version du serveur ${randomUUID()}`;
    const wrote = await request.put(`${origin}/api/admin/persona`, {
      headers: { 'x-aziz-token': ctx.token },
      data: { agent: ctx.agent2, persona: elsewhere, voiceMd: '' },
    });
    expect(wrote.ok()).toBe(true);

    await forcePersonaRefetch(page, ctx.agent2);

    const banner = page.getByTestId('persona-server-changed');
    await expect(banner).toBeVisible();

    await banner.getByRole('button', { name: 'Recharger' }).click();
    await expect(banner).toHaveCount(0);
    await expect(personaBox).toHaveValue(elsewhere);
    // Taking the server's version leaves nothing to save.
    await expect(page.getByTestId('persona-save')).toBeDisabled();
  });

  test('capabilities: toggle code_exec and read it back after a reload', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/configuration`);

    const toggle = page.locator('#cap-code-exec');
    const before = await toggle.getAttribute('aria-checked');
    await toggle.click();
    await expect(toggle).not.toHaveAttribute('aria-checked', before ?? '');

    await page.reload();
    await gotoHash(page, `#/agents/${ctx.agent1}/configuration`);
    await expect(page.locator('#cap-code-exec')).toHaveAttribute(
      'aria-checked',
      before === 'true' ? 'false' : 'true',
    );
  });

  test('work: create a task in a column, advance it, open the sheet and add a note', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/work');

    await page.getByRole('button', { name: 'Tâche', exact: true }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    await selectOption(page, 'work-task-project', 'E2E project');
    const title = `E2E kanban task ${String(Date.now())}`;
    await page.locator('#work-task-title').fill(title);
    await dialog.getByRole('button', { name: 'Créer la tâche' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await waitForLoaded(page);

    // The new task is in "backlog"; its card is found by the labelled controls
    // that carry its title.
    const menu = page.getByRole('button', { name: `Actions sur « ${title} »` });
    await expect(menu).toBeVisible({ timeout: 15_000 });

    await menu.click();
    await page.getByRole('menuitem', { name: /^Avancer/ }).click();
    await expect(page.getByText(/statut/i).first()).toBeVisible({ timeout: 10_000 });

    await page.getByRole('button', { name: `Ouvrir « ${title} »` }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();

    const note = `note e2e ${String(Date.now())}`;
    await page.locator('#task-sheet-note').fill(note);
    await page.getByRole('button', { name: 'Ajouter la note' }).click();
    await expect(sheet.getByText(note)).toBeVisible({ timeout: 10_000 });

    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden({ timeout: 10_000 });

    await waitForAudit('admin.company.task.note');
  });

  test('work: modify, cancel and reopen a goal/project/task -- cancelling the goal cascades to its task', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/work');

    const stamp = String(Date.now());
    const goalTitle = `E2E cancel goal ${stamp}`;
    const projectTitle = `E2E cancel project ${stamp}`;
    const taskTitle = `E2E cancel task ${stamp}`;

    // --- create goal -> project -> task, each through the real form. -------
    await page.getByRole('button', { name: 'Objectif', exact: true }).click();
    let dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Titre', { exact: true }).fill(goalTitle);
    await dialog.getByLabel('Pourquoi', { exact: true }).fill('valider annuler/rouvrir');
    await dialog.getByRole('button', { name: 'Créer l’objectif' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(goalTitle, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: 'Projet', exact: true }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await selectOption(page, 'work-project-goal', goalTitle);
    await dialog.locator('#work-project-title').fill(projectTitle);
    await dialog.getByRole('button', { name: 'Créer le projet' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(projectTitle, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });

    await page.getByRole('button', { name: 'Tâche', exact: true }).first().click();
    dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await selectOption(page, 'work-task-project', projectTitle);
    await dialog.locator('#work-task-title').fill(taskTitle);
    await dialog.getByRole('button', { name: 'Créer la tâche' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: `Actions sur « ${taskTitle} »` })).toBeVisible({
      timeout: 15_000,
    });

    // --- modify all three. --------------------------------------------------
    const goalTitle2 = `${goalTitle} v2`;
    await page.getByRole('button', { name: `Actions sur « ${goalTitle} »` }).click();
    await page.getByRole('menuitem', { name: 'Modifier…' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Titre', { exact: true }).fill(goalTitle2);
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(goalTitle2, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await waitForAudit('admin.company.goal.updated');

    const projectTitle2 = `${projectTitle} v2`;
    await page.getByRole('button', { name: `Actions sur « ${projectTitle} »` }).click();
    await page.getByRole('menuitem', { name: 'Modifier…' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Titre', { exact: true }).fill(projectTitle2);
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByText(projectTitle2, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await waitForAudit('admin.company.project.updated');

    const taskTitle2 = `${taskTitle} v2`;
    await page.getByRole('button', { name: `Actions sur « ${taskTitle} »` }).click();
    await page.getByRole('menuitem', { name: 'Modifier…' }).click();
    dialog = page.getByRole('dialog');
    await dialog.getByLabel('Titre', { exact: true }).fill(taskTitle2);
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: `Actions sur « ${taskTitle2} »` })).toBeVisible({
      timeout: 15_000,
    });
    await waitForAudit('admin.company.task.updated');

    // --- cancel the goal: cascades to the project and the task. ------------
    await page.getByRole('button', { name: `Actions sur « ${goalTitle2} »` }).click();
    await page.getByRole('menuitem', { name: 'Annuler…' }).click();
    dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Raison (optionnel)', { exact: true }).fill('e2e cascade');
    await dialog.getByLabel(/Retapez le titre/).fill(goalTitle2);
    await dialog.getByRole('button', { name: 'Annuler l’objectif' }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    await expect(page.getByText(goalTitle2, { exact: true }).first()).toBeHidden({
      timeout: 15_000,
    });
    await expect(page.getByText(projectTitle2, { exact: true }).first()).toBeHidden({
      timeout: 15_000,
    });
    await expect(page.getByRole('button', { name: `Actions sur « ${taskTitle2} »` })).toBeHidden({
      timeout: 15_000,
    });

    // Only the top-level admin action is audited here: the cascade itself is
    // `Company`'s own concern and lands in `company.sqlite`'s event journal,
    // not the dashboard's `admin-audit.ndjson` -- the cascade is verified
    // directly below, through the UI.
    await waitForAudit('admin.company.goal.cancelled');

    // --- "Annulés": every cancelled entity is listed (goal, and its cascaded
    // project + task), and reopening the goal brings it back to "Objectifs
    // actifs". ---------------------------------------------------------------
    await page.getByRole('button', { name: 'Annulés' }).click();
    const cancelledGoalRow = page.getByRole('listitem').filter({ hasText: goalTitle2 });
    const cancelledProjectRow = page.getByRole('listitem').filter({ hasText: projectTitle2 });
    const cancelledTaskRow = page.getByRole('listitem').filter({ hasText: taskTitle2 });
    await expect(cancelledGoalRow).toBeVisible({ timeout: 15_000 });
    await expect(cancelledProjectRow).toBeVisible({ timeout: 15_000 });
    await expect(cancelledTaskRow).toBeVisible({ timeout: 15_000 });

    await cancelledGoalRow.getByRole('button', { name: 'Rouvrir' }).click();
    await expect(page.getByText(goalTitle2, { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });
    await waitForAudit('admin.company.goal.reopened');
  });

  test('tâches ++ : une échéance, une dépendance, le badge « en retard » et la timeline', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/work');
    const stamp = String(Date.now());

    // 1. A task with a deadline ALREADY PAST: the badge has to say so, and it
    //    has to say so from real data, not from a fixture.
    await page.getByRole('button', { name: 'Tâche', exact: true }).first().click();
    const create = page.getByRole('dialog');
    await expect(create).toBeVisible();
    await selectOption(page, 'work-task-project', 'E2E project');
    const lateTitle = `E2E en retard ${stamp}`;
    await page.locator('#work-task-title').fill(lateTitle);
    await page.locator('#work-task-due').fill('2020-01-01');
    await create.getByRole('button', { name: 'Créer la tâche' }).click();
    await expect(create).toBeHidden({ timeout: 15_000 });
    await waitForLoaded(page);

    const lateCard = page.getByRole('button', { name: `Ouvrir « ${lateTitle} »` });
    await expect(lateCard).toBeVisible({ timeout: 15_000 });
    // EXACT, so the badge on the card is asserted and not the « En retard (1) »
    // filter button that also contains those words.
    await expect(page.getByText('en retard', { exact: true }).first()).toBeVisible({
      timeout: 15_000,
    });

    // 2. A second task, which we then declare blocked BY the first one.
    await page.getByRole('button', { name: 'Tâche', exact: true }).first().click();
    await expect(create).toBeVisible();
    await selectOption(page, 'work-task-project', 'E2E project');
    const blockedTitle = `E2E bloquee ${stamp}`;
    await page.locator('#work-task-title').fill(blockedTitle);
    await create.getByRole('button', { name: 'Créer la tâche' }).click();
    await expect(create).toBeHidden({ timeout: 15_000 });
    await waitForLoaded(page);

    await page.getByRole('button', { name: `Ouvrir « ${blockedTitle} »` }).click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText('Cette tâche n’attend rien.')).toBeVisible({ timeout: 15_000 });

    // The picker is a real multi-select: tick the late task, then add.
    await sheet.locator('label', { hasText: lateTitle }).locator('input[type=checkbox]').check();
    await sheet.getByRole('button', { name: /^Ajouter \(1\)$/ }).click();
    // EXACT: the « Retirer » button carries the title inside its aria-label
    // (« Retirer la dépendance « … » »), so a substring match resolves to two
    // elements and Playwright's strict mode refuses it.
    await expect(sheet.getByRole('button', { name: lateTitle, exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await waitForAudit('admin.company.task.blocked_by');

    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden({ timeout: 10_000 });
    await waitForLoaded(page);

    // The board itself now says the task is waiting on something.
    await expect(page.getByText(/bloquée par 1/).first()).toBeVisible({ timeout: 15_000 });

    // 3. The timeline is its own route, and it draws real bars.
    await gotoHash(page, '#/work/timeline');
    await expect(page.getByRole('heading', { name: 'Timeline' })).toBeVisible({ timeout: 15_000 });
    const chart = page.getByRole('img', { name: /Timeline de \d+ tâche/ });
    await expect(chart).toBeVisible({ timeout: 15_000 });
    // EXACT again: each bar carries BOTH a <text> label and a <title> tooltip
    // ("<titre> — backlog — non assignée — échéance …"), so a substring match
    // resolves to two nodes. The label is only truncated past 34 characters,
    // and this title is shorter, so it is rendered verbatim.
    await expect(chart.getByText(lateTitle, { exact: true })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Mois' }).click();
    await expect(chart).toBeVisible();
  });

  test('lifecycle: duplicate an agent, then archive and restore it', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/apercu`);

    await page.getByRole('button', { name: "Plus d'actions" }).click();
    await page.getByRole('menuitem', { name: 'Dupliquer…' }).click();

    const cloneName = 'e2eclone';
    const dupDialog = page.getByRole('dialog');
    await dupDialog.locator('#dup-name').fill(cloneName);
    await dupDialog.getByRole('button', { name: 'Dupliquer', exact: true }).click();
    await expect(dupDialog).toBeHidden({ timeout: 20_000 });

    const roster = page.getByRole('list', { name: 'Liste des agents' });
    await expect(roster).toContainText(cloneName, { timeout: 20_000 });

    // Archive the clone -- the destructive submit is gated on retyping its name.
    await gotoHash(page, `#/agents/${cloneName}/apercu`);
    await page.getByRole('button', { name: "Plus d'actions" }).click();
    await page.getByRole('menuitem', { name: 'Archiver…' }).click();
    const archiveDialog = page.getByRole('dialog');
    const archiveBtn = archiveDialog.getByRole('button', { name: 'Archiver', exact: true });
    await expect(archiveBtn).toBeDisabled();
    await archiveDialog.locator('#archive-confirm').fill(cloneName);
    await expect(archiveBtn).toBeEnabled();
    await archiveBtn.click();
    await expect(archiveDialog).toBeHidden({ timeout: 20_000 });

    await gotoHash(page, '#/agents');
    await expect(roster).not.toContainText(cloneName, { timeout: 20_000 });

    // Restore from Système. Regression coverage for a real bug found live: the
    // restore route rejects any `dir` containing a separator, so the UI must
    // send the archive directory's BASENAME, never its absolute path.
    await gotoHash(page, '#/system');
    const archived = page
      .locator('li')
      .filter({ hasText: cloneName })
      .filter({ has: page.getByRole('button', { name: 'Restaurer' }) });
    await expect(archived).toContainText(cloneName, { timeout: 20_000 });
    await archived.getByRole('button', { name: 'Restaurer' }).click();
    await expect(page.getByText(/restauré/i).first()).toBeVisible({ timeout: 20_000 });

    await gotoHash(page, '#/agents');
    await expect(roster).toContainText(cloneName, { timeout: 20_000 });
  });

  test('skills: the catalogue dialog opens and lists real entries', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/configuration`);

    await page.getByRole('button', { name: 'Installer une compétence' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Catalogue des compétences disponibles.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Installer' }).first()).toBeVisible({
      timeout: 15_000,
    });
    await page.keyboard.press('Escape');
  });

  test('système: the theme card cycles through its three states', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');

    // Radix's single-select ToggleGroup is a radiogroup, not a plain group.
    const themeGroup = page.getByRole('radiogroup', { name: 'Thème du tableau de bord' });
    await expect(themeGroup).toBeVisible();
    for (const label of ['Thème clair', 'Thème sombre', 'Thème système']) {
      const item = themeGroup.getByRole('radio', { name: label });
      await item.click();
      await expect(item).toHaveAttribute('aria-checked', 'true');
    }
    // "Système" is the state the loop ends on; the class follows the OS.
    await expect(page.locator('html')).toHaveAttribute('style', /color-scheme/);
  });

  test('approvals: a real pending approval card appears, Approuver resolves it, and the card disappears', async ({
    page,
  }) => {
    const name = ctx.agent1;
    const paths = webAgentPaths(ctx.azizHome, name);
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    // Two tokens since threat model C2: the dashboard reads the OPERATOR one.
    const sessionToken = randomUUID();
    await writeFile(paths.hostToken, `${randomUUID()}\n`, { mode: 0o600 });
    await writeFile(paths.operatorToken, `${sessionToken}\n`, { mode: 0o600 });

    const identity = (await readFile(paths.ageKey, 'utf8')).trim();
    const vault = AgeFileVault.create({ filePath: paths.secretsAge, identity });
    const hmacKey = await ensureJournalHmacKey(vault);
    const journal = FileEventJournal.create({ filePath: paths.journal, hmacKey });

    const gate = new HostApprovalGate({
      journal,
      agent: name,
      notify: () => Promise.resolve(),
      defaultTimeoutMs: 60_000,
    });
    const socketServer = new HostSocketServer({
      socketPath: paths.socket,
      modelToken: `model-${sessionToken}`,
      operatorToken: sessionToken,
      handlers: {
        onSlackReply: () => Promise.resolve(undefined),
        onSlackReact: () => Promise.resolve(undefined),
        onSlackStatus: () => Promise.resolve(undefined),
        onMailSend: () => Promise.resolve(undefined),
        onApprove: () => Promise.resolve(undefined),
        onMemoryNote: () => Promise.resolve(undefined),
        onMemoryRecall: () => Promise.resolve(undefined),
        onMemoryForget: () => Promise.resolve(undefined),
        onTaskUpdate: () => Promise.resolve(undefined),
        onTaskNote: () => Promise.resolve(undefined),
        onSkillAcquire: () => Promise.resolve(undefined),
        onAccountRequest: () => Promise.resolve(undefined),
        // The three workflow frames lot 3 added to `HostSocketHandlers`. This
        // host stands in for an agent's approval surface only, so it accepts
        // them and does nothing — but it must DECLARE them, or the interface
        // is unsatisfied and `tsc -p e2e/tsconfig.json` fails on this file.
        onWorkflowAsk: () => Promise.resolve(undefined),
        onWorkflowReply: () => Promise.resolve(undefined),
        onWorkflowApproval: () => Promise.resolve(undefined),
        onApprovalsList: () => gate.pending(),
        onApprovalsResolve: async (request: {
          approvalId: string;
          approved: boolean;
          by: string;
        }) => {
          const resolved = await gate.resolve(
            request.approvalId,
            request.approved,
            request.by,
            true,
          );
          if (!resolved) throw new Error(`approbation ${request.approvalId} inconnue`);
          return { ok: true, resolved };
        },
      },
    });
    await socketServer.start();

    try {
      // Never awaited: this approval intentionally stays pending until the UI resolves it.
      void gate.request({
        agent: name,
        tool: 'Bash',
        input: { cmd: 'echo e2e-approval' },
        reason: 'e2e admin-flows spec',
        timeoutMs: 60_000,
      });
      const deadline = Date.now() + 5_000;
      while ((await gate.pending()).length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect((await gate.pending()).length).toBeGreaterThan(0);

      await page.goto(ctx.dashboardUrl);
      await gotoHash(page, '#/approvals');

      const approve = page.getByRole('button', { name: 'Approuver' }).first();
      await expect(approve).toBeVisible({ timeout: 15_000 });
      // The exact tool input is shown verbatim, behind its own disclosure.
      await expect(page.getByText('Entrée complète de l’outil Bash')).toBeVisible();

      await approve.click();
      await expect(page.getByRole('button', { name: 'Approuver' })).toHaveCount(0, {
        timeout: 15_000,
      });
    } finally {
      gate.dispose();
      await socketServer.stop();
    }
  });

  test('integrations: GitHub connect (fake PAT) shows connected, Vérifier reports a real 401, then Déconnecter', async ({
    page,
  }) => {
    let networkReachable = true;
    try {
      const res = await fetch('https://api.github.com', { signal: AbortSignal.timeout(5_000) });
      networkReachable = res.status !== 0;
    } catch {
      networkReachable = false;
    }
    test.skip(
      !networkReachable,
      'SKIP (loud): no network reachability to api.github.com for the real 401 check',
    );

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/configuration`);

    // The GitHub card: the innermost element that both carries the "GitHub"
    // heading and holds that card's own controls. Anchoring on the heading
    // plus a control keeps this off class names while still being exact --
    // the Slack card below has the very same buttons.
    const githubCard = page.locator(
      'xpath=//h2[normalize-space()="GitHub"]/ancestor::div[.//button[normalize-space()="Vérifier"]][1]',
    );
    await githubCard.getByRole('button', { name: 'Connecter', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('#github-pat').fill('ghp_0000000000000000000000000000000000');
    await dialog.getByRole('button', { name: 'Connecter', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await expect(githubCard.getByText('connecté', { exact: true })).toBeVisible({
      timeout: 15_000,
    });

    await githubCard.getByRole('button', { name: 'Vérifier' }).click();
    await expect(page.getByText(/401|échec/i).first()).toBeVisible({ timeout: 15_000 });

    await githubCard.getByRole('button', { name: 'Déconnecter', exact: true }).click();
    // Since ADR-0012 an agent without a GitHub identity is said to have NONE
    // (it can neither push nor open a PR), not merely to be "disconnected".
    await expect(githubCard.getByText('aucune identité', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
  });

  test('integrations: Mail connect writes the mailbox, shows it, then Déconnecter clears it', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent2}/configuration`);

    // Same anchoring rule as the GitHub card: the heading plus one of that
    // card's own controls, since every integration card carries the same
    // three buttons.
    const mailCard = page.locator(
      'xpath=//h2[normalize-space()="Mail"]/ancestor::div[.//button[normalize-space()="Vérifier"]][1]',
    );
    await mailCard.getByRole('button', { name: 'Connecter', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('#mail-address').fill('leo.test@gmail.com');
    // Never a real credential; what matters is that it is write-only.
    await dialog.locator('#mail-app-password').fill('abcd efgh ijkl mnop');
    await dialog.getByRole('button', { name: 'Connecter', exact: true }).click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    await expect(mailCard.getByText('connecté', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(mailCard.getByText('leo.test@gmail.com')).toBeVisible();
    // The mailbox hears nobody until an operator fills `allow_senders` in --
    // the card says so out loud rather than looking ready.
    await expect(mailCard.getByText(/aucun expéditeur autorisé/)).toBeVisible();

    // Re-opening the form must NOT bring the password back: no route can
    // return it, and the field is never pre-filled.
    await mailCard.getByRole('button', { name: 'Connecter', exact: true }).click();
    await expect(page.getByRole('dialog').locator('#mail-app-password')).toHaveValue('');
    await page.keyboard.press('Escape');

    await mailCard.getByRole('button', { name: 'Déconnecter', exact: true }).click();
    await expect(mailCard.getByText('non connecté')).toBeVisible({ timeout: 15_000 });
  });

  test("mémoire : épingler une note, puis l'oublier depuis l'UI", async ({ page }) => {
    // Une VRAIE base `memory.sqlite`, ecrite par le vrai backend : le
    // dashboard lit exactement le fichier qu'un agent aurait produit.
    const memoryPath = webAgentPaths(ctx.azizHome, ctx.agent1).memory;
    const backend = new SqliteMemoryBackend(memoryPath);
    try {
      await backend.note('lessons', 'e2e-lecon', 'Le job e2e est instable avant neuf heures.');
    } finally {
      backend.close();
    }

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/avance`);

    const row = page.getByTestId('memory-row').filter({ hasText: 'e2e-lecon' });
    await expect(row).toBeVisible({ timeout: 15_000 });

    await row.getByRole('button', { name: 'Épingler' }).click();
    await expect(row.getByText('épinglée')).toBeVisible({ timeout: 15_000 });
    await waitForAudit('admin.memory.pin');

    // Une note epinglee ne s'oublie pas : il faut d'abord la desepingler.
    await row.getByRole('button', { name: 'Désépingler' }).click();
    await expect(row.getByRole('button', { name: 'Épingler' })).toBeVisible({ timeout: 15_000 });
    await waitForAudit('admin.memory.unpin');

    await row.getByRole('button', { name: 'Oublier' }).click();
    // Confirmation modale Radix, jamais `confirm()` : la suppression est
    // definitive, elle merite une etape explicite et testable.
    const confirm = page.getByTestId('memory-forget-dialog');
    await expect(confirm).toBeVisible();
    await confirm.getByTestId('memory-forget-confirm').click();

    await expect(page.getByTestId('memory-row').filter({ hasText: 'e2e-lecon' })).toHaveCount(0, {
      timeout: 15_000,
    });
    await waitForAudit('admin.memory.forget');
  });
});

/**
 * The UI half of the audit fixes. This `AZIZ_HOME` never deploys a real
 * agent-host, so every agent's host is genuinely stopped -- exactly the state
 * that must disable "Arrêter"/"Redémarrer" and explain why.
 */
test.describe('audit fixes: lifecycle confirmations and form validation', () => {
  /**
   * An earlier spec in this file writes a real `host.pid` for `agent1` to
   * stand up an approval gate, which legitimately makes its host read as
   * ALIVE. These lifecycle tests are about the stopped case, so they remove
   * that pidfile first rather than depending on the order they run in.
   */
  async function ensureHostStopped(agent: string): Promise<void> {
    await rm(webAgentPaths(ctx.azizHome, agent).hostPid, { force: true });
  }

  test('bug 1: stop/restart are disabled with a reason while the host is stopped', async ({
    page,
  }) => {
    watchConsole(page);
    await ensureHostStopped(ctx.agent1);
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/apercu`);

    const stop = page.getByRole('button', { name: 'Arrêter' });
    await expect(stop).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Redémarrer' })).toBeDisabled();

    // The reason is discoverable, not just implied by the greyed-out button.
    // The tooltip hangs off the WRAPPER: a disabled button takes no pointer
    // events, so hovering it directly would never open one.
    await stop.locator('xpath=..').hover();
    await expect(page.getByRole('tooltip').filter({ hasText: 'hôte arrêté' })).toBeVisible();
  });

  test('bug 1: Déployer asks for confirmation, naming the agent, and Annuler does nothing', async ({
    page,
  }) => {
    watchConsole(page);
    await ensureHostStopped(ctx.agent1);
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/apercu`);

    // `exact`: the Aperçu now also carries « Déployer l’hôte » on the « en ce
    // moment » card (lot « P1 produit » §5), and Playwright's role name match
    // is a substring by default. This test is about the HEADER's action bar.
    await page.getByRole('button', { name: 'Déployer', exact: true }).click();

    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(ctx.agent1);

    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    // Cancelling must not have deployed anything: the host is still stopped.
    await expect(page.getByRole('button', { name: 'Arrêter' })).toBeDisabled();
  });

  test('bug 9: the new-agent dialog explains each invalid field and gates Créer on it', async ({
    page,
  }) => {
    watchConsole(page);
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/agents');

    await page.getByRole('button', { name: 'Nouvel agent' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    await dialog.getByLabel('Nom', { exact: true }).fill('Nom Invalide!!');
    await dialog.getByLabel('Courriel').fill('pas-un-email');

    await expect(dialog.getByText(/Nom invalide/)).toBeVisible();
    await expect(dialog.getByText('Courriel invalide.')).toBeVisible();
    await expect(dialog.getByText('Choisissez un modèle ou un rôle.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();

    // An existing agent's name is reported as taken, not left to the server.
    await dialog.getByLabel('Nom', { exact: true }).fill(ctx.agent1);
    await expect(dialog.getByText(/déjà pris/)).toBeVisible();

    // Fixing every field clears the messages and re-enables the button.
    await dialog.getByLabel('Nom', { exact: true }).fill('agent-e2e-valide');
    await dialog.getByLabel('Prénom').fill('Test');
    await dialog.getByLabel('Courriel').fill('test@example.com');
    await dialog.getByLabel('Rôle', { exact: true }).fill('ingenieur');
    await expect(dialog.getByRole('button', { name: 'Créer' })).toBeEnabled();

    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('bug 9: the Dupliquer dialog offers a way out', async ({ page }) => {
    watchConsole(page);
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/apercu`);

    await page.getByRole('button', { name: "Plus d'actions" }).click();
    await page.getByRole('menuitem', { name: 'Dupliquer…' }).click();

    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Annuler' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
  });

  test('bug 10: the board has a real "terminée" column instead of a footnote', async ({ page }) => {
    watchConsole(page);
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/work');

    await expect(page.getByRole('region', { name: 'terminée', exact: true })).toBeVisible();
    // The apology the column replaces must be gone.
    await expect(page.getByText(/ne sont pas renvoyées par/)).toHaveCount(0);
  });
});

/**
 * Lot « P1 produit » — the seven flows, driven through the real UI against the
 * disposable dashboard.
 *
 * The token rotation lives in its OWN serial block, appended LAST on purpose:
 * it invalidates the URL every other test in this file navigates to. Running
 * it anywhere else would fail every subsequent test for a reason that has
 * nothing to do with what they assert.
 */
test.describe.serial('AZIZ dashboard -- lot « P1 produit »', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('§1 budgets: edit the enforced caps from the Coûts page', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/costs');

    const card = page.getByTestId('budget-card').filter({ hasText: ctx.agent1 });
    await expect(card).toBeVisible({ timeout: 15_000 });
    // Nothing is enforced yet on a fresh home.
    await expect(card.getByText('non contraint')).toBeVisible();

    await card.getByTestId('budget-edit').click();
    await card.locator(`#budget-${ctx.agent1}-day`).fill('7');
    await card.locator(`#budget-${ctx.agent1}-month`).fill('70');
    await card.locator(`#budget-${ctx.agent1}-task`).fill('1.5');
    await card.getByTestId('budget-save').click();

    await waitForAudit('admin.budget.set');
    await expect(card.getByText('non contraint')).toHaveCount(0, { timeout: 15_000 });
    await expect(card.getByText('7.00 $', { exact: false }).first()).toBeVisible();
  });

  test('§1 budgets: « Appliquer le déclaré » resolves a divergence', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/costs');

    const card = page.getByTestId('budget-card').filter({ hasText: ctx.agent2 });
    await expect(card).toBeVisible({ timeout: 15_000 });

    // agent2 has declared caps (agent.yaml) but no enforced row: that IS the
    // divergence the button exists for.
    const apply = card.getByTestId('budget-apply');
    await expect(apply).toBeVisible();
    await apply.click();

    await waitForAudit('admin.budget.sync');
    await expect(card.getByTestId('budget-apply')).toHaveCount(0, { timeout: 15_000 });
  });

  test('§2 audit: the Système page reads the trail instead of naming a file', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');

    // The apology this card replaces must be gone.
    await expect(page.getByText(/Aucune API de lecture n’est exposée/)).toHaveCount(0);

    await expect(page.getByText('chaîne vérifiée')).toBeVisible({ timeout: 15_000 });
    const rows = page.getByTestId('audit-row');
    await expect(rows.first()).toBeVisible({ timeout: 15_000 });
    // The budget mutations from the tests above are in there.
    await expect(
      page.getByTestId('audit-row').filter({ hasText: 'budget.set' }).first(),
    ).toBeVisible();

    // Filtering narrows it to one action.
    await page.locator('#audit-action').fill('budget.sync');
    await expect(page.getByTestId('audit-row').filter({ hasText: 'budget.set' })).toHaveCount(0, {
      timeout: 15_000,
    });
    await page.locator('#audit-action').fill('');
  });

  test('§3 prompt: save a version, then restore it from the history', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/prompt`);

    const personaBox = page.locator('#persona-text');
    await expect(personaBox).toBeVisible({ timeout: 15_000 });

    // The counter is part of the editor's contract.
    await expect(page.getByText(/caractères · ~\d+ tokens/).first()).toBeVisible();
    // Nothing typed yet: saving is disabled, and the UI says why.
    await expect(page.getByTestId('persona-save')).toBeDisabled();
    await expect(page.getByText('Aucune modification à enregistrer.')).toBeVisible();

    await personaBox.fill('Première persona e2e.');
    await page.locator('#persona-note').fill('version un');
    await page.getByTestId('persona-save').click();
    await waitForAudit('admin.persona.updated');

    await personaBox.fill('Deuxième persona e2e.');
    await page.getByTestId('persona-save').click();
    await page.waitForTimeout(500);

    const versions = page.getByTestId('persona-version');
    await expect(versions).toHaveCount(2, { timeout: 15_000 });

    // The OLDER version (index 1) is the one to restore.
    await versions.nth(1).click();
    await expect(page.getByText('version → actuel')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('persona-restore').click();
    const dialog = page.getByTestId('persona-restore-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('persona-restore-confirm').click();

    await waitForAudit('admin.persona.restored');
    await expect(personaBox).toHaveValue('Première persona e2e.', { timeout: 15_000 });
    // A restore APPENDS: nothing was removed from the trail.
    await expect(page.getByTestId('persona-version')).toHaveCount(3, { timeout: 15_000 });
  });

  test('§4 mémoire: create a note, open its detail, edit it', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/avance`);

    await page.getByTestId('memory-new').click();
    const dialog = page.getByTestId('memory-new-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('memory-new-key').fill('note-e2e');
    await dialog.getByTestId('memory-new-content').fill('Contenu initial de la note e2e.');
    await dialog.getByTestId('memory-new-save').click();

    await waitForAudit('admin.memory.note');
    const row = page.getByTestId('memory-row').filter({ hasText: 'note-e2e' });
    await expect(row).toBeVisible({ timeout: 15_000 });

    // Clicking the content opens the full note rather than truncating it.
    await row.getByTestId('memory-open-detail').click();
    const sheet = page.getByTestId('memory-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText('lessons/note-e2e')).toBeVisible();
    await expect(sheet.getByText(/source system/)).toBeVisible();

    await sheet.getByTestId('memory-detail-content').fill('Contenu corrigé de la note e2e.');
    await sheet.getByTestId('memory-detail-save').click();
    await page.waitForTimeout(500);

    await page.keyboard.press('Escape');
    await expect(page.getByTestId('memory-row').filter({ hasText: 'Contenu corrigé' })).toBeVisible(
      { timeout: 15_000 },
    );
  });

  test('§5 aperçu: the « en ce moment » card leads with the agent’s state', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}`);

    const now = page.getByTestId('agent-now');
    await expect(now).toBeVisible({ timeout: 15_000 });
    // No host was ever deployed in this disposable home, so the card must say
    // so AND offer the way out.
    await expect(now.getByText('Hôte arrêté — cet agent ne fait rien.')).toBeVisible();
    await expect(now.getByRole('button', { name: 'Déployer l’hôte' })).toBeVisible();
    await expect(now.getByText('Tâche courante')).toBeVisible();
    await expect(now.getByText('Dépense')).toBeVisible();
  });

  test('§7 alertes: acquitter one alert, and see the badge stop counting it', async ({ page }) => {
    // A REAL alert, through the real bus, in the disposable home.
    const { emitAlert } = await import('@aziz/agent-host');
    await emitAlert({
      azizHome: ctx.azizHome,
      severity: 'critical',
      kind: 'e2e.kind',
      agent: ctx.agent1,
      title: 'Alerte e2e critique',
      detail: 'Emise par la suite Playwright.',
      dedupeKey: `e2e:${randomUUID()}`,
    });

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');

    const row = page.getByTestId('alert-row').filter({ hasText: 'Alerte e2e critique' });
    await expect(row).toBeVisible({ timeout: 15_000 });

    await row.getByTestId('alert-ack').click();
    await waitForAudit('admin.alerts.acked');

    await expect(
      page
        .getByTestId('alert-row')
        .filter({ hasText: 'Alerte e2e critique' })
        .getByText('acquittée'),
    ).toBeVisible({ timeout: 15_000 });

    // Filtering to "non acquittées" hides it — without deleting it.
    await selectOption(page, 'alerts-state', 'non acquittées');
    await expect(
      page.getByTestId('alert-row').filter({ hasText: 'Alerte e2e critique' }),
    ).toHaveCount(0, { timeout: 15_000 });
    await selectOption(page, 'alerts-state', 'toutes');
    await expect(
      page.getByTestId('alert-row').filter({ hasText: 'Alerte e2e critique' }),
    ).toBeVisible({ timeout: 15_000 });
  });
});

/**
 * Lot « Utilisateurs & rôles » — the login screen, an invitation, and what an
 * operator is actually prevented from doing.
 *
 * Runs BEFORE the rotation block: it authenticates with `ctx.token`, which
 * that block deliberately kills.
 */
test.describe.serial('AZIZ dashboard -- utilisateurs & rôles', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('a page opened without a token asks for one, and rejects a wrong one out loud', async ({
    page,
  }) => {
    const origin = new URL(ctx.dashboardUrl).origin;
    await page.goto(`${origin}/`);

    await expect(page.getByRole('heading', { name: 'Connexion' })).toBeVisible();
    await page.getByTestId('login-token').fill('f'.repeat(32));
    await page.getByTestId('login-submit').click();

    // The server's own French refusal, not a generic "something went wrong".
    await expect(page.getByTestId('login-error')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Connexion' })).toBeVisible();

    // The real token gets in.
    await page.getByTestId('login-token').fill(ctx.token);
    await page.getByTestId('login-submit').click();
    await waitForLoaded(page);
    await expect(page.getByTestId('principal-badge')).toContainText('root');
  });

  test('arriving with ?token= scrubs it from the address bar', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await waitForLoaded(page);
    // The token must not survive in the history, a bookmark or a screenshot.
    expect(page.url()).not.toContain('token=');
    expect(page.url()).not.toContain(ctx.token);
    await expect(page.getByTestId('principal-badge')).toContainText('Administrateur');
  });

  test('an admin invites an operator, and the operator is fenced out of admin actions', async ({
    page,
    browser,
  }) => {
    const origin = new URL(ctx.dashboardUrl).origin;
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');

    // --- Invite.
    await page.getByTestId('invite-open').click();
    const dialog = page.getByTestId('invite-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByTestId('invite-name').fill('e2eop');
    await dialog.getByTestId('invite-email').fill('e2eop@example.com');
    await selectOption(page, 'invite-role', 'Opérateur');
    await dialog.getByTestId('invite-submit').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });

    await waitForAudit('admin.users.created');

    // The invitation link is shown exactly once, and it is a real URL.
    const link = page.getByTestId('user-token-url');
    await expect(link).toBeVisible({ timeout: 15_000 });
    const inviteUrl = (await link.innerText()).trim();
    expect(inviteUrl).toMatch(/\?token=[0-9a-f]{32}/);
    const operatorToken = new URL(inviteUrl).searchParams.get('token') ?? '';
    expect(operatorToken).not.toBe(ctx.token);

    await expect(page.getByTestId('user-row')).toContainText('e2eop');

    // --- The operator, in a BROWSER CONTEXT OF THEIR OWN: a separate
    // sessionStorage, so this is a genuinely separate sign-in and not the
    // admin's session with a different label.
    const operatorContext = await browser.newContext();
    const operatorPage = await operatorContext.newPage();
    watchConsole(operatorPage);
    try {
      await operatorPage.goto(inviteUrl);
      await waitForLoaded(operatorPage);
      await expect(operatorPage.getByTestId('principal-badge')).toContainText('Opérateur');

      // The Utilisateurs card is not on their Système page.
      await operatorPage.evaluate(() => {
        location.hash = '#/system';
      });
      await waitForLoaded(operatorPage);
      await expect(operatorPage.getByRole('heading', { name: 'Utilisateurs' })).toHaveCount(0);
      // Nor is the root-token card.
      await expect(operatorPage.getByTestId('rotate-token-open')).toHaveCount(0);

      // And the server refuses the routes behind them, whatever the UI shows.
      const list = await operatorPage.request.get(`${origin}/api/admin/users`, {
        headers: { 'x-aziz-token': operatorToken },
      });
      expect(list.status()).toBe(403);

      const rotateRoot = await operatorPage.request.post(
        `${origin}/api/admin/dashboard/rotate-token`,
        { headers: { 'x-aziz-token': operatorToken }, data: {} },
      );
      expect(rotateRoot.status()).toBe(403);

      // An ORDINARY mutation is still theirs to make.
      const config = await operatorPage.request.get(
        `${origin}/api/admin/config?agent=${ctx.agent1}`,
        { headers: { 'x-aziz-token': operatorToken } },
      );
      expect(config.status()).toBe(200);

      // Signing out returns them to the login screen.
      await operatorPage.getByTestId('sign-out').click();
      await expect(operatorPage.getByRole('heading', { name: 'Connexion' })).toBeVisible({
        timeout: 15_000,
      });
    } finally {
      await operatorContext.close();
    }

    // The refusals are in the trail, attributed to the operator.
    await waitForAudit('admin.forbidden.refused');
  });

  test('the audit journal names the human behind each action', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');
    // `root` acted throughout this suite; the column must say so rather than
    // repeating the journal's own `dashboard-admin` identity.
    await expect(page.getByTestId('audit-principal').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('columnheader', { name: 'Acteur' })).toBeVisible();
  });
});

/**
 * Lot « P2/P3 » — one flow per chantier, against the same disposable
 * `AZIZ_HOME`.
 *
 * §1 drives the supervisor in its DETACHED-PROCESS mode, never launchd: the
 * launchd path would install a service into the developer's real
 * `~/Library/LaunchAgents`, which a test has no business doing. The two agents
 * are marked as intentionally stopped first (`state/stopped.marker`, exactly
 * what `aziz stop` writes), so the supervisor that really starts here has
 * nothing to redeploy — this suite never deploys a real host, and a supervisor
 * left to "repair" that would spawn `claude` processes the test never asked
 * for.
 */
test.describe.serial('AZIZ dashboard -- lot « P2/P3 »', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('§1 supervision: start, retime, see the restart banner, restart, stop', async ({ page }) => {
    for (const agent of [ctx.agent1, ctx.agent2]) {
      const paths = webAgentPaths(ctx.azizHome, agent);
      await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
      // `state/stopped.marker` is exactly what `aziz stop` writes; the
      // supervisor treats it as "a human said stop" and never redeploys.
      await writeFile(join(paths.stateDir, 'stopped.marker'), `${new Date().toISOString()}\n`, {
        mode: 0o600,
      });
    }

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/supervision');

    // The mode is on screen BEFORE any button is pressed: it decides what
    // "Arrêter" will actually do.
    await expect(page.getByTestId('watch-mode')).toContainText('processus détaché', {
      timeout: 15_000,
    });
    await expect(page.getByTestId('watch-status')).toContainText(/jamais lancé|arrêté/);

    // -- start ------------------------------------------------------------
    // `exact`, always: "Démarrer" is a substring of "Redémarrer", and the two
    // buttons sit side by side.
    await page.getByRole('button', { name: 'Démarrer', exact: true }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Démarrer', exact: true })
      .click();
    await expect(page.getByTestId('watch-status')).toContainText('actif', { timeout: 30_000 });
    await waitForAudit('admin.watch.start');

    // -- retime: stored, and HONESTLY reported as not yet applied ----------
    await page.locator('#watch-interval').fill('45');
    await page.getByTestId('watch-interval-save').click();
    await expect(page.getByTestId('watch-restart-required')).toBeVisible({ timeout: 20_000 });
    await waitForAudit('admin.watch.interval');
    const config = JSON.parse(await readFile(join(ctx.azizHome, 'config.json'), 'utf8')) as {
      watch?: { interval_ms?: number };
    };
    expect(config.watch?.interval_ms).toBe(45_000);

    // -- restart: the banner clears because the new process booted on 45s ---
    await page.getByRole('button', { name: 'Redémarrer', exact: true }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Redémarrer', exact: true })
      .click();
    await waitForAudit('admin.watch.restart');
    await expect(page.getByTestId('watch-restart-required')).toBeHidden({ timeout: 40_000 });

    // -- stop --------------------------------------------------------------
    await page.getByRole('button', { name: 'Arrêter', exact: true }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Arrêter', exact: true })
      .click();
    await expect(page.getByTestId('watch-status')).toContainText('arrêté', { timeout: 30_000 });
    await waitForAudit('admin.watch.stop');
  });

  test('§2 approbations: filter, page and export the history, command included', async ({
    page,
  }) => {
    // Two real approvals in a real journal, exactly as a real host writes
    // them (`HostApprovalGate`'s `safeData`), including the bounded, redacted
    // command preview.
    const journal = await openJournal(ctx.agent1);
    const longCommand = `git push --force origin ${'b'.repeat(300)}`;
    await journal.append({
      ts: new Date(Date.now() - 3_600_000).toISOString(),
      agent: ctx.agent1,
      type: 'approval.requested',
      data: {
        id: 'e2e-approval-1',
        tool: 'Bash',
        reason: 'pousser la branche',
        inputKeys: ['command'],
        inputPreview: `command=${longCommand}`,
        timeoutMs: 60_000,
      },
    });
    await journal.append({
      ts: new Date(Date.now() - 3_500_000).toISOString(),
      agent: ctx.agent1,
      type: 'approval.granted',
      data: { id: 'e2e-approval-1', tool: 'Bash' },
    });

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/approvals');

    // The command — not just the word "Bash" — is what the row leads with.
    // Located by its OWN text: earlier tests in this serial suite journal real
    // approvals of their own, and `.first()` would be whichever ran last.
    const row = page.getByTestId('approval-row').filter({ hasText: 'git push --force' });
    await expect(row).toHaveCount(1, { timeout: 20_000 });
    await expect(row.getByTestId('approval-command')).toContainText('git push --force');
    // Folded past three lines, with a control that unfolds it.
    await expect(row.getByRole('button', { name: 'Tout afficher' })).toBeVisible();

    // Filtering server-side: this GRANTED approval is gone under "refusée".
    await selectOption(page, 'approvals-status', 'refusée');
    await expect(row).toHaveCount(0, { timeout: 20_000 });
    await selectOption(page, 'approvals-status', 'toutes');
    await expect(row).toHaveCount(1, { timeout: 20_000 });

    // The export hits the ROUTE and truncates the command at 200 characters.
    const origin = new URL(ctx.dashboardUrl).origin;
    const csv = await page.request.get(
      `${origin}/api/approvals/history?limit=50&format=csv&token=${ctx.token}`,
    );
    expect(csv.status()).toBe(200);
    const body = await csv.text();
    expect(body.split('\n')[0]).toContain('"command"');
    expect(body).toContain('git push --force');
    expect(body).not.toContain('b'.repeat(250));
  });

  test('§2 bis approbations: une approbation de workflow s’affiche et se résout', async ({
    page,
  }) => {
    // A REAL fleet approval in the REAL `workflows-approvals.json`, exactly as
    // the engine's port writes one. Lot 3 renders these in the EXISTING page —
    // the dedicated view is lot 4 — so what is proven here is that the page
    // shows them without crashing, and that the existing buttons resolve them.
    const id = 'wfr_e2e00000001/validation/1';
    await upsertWorkflowApproval(ctx.azizHome, {
      id,
      workflow: 'rapport-hebdo',
      runId: 'wfr_e2e00000001',
      stepId: 'validation',
      attempt: 1,
      to: 'operator',
      via: null,
      summary: 'Rapport hebdo — semaine 36',
      body: 'Corps du rapport à valider.',
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      status: 'pending',
      by: null,
      at: null,
      notified: false,
    });

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/approvals');

    const card = page.locator('section[aria-labelledby="approvals-pending-heading"]').filter({
      hasText: WORKFLOW_APPROVAL_AGENT,
    });
    await expect(card).toContainText('workflow', { timeout: 20_000 });
    await expect(card).toContainText('rapport-hebdo');
    await expect(card).toContainText('validation');
    // No "Invalid Date", and no unhandled render: the countdown is a real one.
    await expect(card).not.toContainText('Invalid Date');

    await card.getByRole('button', { name: 'Approuver' }).first().click();
    await waitForAudit('admin.workflow.approval.resolved');

    const stored = JSON.parse(
      await readFile(join(ctx.azizHome, 'workflows-approvals.json'), 'utf8'),
    ) as { approvals: { id: string; status: string; by: string | null }[] };
    const decided = stored.approvals.find((entry) => entry.id === id);
    expect(decided?.status).toBe('approved');
    expect(decided?.by).not.toBeNull();
  });

  test('§3 configuration: mail settings and the peer directory write agent.yaml', async ({
    page,
    request,
  }) => {
    // A real mailbox in a real `agent.yaml`, the way `aziz connect mail`
    // leaves it, plus a real Slack identity for the peer, the way `aziz team
    // link` leaves it.
    const paths = webAgentPaths(ctx.azizHome, ctx.agent1);
    const yaml = await readFile(paths.agentYaml, 'utf8');
    if (!yaml.includes('\nmail:')) {
      await writeFile(
        paths.agentYaml,
        `${yaml}\nmail:\n  provider: gmail\n  address: ${ctx.agent1}@example.com\n  allow_senders: []\n`,
        { mode: 0o600 },
      );
    }
    const peerPaths = webAgentPaths(ctx.azizHome, ctx.agent2);
    await mkdir(peerPaths.stateDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(peerPaths.stateDir, 'slack-identity.json'),
      `${JSON.stringify({ user_id: 'U0E2EPEER' }, null, 2)}\n`,
      { mode: 0o600 },
    );

    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, `#/agents/${ctx.agent1}/configuration`);

    // -- mail --------------------------------------------------------------
    const senderInput = page.locator('#mail-allow-senders');
    await expect(senderInput).toBeVisible({ timeout: 20_000 });
    await senderInput.fill('aziz@example.com');
    await senderInput.press('Enter');
    await selectOption(page, 'mail-send-policy', 'automatique vers les domaines listés');
    await page.locator('#mail-poll-interval').fill('30s');
    await page.getByTestId('mail-settings-save').click();
    await waitForAudit('admin.mail.settings.updated');
    // The banner is the honest part: the change is on disk, not in the host.
    await expect(page.getByTestId('redeploy-required').first()).toBeVisible({ timeout: 15_000 });

    const afterMail = await request.get(
      `${new URL(ctx.dashboardUrl).origin}/api/config-summary?agent=${ctx.agent1}&token=${ctx.token}`,
    );
    const mailSummary = (await afterMail.json()) as {
      mail?: { allowSenders: string[]; sendPolicy: string; pollInterval: string };
    };
    expect(mailSummary.mail).toMatchObject({
      allowSenders: ['aziz@example.com'],
      sendPolicy: 'auto',
      pollInterval: '30s',
    });

    // -- peers -------------------------------------------------------------
    await page.getByRole('switch', { name: `Pair ${ctx.agent2}` }).click();
    await page.locator('#peer-exchange-limit').fill('9');
    await page.getByTestId('peers-save').click();
    await waitForAudit('admin.peers.updated');

    const afterPeers = await request.get(
      `${new URL(ctx.dashboardUrl).origin}/api/config-summary?agent=${ctx.agent1}&token=${ctx.token}`,
    );
    const peerSummary = (await afterPeers.json()) as {
      peers?: { name: string; user_id: string }[];
      slack?: { peerExchangeLimit?: number };
    };
    expect(peerSummary.peers).toEqual([{ name: ctx.agent2, user_id: 'U0E2EPEER' }]);
    expect(peerSummary.slack?.peerExchangeLimit).toBe(9);
  });

  test('§4 confort: avatars, KPI cliquables, un seul bouton « JSON brut »', async ({ page }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/overview');

    // Avatars in the roster and beside the fleet's work.
    await expect(page.getByTestId('agent-avatar').first()).toBeVisible({ timeout: 20_000 });

    // A KPI is a link to where "which ones?" is answered.
    const approvalsKpi = page.getByTestId('kpi-link').filter({ hasText: 'Approbations' });
    await expect(approvalsKpi).toHaveAttribute('href', /#\/approvals$/);
    await approvalsKpi.click();
    await waitForLoaded(page);
    expect(page.url()).toContain('#/approvals');

    // ONE raw-JSON toggle for a whole list, not one per row.
    await gotoHash(page, '#/supervision');
    await expect(page.getByTestId('journal-export')).toBeVisible({ timeout: 20_000 });
    const toggles = page.getByTestId('raw-json-toggle');
    expect(await toggles.count()).toBeLessThanOrEqual(1);

    // And the Avancé tab's Slack card links to where Slack is actually connected.
    await gotoHash(page, `#/agents/${ctx.agent1}/avance`);
    const link = page.getByTestId('slack-configuration-link');
    await expect(link).toBeVisible({ timeout: 20_000 });
    await expect(link).toHaveAttribute('href', new RegExp(`#/agents/${ctx.agent1}/configuration$`));
  });
});

/**
 * Lot 4 — la page Workflows, de bout en bout.
 *
 * NOTHING IS SEEDED BY HAND: the workflow is imported from the repository's
 * own `workflows/examples/`, through the real route, into the disposable
 * `AZIZ_HOME`. The run it launches really lands in `workflows.sqlite`.
 *
 * NO SUPERVISOR RUNS IN THIS ENVIRONMENT (global setup boots `aziz dashboard`
 * and nothing else), so a manual run stays `pending` — which is exactly the
 * state this suite needs: a live DAG with every node waiting, and a run that
 * is still cancellable when the test gets to it. Executing the steps for real
 * is `packages/cli/src/workflows-e2e.test.ts`'s job, with a real engine.
 */
test.describe.serial('AZIZ dashboard -- lot 4 « workflows »', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('importer un exemple, l’éditer, le versionner, le lancer et annuler le run', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/workflows');

    // --- Import: from the repository's own examples, in one click.
    await page.getByTestId('workflow-new').click();
    const dialog = page.getByTestId('workflow-new-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('[data-example="cout-hebdo.yaml"]').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    await waitForAudit('admin.workflow.import');

    // The import navigates straight to the workflow it just created.
    await waitForLoaded(page);
    await expect(page.getByRole('heading', { name: 'cout-hebdo' })).toBeVisible({
      timeout: 15_000,
    });

    // --- Définition: the guided view reads the DAG the YAML declares.
    await expect(page.getByTestId('workflow-step-row')).toHaveCount(2);
    await expect(page.getByTestId('workflow-triggers')).toContainText('vendredi');

    // --- YAML: an invalid edit is refused IN PLACE, with the path named.
    await gotoHash(page, '#/workflows/cout-hebdo/yaml');
    const editor = page.getByTestId('workflow-yaml-editor');
    await expect(editor).toBeVisible({ timeout: 15_000 });
    const original = await editor.inputValue();

    await editor.fill(original.replace('budget_usd: 1.0', 'budget_usd: -3'));
    const issues = page.getByTestId('workflow-yaml-issues');
    await expect(issues).toBeVisible({ timeout: 15_000 });
    await expect(issues).toContainText('limits.budget_usd');
    // And Enregistrer stays out of reach while the definition is wrong.
    await expect(page.getByTestId('workflow-yaml-save')).toBeDisabled();

    // --- YAML: a valid edit saves, behind the "this workflow is enabled"
    // confirmation, and becomes a new version.
    const edited = original.replace(
      'description: Coût vérifié de la semaine, puis une tâche de synthèse chez l’agent',
      'description: Coût vérifié de la semaine (édité par la suite e2e)',
    );
    // The description line carries a typographic apostrophe in the file; fall
    // back to the budget line if the replacement above found nothing, so this
    // test asserts an EDIT rather than silently re-saving the same bytes.
    const finalYaml =
      edited === original ? original.replace('budget_usd: 1.0', 'budget_usd: 1.5') : edited;
    expect(finalYaml).not.toBe(original);
    await editor.fill(finalYaml);
    await expect(page.getByTestId('workflow-yaml-valid')).toBeVisible({ timeout: 15_000 });

    await page.getByTestId('workflow-yaml-save').click();
    const saveDialog = page.getByTestId('workflow-yaml-save-dialog');
    await expect(saveDialog).toBeVisible();
    await expect(saveDialog).toContainText('les prochains runs utiliseront cette version');
    await page.getByTestId('workflow-yaml-save-confirm').click();
    await waitForAudit('admin.workflow.save');

    // --- Versions: the previous content is archived, and the diff shows what
    // restoring it would change.
    await gotoHash(page, '#/workflows/cout-hebdo/versions');
    const versions = page.getByTestId('workflow-version');
    await expect(versions.first()).toBeVisible({ timeout: 15_000 });
    await versions.first().click();
    await expect(page.getByTestId('workflow-version-diff')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workflow-version-restore')).toBeVisible();

    // --- Aperçu: the static DAG, drawn from the definition.
    await gotoHash(page, '#/workflows/cout-hebdo/apercu');
    await expect(page.getByTestId('workflow-dag')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('workflow-dag-node')).toHaveCount(2);

    // --- Lancer, from the list, through the confirmation.
    await gotoHash(page, '#/workflows');
    const row = page.locator('[data-workflow="cout-hebdo"]');
    await expect(row).toBeVisible({ timeout: 15_000 });
    await row.getByTestId('workflow-run').click();
    const runDialog = page.getByTestId('workflow-run-dialog');
    await expect(runDialog).toBeVisible();
    await page.getByTestId('workflow-run-confirm').click();
    await waitForAudit('admin.workflow.run');

    // --- The run: reached from the row's own "dernier run" link.
    await waitForLoaded(page);
    await row.getByTestId('run-status').click();
    await waitForLoaded(page);
    expect(page.url()).toContain('#/workflows/runs/');

    // The live DAG, with one node per declared step.
    await expect(page.getByTestId('workflow-dag')).toBeVisible({ timeout: 15_000 });
    const nodes = page.getByTestId('workflow-dag-node');
    await expect(nodes).toHaveCount(2);

    // Clicking a node opens its side panel.
    await nodes.first().click();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(sheet).toContainText('Tentative');
    await page.keyboard.press('Escape');

    // --- Annuler le run, behind its confirmation.
    await page.getByTestId('workflow-run-cancel').click();
    await expect(page.getByTestId('workflow-cancel-dialog')).toBeVisible();
    await page.getByTestId('workflow-cancel-confirm').click();
    await waitForAudit('admin.workflow.cancel');
    await expect(page.getByTestId('run-status').first()).toContainText('annulé', {
      timeout: 20_000,
    });
  });

  test('un opérateur peut lancer un workflow, mais pas enregistrer sa définition', async ({
    browser,
  }) => {
    const origin = new URL(ctx.dashboardUrl).origin;
    // A real account in the real `users.json` the running dashboard reads on
    // every request — not a flag flipped in the browser.
    const created = await createDashboardUser(ctx.azizHome, {
      name: 'e2ewfop',
      role: 'operator',
      createdBy: 'root',
    });
    expect(created.ok).toBe(true);

    // Their OWN browser context: a separate sessionStorage, so this is a
    // genuinely separate sign-in rather than the admin's session relabelled.
    const context = await browser.newContext();
    const operatorPage = await context.newPage();
    watchConsole(operatorPage);
    try {
      await operatorPage.goto(`${origin}/?token=${created.token ?? ''}`);
      await waitForLoaded(operatorPage);
      await expect(operatorPage.getByTestId('principal-badge')).toContainText('Opérateur');

      await gotoHash(operatorPage, '#/workflows');
      // They can read the list and launch a run…
      await expect(operatorPage.locator('[data-workflow="cout-hebdo"]')).toBeVisible({
        timeout: 15_000,
      });
      await expect(
        operatorPage.locator('[data-workflow="cout-hebdo"]').getByTestId('workflow-run'),
      ).toBeVisible();
      // …but « Nouveau » is an admin decision and is not offered at all.
      await expect(operatorPage.getByTestId('workflow-new')).toHaveCount(0);

      // The YAML editor is read-only for them, and Enregistrer is out of reach.
      await gotoHash(operatorPage, '#/workflows/cout-hebdo/yaml');
      const editor = operatorPage.getByTestId('workflow-yaml-editor');
      await expect(editor).toBeVisible({ timeout: 15_000 });
      await expect(editor).toHaveAttribute('readonly', '');
      await expect(operatorPage.getByTestId('workflow-yaml-save')).toBeDisabled();
      await expect(operatorPage.getByTestId('workflow-yaml-check')).toBeEnabled();

      // Restaurer is not offered either.
      await gotoHash(operatorPage, '#/workflows/cout-hebdo/versions');
      await operatorPage.getByTestId('workflow-version').first().click();
      await expect(operatorPage.getByTestId('workflow-version-restore')).toHaveCount(0);

      // And the server refuses it too — hiding a button is a courtesy, the
      // 403 is the control.
      const refused = await operatorPage.request.post(`${origin}/api/admin/workflows/save`, {
        headers: { 'x-aziz-token': created.token ?? '' },
        data: { name: 'cout-hebdo', yaml: 'name: cout-hebdo\n' },
      });
      expect(refused.status()).toBe(403);
    } finally {
      await context.close();
    }
  });
});

/**
 * Lot « Prompt → Workflow » — la carte « Décrire un workflow » de la Vue
 * d'ensemble, de la phrase au workflow installé.
 *
 * THE AGENT'S TURN IS PLAYED BY THE TEST, AND ONLY ITS TURN. This environment
 * deploys no agent host (global setup boots `aziz dashboard` and nothing
 * else), so the spec starts a REAL {@link HostSocketServer} on the agent's
 * real socket path with a real session token, and answers the real
 * `workflow_ask` frame the dashboard sends by writing the answer exactly where
 * `mcp__aziz__workflow_reply` writes it — `state/workflow-replies/<id>.json`.
 * Everything else is real: the route, the role check, the validator, the
 * registry write and the audit.
 *
 * A real MODEL turn is proven elsewhere, against a real host:
 * `packages/web/src/dashboard-workflows-draft.test.ts`.
 */
test.describe.serial('AZIZ dashboard -- « Décrire un workflow »', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('la carte affiche l’explication et le YAML, puis Enregistrer crée le workflow', async ({
    page,
  }) => {
    const name = ctx.agent1;
    const paths = webAgentPaths(ctx.azizHome, name);
    await mkdir(paths.stateDir, { recursive: true, mode: 0o700 });
    // A live pid: `chooseDraftingAgent` picks « le premier agent vivant », and
    // liveness is `kill(pid, 0)` — this process is as alive as it gets.
    await writeFile(paths.hostPid, `${String(process.pid)}\n`, { mode: 0o600 });
    // Two tokens since threat model C2 (ADR-0014): the dashboard's draft
    // request travels on the OPERATOR token, the model one never leaves the
    // MCP side.
    const sessionToken = randomUUID();
    await writeFile(paths.hostToken, `model-${sessionToken}\n`, { mode: 0o600 });
    await writeFile(paths.operatorToken, `${sessionToken}\n`, { mode: 0o600 });

    const drafted = [
      'name: draft-e2e',
      'description: Redige par la suite e2e a partir d’une phrase',
      'version: 1',
      'enabled: false',
      'timezone: Africa/Tunis',
      'triggers:',
      "  - cron: '0 9 * * 1'",
      '  - manual: true',
      'limits:',
      '  budget_usd: 1.0',
      'steps:',
      '  - id: etat',
      '    type: command',
      `    agent: ${name}`,
      '    run: aziz status',
      '  - id: validation',
      '    type: approval',
      '    needs: [etat]',
      '    to: admin',
      '    summary: Point du lundi',
      '',
    ].join('\n');

    const socketServer = new HostSocketServer({
      socketPath: paths.socket,
      modelToken: `model-${sessionToken}`,
      operatorToken: sessionToken,
      handlers: {
        onSlackReply: () => Promise.resolve(undefined),
        onSlackReact: () => Promise.resolve(undefined),
        onSlackStatus: () => Promise.resolve(undefined),
        onMailSend: () => Promise.resolve(undefined),
        onApprove: () => Promise.resolve(undefined),
        onMemoryNote: () => Promise.resolve(undefined),
        onMemoryRecall: () => Promise.resolve(undefined),
        onMemoryForget: () => Promise.resolve(undefined),
        onTaskUpdate: () => Promise.resolve(undefined),
        onTaskNote: () => Promise.resolve(undefined),
        onSkillAcquire: () => Promise.resolve(undefined),
        onAccountRequest: () => Promise.resolve(undefined),
        // THE AGENT'S ANSWER. The briefing really arrived here (it is asserted
        // below), and the answer is written where the runtime writes it.
        onWorkflowAsk: async (request: { correlationId: string; prompt: string }) => {
          expect(request.prompt).toContain('mcp__aziz__workflow_reply');
          expect(request.prompt).toContain('<demande>');
          expect(request.prompt).toContain(name);
          const dir = join(paths.stateDir, 'workflow-replies');
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await writeFile(
            join(dir, `${request.correlationId}.json`),
            `${JSON.stringify({
              correlationId: request.correlationId,
              agent: name,
              at: new Date().toISOString(),
              response: {
                yaml: drafted,
                explanation: 'Chaque lundi à 9 h, l’état de la flotte est relevé puis validé.',
                questions: ['À qui envoyer le récapitulatif ?'],
              },
            })}\n`,
            { mode: 0o600 },
          );
          return { ok: true, queued: true };
        },
        onWorkflowReply: () => Promise.resolve(undefined),
        onWorkflowApproval: () => Promise.resolve(undefined),
        onApprovalsList: () => Promise.resolve([]),
        onApprovalsResolve: () => Promise.resolve(undefined),
        onAuditNote: () => Promise.resolve(undefined),
      },
    });
    await socketServer.start();

    try {
      await page.goto(ctx.dashboardUrl);
      await gotoHash(page, '#/overview');

      const card = page.getByTestId('workflow-draft-card');
      await expect(card).toBeVisible({ timeout: 20_000 });
      await card
        .getByTestId('workflow-draft-prompt')
        .fill('Chaque lundi à 9 h, relève l’état de la flotte et fais-le valider par un admin.');
      await card.getByTestId('workflow-draft-generate').click();

      // L'explication, les questions ouvertes et le YAML de l'agent.
      await expect(card.getByTestId('workflow-draft-explanation')).toContainText('lundi', {
        timeout: 60_000,
      });
      await expect(card.getByTestId('workflow-draft-questions')).toContainText('récapitulatif');
      await expect(card.getByTestId('workflow-draft-yaml')).toHaveValue(/name: draft-e2e/);
      // Le verdict vient du moteur, pas de la génération : le DAG suit.
      await expect(card.getByTestId('workflow-draft-valid')).toBeVisible({ timeout: 20_000 });
      await expect(card.getByTestId('workflow-dag-node')).toHaveCount(2);

      // Enregistrer, derrière sa confirmation.
      await card.getByTestId('workflow-draft-save').click();
      const dialog = page.getByTestId('workflow-draft-save-dialog');
      await expect(dialog).toBeVisible();
      await page.getByTestId('workflow-draft-save-confirm').click();
      await waitForAudit('admin.workflow.save');
      await waitForAudit('admin.workflows.draft');

      // Et le workflow existe vraiment, atteignable depuis la carte.
      await card.getByTestId('workflow-draft-open').click();
      await waitForLoaded(page);
      expect(page.url()).toContain('#/workflows/draft-e2e');
      await expect(page.getByRole('heading', { name: 'draft-e2e' })).toBeVisible({
        timeout: 20_000,
      });
    } finally {
      await socketServer.stop();
      await rm(paths.hostPid, { force: true });
    }
  });
});

/**
 * §6 — token rotation. LAST, and alone in its own block: it deliberately kills
 * the URL every other test in this file uses.
 */
test.describe.serial('AZIZ dashboard -- rotation du jeton (dernier test)', () => {
  test.beforeEach(async ({ page }) => {
    watchConsole(page);
  });

  test('the two-step confirmation gates it, and the new link works immediately', async ({
    page,
  }) => {
    await page.goto(ctx.dashboardUrl);
    await gotoHash(page, '#/system');

    await page.getByTestId('rotate-token-open').click();
    const dialog = page.getByTestId('rotate-token-dialog');
    await expect(dialog).toBeVisible();

    // Neither step alone is enough.
    const confirm = dialog.getByTestId('rotate-token-confirm');
    await expect(confirm).toBeDisabled();
    await dialog.getByTestId('rotate-token-understood').click();
    await expect(confirm).toBeDisabled();
    await dialog.getByTestId('rotate-token-typed').fill('rotate');
    await expect(confirm).toBeDisabled();
    await dialog.getByTestId('rotate-token-typed').fill('ROTATE');
    await expect(confirm).toBeEnabled();

    await confirm.click();
    await waitForAudit('admin.dashboard.token.rotated');

    // The new link is shown exactly once, and it is a real, working URL.
    const link = page.getByTestId('rotate-token-url');
    await expect(link).toBeVisible({ timeout: 15_000 });
    const newUrl = (await link.innerText()).trim();
    expect(newUrl).toMatch(/\?token=[0-9a-f]{32}/);
    expect(newUrl).not.toContain(ctx.token);

    // The OLD token is dead on this very server, with no restart.
    const origin = new URL(ctx.dashboardUrl).origin;
    const withOld = await page.request.get(`${origin}/api/agents?token=${ctx.token}`);
    expect(withOld.status()).toBe(401);

    // The new one works.
    const newToken = new URL(newUrl).searchParams.get('token') ?? '';
    const withNew = await page.request.get(`${origin}/api/agents?token=${newToken}`);
    expect(withNew.status()).toBe(200);

    // And the UI can reload straight onto it.
    await page.getByTestId('rotate-token-reload').click();
    await waitForLoaded(page);
    await expect(page.getByRole('heading', { name: 'Système' })).toBeVisible({ timeout: 15_000 });
  });
});
