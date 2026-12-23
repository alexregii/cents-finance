import {expect, test, type Locator, type Page} from "playwright/test";
import {fileURLToPath} from "node:url";
import path from "node:path";
import fs from "node:fs";
import {runUiLabSteps} from "./ui-lab-helpers";

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const evidenceRoot = path.join(projectDir, "docs/evidence");
const evidenceLockRoot = path.join(projectDir, ".e2e-ui-lab");

async function withEvidenceWriteLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const evidenceLockDir = path.join(evidenceLockRoot, `evidence-${key}.lock`);
  fs.mkdirSync(evidenceLockRoot, {recursive: true});
  const deadline = Date.now() + 180_000;
  while (true) {
    try {
      fs.mkdirSync(evidenceLockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      if (Date.now() > deadline) throw new Error(`Timeout esperando el lock de evidencia en ${evidenceLockDir}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await run();
  } finally {
    fs.rmSync(evidenceLockDir, {recursive: true, force: true});
  }
}

async function openReview(page: Page, queryKey: string, width: number) {
  await page.setViewportSize({width, height: 900});
  await page.goto(`/ui-lab.html?e2e=${queryKey}-${width}#review-archetype`);
  const review = page.getByRole("region", {name: "Escenario de Revisión"});
  await expect(review).toBeVisible();
  return review;
}

async function resizeLoadedReview(page: Page, width: number) {
  if (page.viewportSize()?.width !== width || page.viewportSize()?.height !== 900) {
    await page.setViewportSize({width, height: 900});
  }
  const review = page.getByRole("region", {name: "Escenario de Revisión"});
  await expect(review).toBeVisible();
  return review;
}

async function closeLabAndBlur(page: Page) {
  await page.evaluate(async () => {
    const details = document.querySelector<HTMLDetailsElement>(".ui-review-archetype__lab-controls");
    if (details) details.open = false;
    (document.activeElement as HTMLElement | null)?.blur();
    window.scrollTo(0, 0);
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

async function save(dir: string, locator: Locator, filename: string, animations: "disabled" | "allow" = "disabled") {
  await locator.screenshot({path: path.join(dir, filename), animations});
}

async function savePage(dir: string, page: Page, filename: string, fullPage = true, animations: "disabled" | "allow" = "disabled") {
  await page.screenshot({path: path.join(dir, filename), fullPage, animations});
}

async function chooseState(review: Locator, page: Page, state: string) {
  await review.getByText("Probar estados del arquetipo").click();
  await review.getByRole("combobox", {name: "Estado de página"}).selectOption(state);
  await closeLabAndBlur(page);
}

async function runC33Evidence(page: Page) {
  const dir = path.join(evidenceRoot, "r2-c3-3");
  fs.mkdirSync(dir, {recursive: true});

  let review = await openReview(page, "review-c3-3-evidence", 1280);
  await closeLabAndBlur(page);
  await savePage(dir, page, "desktop-1280-normal.png");
  await chooseState(review, page, "many");
  await savePage(dir, page, "desktop-1280-many.png");

  review = await openReview(page, "review-c3-3-evidence", 1280);
  await closeLabAndBlur(page);
  await save(dir, review.locator('[data-review-item="review-blocked"]'), "desktop-1280-blocked.png");

  review = await openReview(page, "review-c3-3-evidence", 390);
  await closeLabAndBlur(page);
  await save(dir, review, "mobile-390-normal.png");
  await save(dir, review.locator('[data-review-item="review-new-prepared"]'), "mobile-390-prepared-footer.png");
  await save(dir, review.locator('[data-review-item="review-refund-dependent"]'), "mobile-390-refund-dependency.png");

  const blocked = review.locator('[data-review-item="review-blocked"]');
  await save(dir, blocked, "mobile-390-blocked.png");
  await save(dir, blocked, "mobile-390-amount-error.png");

  const selectorCard = review.locator('[data-review-item="review-new-prepared"]');
  await selectorCard.getByRole("button", {name: "Cuenta: Santander"}).click();
  await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('[data-review-item="review-new-prepared"]');
    if (card) window.scrollTo(0, Math.max(0, card.getBoundingClientRect().top + window.scrollY - 80));
  });
  await savePage(dir, page, "mobile-390-selector-open.png", false);
  await selectorCard.getByRole("combobox", {name: "Cuenta"}).press("Escape");

  const exitingCard = review.locator('[data-review-item="review-prepared-pending"]');
  await exitingCard.getByRole("button", {name: "Incorporar"}).click();
  await expect(exitingCard).toHaveAttribute("data-review-exiting", "true");
  await savePage(dir, page, "mobile-390-exit.png", false, "allow");

  for (const [state, filename] of [["loading", "mobile-390-loading.png"], ["error", "mobile-390-error.png"], ["empty", "mobile-390-empty.png"]] as const) {
    review = await openReview(page, "review-c3-3-evidence", 390);
    await chooseState(review, page, state);
    await save(dir, review, filename);
  }
}

async function runC4Evidence(page: Page) {
  const dir = path.join(evidenceRoot, "r2-c4");
  fs.mkdirSync(dir, {recursive: true});

  let review = await openReview(page, "review-c4-evidence", 1280);
  await closeLabAndBlur(page);
  await savePage(dir, page, "desktop-1280-normal.png");
  await chooseState(review, page, "many");
  await savePage(dir, page, "desktop-1280-many.png");

  review = await openReview(page, "review-c4-evidence", 1280);
  await closeLabAndBlur(page);
  await save(dir, review.locator('[data-review-item="review-blocked"]'), "desktop-1280-blocked.png");

  review = await openReview(page, "review-c4-evidence", 390);
  await closeLabAndBlur(page);
  await save(dir, review, "mobile-390-normal.png");
  await save(dir, review.locator('[data-review-item="review-new-prepared"]'), "mobile-390-prepared-footer.png");
  await save(dir, review.locator('[data-review-item="review-refund-dependent"]'), "mobile-390-refund-dependency.png");

  const blocked = review.locator('[data-review-item="review-blocked"]');
  await expect(blocked.locator("[data-review-blocking-summary]")).toContainText("Hay 3 problemas que impiden la importación");
  await save(dir, blocked, "mobile-390-blocked.png");
  await save(dir, blocked, "mobile-390-amount-error.png");

  const selectorCard = review.locator('[data-review-item="review-new-prepared"]');
  await selectorCard.getByRole("button", {name: "Cuenta: Santander"}).click();
  await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('[data-review-item="review-new-prepared"]');
    if (card) window.scrollTo(0, Math.max(0, card.getBoundingClientRect().top + window.scrollY - 80));
  });
  await savePage(dir, page, "mobile-390-selector-open.png", false);
  await selectorCard.getByRole("combobox", {name: "Cuenta"}).press("Escape");

  const exitingCard = review.locator('[data-review-item="review-prepared-pending"]');
  await exitingCard.getByRole("button", {name: "Incorporar"}).click();
  await expect(exitingCard).toHaveAttribute("data-review-exiting", "true");
  await savePage(dir, page, "mobile-390-exit.png", false, "allow");

  for (const [state, filename] of [["loading", "mobile-390-loading.png"], ["error", "mobile-390-error.png"], ["empty", "mobile-390-empty.png"]] as const) {
    review = await openReview(page, "review-c4-evidence", 390);
    await chooseState(review, page, state);
    await save(dir, review, filename);
  }
}

async function runC41Evidence(page: Page) {
  const dir = path.join(evidenceRoot, "r2-c4-1");
  fs.mkdirSync(dir, {recursive: true});
  let openSequence = 0;

  const openSequenced = (width: number) => openReview(page, `review-c4-1-evidence-${++openSequence}`, width);
  const resizeSequenced = (width: number) => resizeLoadedReview(page, width);
  const settle = async () => {
    await closeLabAndBlur(page);
    await page.mouse.move(1, 1);
  };
  const editField = async (card: Locator, buttonName: string, label: string, value: string) => {
    await card.getByRole("button", {name: buttonName}).click();
    const input = card.getByLabel(label);
    await input.fill(value);
    await input.press("Enter");
  };
  const makeSelection = async (review: Locator) => {
    await review.getByRole("button", {name: "Seleccionar", exact: true}).click();
    for (const id of ["review-new-prepared", "review-batch-a"]) {
      await review.locator(`[data-review-item="${id}"]`).getByRole("checkbox").check();
    }
  };
  const makeChangedMultiField = async (review: Locator) => {
    const card = review.locator('[data-review-item="review-modified-prepared"]');
    await editField(card, "Concepto: Compra semanal", "Concepto", "Compra semanal confirmada");
    await editField(card, "Fecha: 03/09/2026", "Fecha", "2026-09-04");
    await expect(card.locator(".ui-review-inline__change")).toHaveCount(3);
    return card;
  };

  let review = await openSequenced(1280);
  await settle();
  await save(dir, review, "desktop-1280-normal.png");

  review = await resizeSequenced(1280);
  await save(dir, review.locator('[data-review-item="review-new-prepared"]'), "desktop-1280-footer.png");

  review = await resizeSequenced(1280);
  await save(dir, review.locator('[data-review-item="review-blocked"]'), "desktop-1280-blocked.png");

  review = await resizeSequenced(1280);
  await makeSelection(review);
  await settle();
  await save(dir, review, "desktop-1280-selection.png");

  review = await openSequenced(1280);
  await save(dir, review.locator('[data-review-item="review-modified-prepared"]'), "desktop-1280-changed-simple.png");

  review = await resizeSequenced(1280);
  const changedMulti = await makeChangedMultiField(review);
  await settle();
  await save(dir, changedMulti, "desktop-1280-changed-multi.png");
  const changedFocus = changedMulti.locator('[data-review-inline-field="account"] .ui-review-inline__value');
  await changedFocus.focus();
  await save(dir, changedMulti, "desktop-1280-changed-focus.png");
  await changedFocus.blur();

  review = await openSequenced(1280);
  const desktopDetails = review.locator('[data-review-item="review-new-prepared"]');
  await desktopDetails.getByRole("button", {name: "Más detalles"}).click();
  await page.waitForTimeout(320);
  await settle();
  await save(dir, desktopDetails, "desktop-1280-details-open.png");

  review = await openSequenced(390);
  await settle();
  await save(dir, review, "mobile-390-normal.png");

  review = await resizeSequenced(390);
  await settle();
  await save(dir, review.locator('[data-review-item="review-blocked"]'), "mobile-390-blocked.png");

  review = await resizeSequenced(320);
  await settle();
  await save(dir, review.locator('[data-review-item="review-blocked"]'), "mobile-320-blocked.png");

  review = await openSequenced(390);
  await makeSelection(review);
  await settle();
  await savePage(dir, page, "mobile-390-selection.png", false);

  review = await resizeSequenced(390);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await page.waitForTimeout(32);
  await savePage(dir, page, "mobile-390-selection-scrolled.png", false);

  review = await openSequenced(320);
  await makeSelection(review);
  await settle();
  await savePage(dir, page, "mobile-320-selection.png", false);

  review = await openSequenced(390);
  await save(dir, review.locator('[data-review-item="review-new-prepared"]'), "mobile-390-footer.png");

  review = await openSequenced(390);
  const mobileChanged = await makeChangedMultiField(review);
  await settle();
  await save(dir, mobileChanged, "mobile-390-changed.png");

  review = await openSequenced(390);
  const mobileDetails = review.locator('[data-review-item="review-new-prepared"]');
  await mobileDetails.getByRole("button", {name: "Más detalles"}).click();
  await page.waitForTimeout(320);
  await settle();
  await save(dir, mobileDetails, "mobile-390-details-open.png");

  review = await openSequenced(390);
  await save(dir, review.locator('[data-review-item="review-refund-dependent"]'), "mobile-390-refund-dependency.png");
}

const evidenceRuns = [
  {key: "r2-c3-3", title: "R2-C3.3 con el Lab cerrado", run: runC33Evidence},
  {key: "r2-c4", title: "R2-C4 con fixtures sintéticos y Lab cerrado", run: runC4Evidence},
  {key: "r2-c4-1", title: "R2-C4.1 sin sobrescribir R2-C4", run: runC41Evidence},
] as const;

for (const evidenceRun of evidenceRuns) {
  test(evidenceRun.title, {tag: "@evidence"}, async ({browser}) => {
    test.setTimeout(120_000);
    await withEvidenceWriteLock(evidenceRun.key, () =>
      runUiLabSteps(
        browser,
        [{title: evidenceRun.title, timeout: 120_000, run: evidenceRun.run}],
        (entry, page) => entry.run(page),
      ),
    );
  });
}
