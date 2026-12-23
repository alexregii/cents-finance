import {expect, test, type Page} from "playwright/test";
import {expectLedgerGeometry, expectSameHorizontalPosition, expectSameVerticalLayout, ledgerContentAmountPosition, openLedger, resetLedgerScroll, runUiLabSteps, selectionToolbarLayout} from "./ui-lab-helpers";

const ctaScenarios = [
  {touch: false, width: 1280, theme: "mineral", tags: ["@critical"]},
  {touch: true, width: 393, theme: "mineral", tags: ["@focused", "@critical"]},
  {touch: true, width: 320, theme: "basalt", tags: ["@full"]},
  {touch: true, width: 1280, theme: "basalt", tags: ["@full"]},
] as const;

const persistentScenarios = [
  {touch: true, width: 393, theme: "mineral", state: {count: 2, availability: "mixed"}, tags: ["@critical"]},
  {touch: false, width: 1280, theme: "basalt", state: {count: 2, availability: "blocked"}, tags: ["@full"]},
] as const;

async function verifyCtaContinuity(page: Page, testInfo: Parameters<Parameters<typeof test>[2]>[1], scenario: (typeof ctaScenarios)[number]) {
  await openLedger(page, `cta-${scenario.theme}-${scenario.width}`);
  await page.getByLabel("Tema del experimento").selectOption(scenario.theme);
  const browseLayout = await selectionToolbarLayout(page);
  const button = page.locator(".ui-selection-toolbar__toggle");
  const first = page.locator(".ui-statement-ledger__row").first();
  await expect(first.getByRole("checkbox")).toHaveCount(0);
  await expect(first.locator(".ui-overflow-menu__trigger")).toHaveCount(1);
  const original = await button.elementHandle();
  const position = () => button.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {left: rect.left + scrollX, top: rect.top + scrollY, width: rect.width, height: rect.height};
  });
  await button.focus();
  const before = await position();
  const ledgerBefore = await ledgerContentAmountPosition(page);
  await button.press("Enter");
  await expect(page.getByRole("region", {name: "Acciones de selección"})).toBeVisible();
  await expect(button).toHaveText("Cancelar");
  await expect(button).toBeFocused();
  expectSameVerticalLayout(await selectionToolbarLayout(page), browseLayout);
  await expectLedgerGeometry(page);
  // Selection replaces the trigger in its existing column. The old menu cannot receive focus.
  await expect(page.locator(".ui-statement-ledger__menu")).toHaveCount(0);
  await expect(first.getByRole("checkbox")).toBeVisible();
  if ([393, 1280].includes(scenario.width)) await page.screenshot({path: testInfo.outputPath("selection.png"), fullPage: false});
  expect(await position()).toEqual(before);
  expectSameHorizontalPosition(await ledgerContentAmountPosition(page), ledgerBefore);
  expect(await button.evaluate((element, previous) => element === previous, original)).toBe(true);
  await expect(page.getByRole("button", {name: "Cancelar selección"})).toHaveCount(1);
  await button.press("Enter");
  await expect(button).toHaveText("Seleccionar");
  await expect(button).toBeFocused();
  expectSameVerticalLayout(await selectionToolbarLayout(page), browseLayout);
  expect(await position()).toEqual(before);
  expectSameHorizontalPosition(await ledgerContentAmountPosition(page), ledgerBefore);
  await expect(first.getByRole("checkbox")).toHaveCount(0);
  await expect(first.locator(".ui-overflow-menu__trigger")).toBeEnabled();
  await expect(page.getByRole("region", {name: "Acciones de selección"})).toHaveCount(0);
  await expectLedgerGeometry(page);
  if (scenario.touch) {
    await button.tap();
    await expect(button).toBeFocused();
    await expect(button).toHaveText("Cancelar");
    expect(await position()).toEqual(before);
    await button.tap();
    await expect(button).toBeFocused();
    await expect(button).toHaveText("Seleccionar");
  }
}

