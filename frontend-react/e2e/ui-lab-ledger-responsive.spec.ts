import {expect, test, type Browser, type BrowserContext, type Page} from "playwright/test";
import {expectLedgerGeometry, expectOpenOverlayWithinViewport, expectPaginationGeometry, expectSelectionStates, expectSelectionToolbarGeometry, openLedger, runUiLabSteps, viewports} from "./ui-lab-helpers";

interface ResponsiveStep {
  title: string;
  width: number;
  hasTouch?: boolean;
  run: (page: Page, reused?: boolean) => Promise<void>;
}

const steps: ResponsiveStep[] = [
  ...viewports.map((width) => ({
    title: `invariantes móviles mineral / ${width}`,
    width,
    run: async (page: Page, reused = false) => {
      if (reused) {
        await prepareReusedLedger(page);
        await page.getByRole("button", {name: "Restablecer contenido"}).click();
      } else {
        await openLedger(page, `mineral-${width}`);
      }
      await page.getByRole("button", {name: "Probar contenido largo"}).click();
      await expectLedgerGeometry(page);
      const day = page.locator(".ui-statement-ledger__day > h2 time").first();
      await expect(day).toBeVisible();
      await expect(day).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}$/);
      await expect(day).toContainText(/de \p{L}+/u);
      await expectOpenOverlayWithinViewport(page, /Periodo:/);
      await expectOpenOverlayWithinViewport(page, "Filtros");
      await page.getByRole("button", {name: "Seleccionar"}).click();
      await expect(page.locator(".ui-ledger-filter-strip dialog[open]")).toHaveCount(0);
      await expect(page.getByRole("button", {name: "Seleccionar"})).toHaveCount(0);
      await expect(page.getByLabel("Búsqueda")).toBeDisabled();
      await expect(page.getByRole("button", {name: /Periodo:/})).toBeDisabled();
      await expect(page.getByRole("button", {name: "Filtros", exact: true})).toBeDisabled();
      await page.getByRole("checkbox", {name: "Seleccionar Ingreso extraordinario con una descripción deliberadamente extensa para comprobar la lectura móvil", exact: true}).click();
      await page.getByRole("checkbox", {name: "Seleccionar Gasto con descripción extensa para comprobar que el importe negativo conserva su columna", exact: true}).click();
      const toolbar = page.getByRole("region", {name: "Acciones de selección"});
      await expect(toolbar.getByRole("paragraph")).toMatchAriaSnapshot("- paragraph: 2 seleccionados");
      await expectLedgerGeometry(page);
      await expectSelectionToolbarGeometry(page);
      if (width === 393 || width === 1280) await expectSelectionStates(page);
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      const toolbarTop = await page.getByRole("region", {name: "Acciones de selección"}).evaluate((toolbar) => toolbar.getBoundingClientRect().top);
      expect(toolbarTop).toBeGreaterThanOrEqual(0);
      await page.getByRole("button", {name: "Cancelar selección"}).click();
    },
  })),
  ...[393, 1280].map((width) => ({
    title: `Basalt Ledger v2 selección / ${width}`,
    width,
    run: async (page: Page) => {
      await openLedger(page, `basalt-${width}`);
      await page.getByLabel("Tema del experimento").selectOption("basalt");
      await expectLedgerGeometry(page);
      await expectOpenOverlayWithinViewport(page, "Filtros");
      await page.getByRole("button", {name: "Seleccionar"}).click();
      await expect(page.locator(".ui-ledger-filter-strip dialog[open]")).toHaveCount(0);
      await page.getByRole("checkbox", {name: "Seleccionar Nómina septiembre 2026", exact: true}).click();
      await expectSelectionStates(page);
      await expectLedgerGeometry(page);
      await expectSelectionToolbarGeometry(page);
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      const toolbarTop = await page.getByRole("region", {name: "Acciones de selección"}).evaluate((toolbar) => toolbar.getBoundingClientRect().top);
      expect(toolbarTop).toBeGreaterThanOrEqual(0);
      await page.getByRole("button", {name: "Cancelar selección"}).click();
    },
  })),
  ...(["mineral", "basalt"] as const).flatMap((theme) =>
    ([320, 768, 1280] as const).map((width) => ({
      title: `reflow totales largos M6 · ${theme} / ${width}`,
      width,
      hasTouch: true,
      run: async (page: Page, reused = false) => {
        if (reused) {
          await prepareReusedLedger(page);
        } else {
          await openLedger(page, `long-total-${theme}-${width}`);
        }
        await page.getByLabel("Tema del experimento").selectOption(theme);
        // Stress de presentación: el consumidor entrega este texto numérico;
        // no se simulan un millón de movimientos ni llamadas de datos.
        await page.getByRole("navigation", {name: "Páginas de movimientos"}).getByRole("status").evaluate((status) => {
          status.textContent = "999921–999928 de 1000000 movimientos";
        });
        await expectPaginationGeometry(page);
      },
    })),
  ),
];