async function verifyPersistentExit(page: Page, testInfo: Parameters<Parameters<typeof test>[2]>[1], scenario: (typeof persistentScenarios)[number]) {
  const {state} = scenario;
  await openLedger(page, `persistent-exit-${scenario.theme}-${scenario.width}`);
  await page.getByLabel("Tema del experimento").selectOption(scenario.theme);
  await resetLedgerScroll(page);
  await page.locator("main.ui-lab").evaluate((root) => root.classList.remove("ui-input-modality"));
  await page.getByRole("button", {name: "Probar contenido largo"}).click();
  await page.getByLabel("Disponibilidad masiva").selectOption(state.availability);
  await resetLedgerScroll(page);
  const browseLayout = await selectionToolbarLayout(page);
  const button = page.getByRole("button", {name: "Seleccionar", exact: true});
  if (scenario.touch) await button.tap();
  else { await button.focus(); await button.press("Enter"); }
  const cancel = page.getByRole("button", {name: "Cancelar selección", exact: true});
  await expect(cancel).toBeFocused();
  await resetLedgerScroll(page);
  const emptySelectionLayout = await selectionToolbarLayout(page);
  expectSameVerticalLayout(emptySelectionLayout, browseLayout);
  await expect(cancel).toHaveCSS("outline-style", scenario.touch ? "none" : "solid");
  if (!scenario.touch) expect(await cancel.evaluate((element) => parseFloat(getComputedStyle(element).outlineWidth))).toBeGreaterThanOrEqual(2);
  for (let index = 0; index < state.count; index++) await page.getByRole("checkbox").nth(index).click();
  const selectedLayout = await selectionToolbarLayout(page);
  expect(selectedLayout.toolbarHeight).toBeGreaterThanOrEqual(emptySelectionLayout.toolbarHeight - 0.5);
  const toolbar = page.getByRole("region", {name: "Acciones de selección"});
  // The animated digit wheel contains all ten digits. Assert the announced value.
  const suffix = state.availability === "blocked" ? " · No hay acciones disponibles." : "";
  await expect(toolbar.getByRole("paragraph")).toMatchAriaSnapshot(`- paragraph: ${state.count} seleccionados${suffix}`);
  if (state.availability === "mixed") {
    await toolbar.getByRole("button", {name: "Categorizar"}).focus();
    await toolbar.getByRole("button", {name: "Categorizar"}).press("Enter");
    await expect(toolbar).toContainText("La selección contiene movimientos no compatibles");
  }
  await cancel.focus();
  await page.evaluate(async () => {
    scrollTo(0, document.documentElement.scrollHeight);
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  const exit = await cancel.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {top: rect.top, bottom: rect.bottom, viewport: innerHeight, reachable: hit === element || element.contains(hit), scrolled: scrollY};
  });
  expect(exit.scrolled).toBeGreaterThan(200);
  expect(exit.top).toBeGreaterThanOrEqual(0);
  expect(exit.bottom).toBeLessThanOrEqual(exit.viewport);
  expect(exit.reachable).toBe(true);
  await expect(page.getByRole("button", {name: "Cancelar selección"})).toHaveCount(1);
  if (scenario.touch) await cancel.tap();
  else await cancel.press("Enter");
  await expect(page.getByRole("region", {name: "Acciones de selección"})).toHaveCount(0);
  await expect(page.getByRole("checkbox")).toHaveCount(0);
  const restored = page.getByRole("button", {name: "Seleccionar", exact: true});
  await expect(restored).toBeFocused();
  await expect(restored).toHaveCSS("outline-style", scenario.touch ? "none" : "solid");
  const after = await restored.boundingBox();
  expect(after!.y).toBeGreaterThanOrEqual(0);
  expect(after!.y + after!.height).toBeLessThanOrEqual(700);
  if (state.availability === "mixed") await page.screenshot({path: testInfo.outputPath("scrolled-selection.png"), fullPage: false});
}

const selectionTestTags = ["@selection", "@focused", "@critical", "@full"];

function registerSelectionScenario(
  title: string,
  hasTouch: boolean,
  viewport: {width: number; height: number},
  run: (page: Page, testInfo: Parameters<Parameters<typeof test>[2]>[1]) => Promise<void>,
) {
  test(title, {tag: selectionTestTags}, async ({browser}, testInfo) => {
    test.setTimeout(30_000);
    const step = {
      title,
      timeout: 30_000,
      hasTouch,
      viewport,
      run: (page: Page) => run(page, testInfo),
    };
    await runUiLabSteps(browser, [step], (currentStep, page) => currentStep.run(page));
  });
}

for (const scenario of ctaScenarios) {
  const modality = scenario.touch ? "touch" : "keyboard";
  registerSelectionScenario(
    `continuidad CTA · ${modality} › ${scenario.theme} / ${scenario.width} ${scenario.tags.join(" ")}`,
    scenario.touch,
    {width: scenario.width, height: 900},
    (page, testInfo) => verifyCtaContinuity(page, testInfo, scenario),
  );
}

for (const scenario of persistentScenarios) {
  const modality = scenario.touch ? "touch" : "keyboard";
  registerSelectionScenario(
    `salida persistente · ${modality} › ${scenario.theme} / ${scenario.width} / ${scenario.state.availability} ${scenario.tags.join(" ")}`,
    scenario.touch,
    {width: scenario.width, height: 700},
    (page, testInfo) => verifyPersistentExit(page, testInfo, scenario),
  );
}