async function prepareReusedLedger(page: Page) {
  await expect(page.getByLabel("Escenario de ledger archetype")).toBeVisible();
  await page.evaluate(async () => {
    window.scrollTo(0, 0);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

async function runResponsiveSteps(browser: Browser, scenarioSteps: readonly ResponsiveStep[]) {
  await runUiLabSteps(
    browser,
    scenarioSteps.map((scenario) => ({
      title: scenario.title,
      hasTouch: scenario.hasTouch,
      viewport: {width: scenario.width, height: 900},
      run: scenario.run,
    })),
    (scenario, page) => scenario.run(page),
  );
}

async function runTouchReflowStepsWithPageReuse(browser: Browser, scenarioSteps: readonly ResponsiveStep[]) {
  const errors: unknown[] = [];
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  for (const scenario of scenarioSteps) {
    try {
      await test.step(scenario.title, async () => {
        const reused = page !== undefined;
        if (!context || !page) {
          context = await browser.newContext(scenario.hasTouch === undefined ? undefined : {hasTouch: scenario.hasTouch});
          page = await context.newPage();
        }
        const stepPage = page;
        await stepPage.setViewportSize({width: scenario.width, height: 900});
        await scenario.run(stepPage, reused);
      }, {timeout: 30_000});
    } catch (error) {
      errors.push(error);
      await page?.close().catch(() => undefined);
      await context?.close().catch(() => undefined);
      page = undefined;
      context = undefined;
    }
  }

  await page?.close().catch(() => undefined);
  await context?.close().catch(() => undefined);
  if (errors.length) throw new AggregateError(errors, `${errors.length} scenario(s) failed`);
}

async function runMineralStressStepsWithPageReuse(browser: Browser, scenarioSteps: readonly ResponsiveStep[]) {
  const errors: unknown[] = [];
  let context: BrowserContext | undefined;
  let page: Page | undefined;

  for (const scenario of scenarioSteps) {
    try {
      await test.step(scenario.title, async () => {
        const reused = page !== undefined;
        if (!context || !page) {
          context = await browser.newContext();
          page = await context.newPage();
        }
        const stepPage = page;
        await stepPage.setViewportSize({width: scenario.width, height: 900});
        await scenario.run(stepPage, reused);
      }, {timeout: 30_000});
    } catch (error) {
      errors.push(error);
      await page?.close().catch(() => undefined);
      await context?.close().catch(() => undefined);
      page = undefined;
      context = undefined;
    }
  }

  await page?.close().catch(() => undefined);
  await context?.close().catch(() => undefined);
  if (errors.length) throw new AggregateError(errors, `${errors.length} scenario(s) failed`);
}

const mineralFirstSteps = steps.slice(0, 3);
const mineralSecondSteps = steps.slice(3, viewports.length);
const basaltAndReflowSteps = steps.slice(viewports.length);

test("el ledger preserva invariantes responsive mineral (viewports estrechos)", {tag: ["@responsive", "@critical", "@full"]}, async ({browser}) => {
  test.setTimeout(mineralFirstSteps.length * 30_000);
  await runResponsiveSteps(browser, mineralFirstSteps);
});

test("el ledger preserva invariantes responsive mineral (viewports amplios)", {tag: ["@responsive", "@critical", "@full"]}, async ({browser}) => {
  test.setTimeout(mineralSecondSteps.length * 30_000);
  await runMineralStressStepsWithPageReuse(browser, mineralSecondSteps);
});

const basaltSelectionSteps = basaltAndReflowSteps.filter((scenario) => scenario.hasTouch !== true);
const longTotalReflowSteps = basaltAndReflowSteps.filter((scenario) => scenario.hasTouch === true);

test("el ledger preserva selección Basalt y reflow M6", {tag: ["@responsive", "@critical", "@full"]}, async ({browser}) => {
  test.setTimeout(basaltAndReflowSteps.length * 30_000);
  const errors: unknown[] = [];
  try {
    await runResponsiveSteps(browser, basaltSelectionSteps);
  } catch (error) {
    errors.push(error);
  }
  try {
    await runTouchReflowStepsWithPageReuse(browser, longTotalReflowSteps);
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) throw new AggregateError(errors, `${errors.length} responsive group(s) failed`);
});
