import {randomUUID} from "node:crypto";
import {readFileSync} from "node:fs";
import type {Page, TestInfo} from "playwright/test";
import {expectBusyButtonFocused} from "./dialog-helpers";
import {apiContext, expect, openApp, replaceControlledInput, appStep, test, toggleAmounts} from "./helpers";
import type {MonthlyCloseState, MonthStatisticsPayload, StatisticsPayload} from "../src/features/statistics/types";
import {de} from "../src/shared/i18n/de";
import {en} from "../src/shared/i18n/en";
import {es} from "../src/shared/i18n/es";
import {fr} from "../src/shared/i18n/fr";

const scenarioTimeout = 45_000;

type StatisticsScope = "chromium" | "webkit" | "shared";

function addStatisticsStep(scope: StatisticsScope, title: string, run: (page: Page, testInfo: TestInfo) => Promise<void>) {
  const group = scope === "shared"
    ? "Estadísticas conserva drill-down y capturas completas"
    : `Estadísticas conserva escenarios y layout @${scope}-only`;
  test(`${group} — ${title}`, appStep(scenarioTimeout, run));
}

const statisticsScreenshotFixture = JSON.parse(readFileSync(new URL("./fixtures/statistics-screenshot-2026-11-03.json", import.meta.url), "utf8")) as StatisticsPayload;
// The seed has recorded months through July and empty months from August.
const seededDates = "date_from=2025-12-01&date_to=2026-11-30";
const seededStatistics = `/?tab=statistics&period=custom&${seededDates}`;
const seededReport = `/api/statistics/?period=custom&basis=analytics&${seededDates}`;
const openPresetStatistics = async (page: Page) => {
  await page.route(/\/api\/statistics\/\?period=12&basis=analytics$/, route => route.fulfill({json: statisticsScreenshotFixture}));
  await openApp(page, "/?tab=statistics");
};

const emptyStatisticsFixture: StatisticsPayload = {
  ...statisticsScreenshotFixture,
  summary: {income: 0, net_expense: 0, refunds_applied: 0, analytical_result: 0, savings_rate: null},
  activity_status: "unknown",
  comparison: {...statisticsScreenshotFixture.comparison, previous_activity_status: "unknown", is_comparable: false},
  monthly_series: [],
  categories: [],
};

const reportTable = (page: Page) => page.getByRole("table", {name: "Datos de evolución mensual"});
const categoryTable = (page: Page) => page.getByRole("table", {name: "Distribución del periodo por familias principales"});
const monthSelector = (page: Page) => page.getByLabel("Mes para profundizar");
const monthlyTableTrigger = (page: Page) => page.locator(".stats-month-table-trigger");
const filterSheet = (page: Page) => page.getByRole("dialog", {name: "Cambiar periodo y base"});
const analysisSheet = (page: Page) => page.getByRole("dialog", {name: /^Análisis (avanzado|de gastos)$/});

const waitForStableStatisticsLayout = async (page: Page) => {
  await expect(page.locator(".chart-engine-loading")).toHaveCount(0);
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.evaluate(() => new Promise<void>((resolve) => {
    let previous = "";
    let stableFrames = 0;
    const sample = () => {
      const current = JSON.stringify([".stats-trend-panel .chart-block", ".stats-trend-panel .stats-month-picker-row"].map((selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return rect ? [rect.x, rect.y, rect.width, rect.height] : null;
      }));
      stableFrames = current === previous ? stableFrames + 1 : 0;
      previous = current;
      if (stableFrames >= 3) resolve();
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
};

const selectMonthWithStatus = async (page: Page, status: "recorded" | "unknown") => {
  const options = monthSelector(page).locator("option");
  for (let index = 1; index < await options.count(); index += 1) {
    const option = options.nth(index);
    const label = await option.innerText();
    const matches = status === "unknown" ? label.includes("· ?") : !label.includes("· ?");
    if (!matches) continue;
    const value = await option.getAttribute("value");
    if (!value) continue;
    await monthSelector(page).selectOption(value);
    return value;
  }
  throw new Error(`El informe no ofrece ningún mes con estado ${status}.`);
};

const selectOldestAvailableMonth = async (page: Page) => {
  const options = monthSelector(page).locator("option");
  const option = options.nth((await options.count()) - 1);
  const value = await option.getAttribute("value");
  if (!value) throw new Error("El informe no ofrece ningún mes seleccionable.");
  await monthSelector(page).selectOption(value);
  return value;
};

const todayInMadrid = () =>
  new Intl.DateTimeFormat("sv-SE", {timeZone: "Europe/Madrid"}).format(new Date());

const waitForStatistics = async (page: Page) => {
  await expect(page.getByRole("heading", {name: "Resultado del periodo"})).toBeVisible();
  await expect(monthSelector(page)).toBeVisible();
  await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
};

test("anima el resumen de Estadísticas al cambiar de periodo sin montar animaciones en el detalle", {tag: "@app-critical"}, async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.route("**/api/statistics/?**", async (route) => {
    const period = new URL(route.request().url()).searchParams.get("period");
    const report = statisticsScreenshotFixture;
    await route.fulfill({json: period === "6" ? {
      ...report,
      scope: {...report.scope, period, label: "6 meses de prueba"},
      summary: {...report.summary, analytical_result: 632.25},
    } : report});
  });
  await openApp(page, "/?tab=statistics&period=12");
  await waitForStatistics(page);
  await expect(page.locator(".category-donut .donut-copy")).toContainText("8542,05");
  const analysis = analysisSheet(page);
  const detail = page.locator(".stats-view number-flow-react:not(.stats-summary-panel *)");
  await expect(analysis).toHaveCount(0);
  await expect(page.locator(".stats-advanced-analysis-content")).toHaveCount(0);
  await expect(page.locator(".category-summary-table tbody tr")).toHaveCount(0);
  await expect(detail).toHaveCount(0);

  await page.getByRole("button", {name: "Cambiar informe"}).click();
  await page.getByRole("button", {name: "6 meses", exact: true}).click();
  await expect(page.getByText("6 meses de prueba", {exact: true})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(filterSheet(page)).toHaveCount(0);
  await expect(page.getByLabel(/Resultado del periodo: 632,25/).locator("number-flow-react")).toHaveCount(1);
  await page.getByRole("button", {name: /Análisis avanzado/}).click();
  await expect(analysis.getByRole("heading", {name: "Gasto por categoría y mes"})).toBeVisible();
  await expect(analysis.locator(".stats-matrix-family-total").getByLabel(/^Vivienda E2E:/)).toBeVisible();
  await expect(detail).toHaveCount(0);
});

const showRing = (page: Page) => page.getByRole("button", {name: "Ver anillo"}).click();

async function expectStatisticsCharts(page: Page, desktop = true) {
  await expect(page.locator(".stats-view")).toHaveAttribute("data-chart-engine", "svg");
  await expect(page.locator(".svg-flow-chart .svg-flow-bar-income").first()).toBeVisible();
  await expect(page.locator(".svg-flow-chart .svg-flow-bar-expense").first()).toBeVisible();
  if (desktop) await showRing(page);
  await expect(page.locator(".donut-svg .donut-segment")).toHaveCount(3);
}

addStatisticsStep("shared", "compara importes antes del anillo y acota el selector al desglose", async (page) => {
  await page.setViewportSize({width: 1366, height: 768});
  const report = statisticsScreenshotFixture;
  const amounts = [23894.55, 200.10, 192];
  const total = 24286.65;
  const categories = report.categories.map((row, i) => ({
    ...row, gross_expense: amounts[i], net_expense: amounts[i], refunds_applied: 0,
    percentage: Number((amounts[i] / total * 100).toFixed(1)), subcategories: [],
  }));
  const movements = "/?tab=transactions&date_from=2025-12-01&date_to=2026-11-03&analytics=included";
  await page.route("**/api/statistics/?**", route => route.fulfill({json: {
    ...report, categories, movements_url: movements,
    summary: {...report.summary, net_expense: total, analytical_result: report.summary.income - total},
    income_categories: [{family_id: 18, family_name: "Nómina", income: report.summary.income, percentage: 100, movements_url: movements + "&kind=income"}],
  }}));
  await openApp(page, "/?tab=statistics");
  await waitForStatistics(page);
  const scope = page.locator(".stats-scope-meta");
  await expect(scope).toContainText(report.scope.label);
  await expect(scope).toBeInViewport();
  const expenses = page.getByRole("region", {name: "Gastos por categoría"});
  const bars = expenses.locator(".stats-share > span");
  await expect(bars).toHaveCount(3);
  await expect(expenses.locator(".category-donut")).toHaveCount(0);
  expect((await scope.boundingBox())!.y).toBeLessThan((await expenses.boundingBox())!.y);
  const widths = await bars.evaluateAll(nodes => nodes.map(node => ({
    fill: node.getBoundingClientRect().width, track: node.parentElement!.getBoundingClientRect().width,
  })));
  // Layout engines round the painted width to a fraction of a CSS pixel.
  for (const [index, {fill, track}] of widths.entries()) expect(Math.abs(fill - track * amounts[index] / total)).toBeLessThan(0.02);
  expect(widths[1].fill).toBeGreaterThan(widths[2].fill);
  const values = expenses.locator("b");
  await expect(values.nth(1)).toContainText("200,10");
  await expect(values.nth(2)).toContainText("192,00");
  expect(new Set(await values.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().right))).size).toBe(1);
  const chart = expenses.getByRole("button", {name: "Ver anillo"});
  await chart.press("Enter");
  const list = expenses.getByRole("button", {name: "Ver barras"});
  await expect(list).toBeFocused();
  await expect(expenses.locator(".donut-segment")).toHaveCount(3);
  await expect(bars).toHaveCount(0);
  const sector = expenses.getByRole("button", {name: /Ocio E2E:/});
  const current = expenses.locator(".stats-category-quick-links a[aria-current=true]");
  const preview = expenses.locator(".stats-category-quick-links a[data-chart-focus]");
  const indicator = expenses.locator(".donut-focus");
  await expenses.getByRole("button", {name: /Comida E2E:/}).press("Space");
  await page.keyboard.press("Tab");
  await expect(sector).toBeFocused();
  await expect(sector).toHaveAttribute("aria-pressed", "false");
  await expect(sector).toHaveCSS("outline-style", "none");
  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveCSS("pointer-events", "none");
  await expect(current).toHaveAttribute("href", categories[1].movements_url);
  await expect(expenses.locator(".donut-copy--selected")).toHaveAttribute("href", categories[1].movements_url);
  await expect(preview).toHaveAttribute("href", categories[2].movements_url);
  for (const text of ["strong", "small", ".ui-money-amount"]) {
    await expect(preview.locator(text)).toHaveCSS("text-decoration-line", "underline");
  }
  await page.keyboard.press("Enter");
  await expect(current).toHaveAttribute("href", categories[2].movements_url);
  await page.keyboard.press("Escape");
  await expect(current).toHaveCount(0);
  await expect(sector).toBeFocused();
  await expect(indicator).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(expenses.locator(".donut-copy--selected")).toBeFocused();
  await expect(indicator).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  await list.press("Enter");
  await expect(chart).toBeFocused();
  await expect(current).toHaveAttribute("href", categories[2].movements_url);
  await expect(current.locator(".stats-share")).toBeVisible();
  await chart.press("Enter");
  await expect(list).toBeFocused();
  await expect(sector).toHaveAttribute("aria-pressed", "true");
  await expect(expenses.locator(".donut-copy--selected")).toHaveAttribute("href", categories[2].movements_url);
  await list.press("Enter");
  const summary = page.getByRole("region", {name: "Resultado del periodo"});
  const result = await summary.innerText();
  await expenses.getByRole("button", {name: "Ingresos"}).press("Enter");
  const income = page.getByRole("region", {name: "Ingresos por categoría"});
  await expect(income.getByRole("button", {name: "Ingresos"})).toBeFocused();
  await expect(income.locator("[aria-current=true]")).toHaveCount(0);
  await expect(income.getByRole("link", {name: /Nómina/})).toHaveAttribute("href", movements + "&kind=income");
  await expect(income.getByRole("link", {name: "Movimientos del periodo"})).toHaveAttribute("href", movements);
  await expect(page.getByRole("button", {name: /Desglose de gastos/})).toBeVisible();
  expect(await summary.innerText()).toBe(result);
  await toggleAmounts(page, true);
  await expect(income.locator(".stats-share")).toHaveCount(0);
  await expect(page.locator(".stats-overview")).not.toContainText(/\d[\d.,\s]*[€%]/u);
});

addStatisticsStep("shared", "mantiene Sin categoría fuera de las nueve primeras filas y limpia la elección en privado", async (page) => {
  await page.setViewportSize({width: 1366, height: 768});
  const report = statisticsScreenshotFixture;
  const categories = Array.from({length: 12}, (_, index) => {
    const id = index === 9 ? null : index + 10;
    return {...report.categories[0], family_id: id, family_name: id === null ? "Sin categoría" : "Grupo " + id,
      movements_url: "/?tab=transactions&category_family=" + (id ?? "uncategorized"),
      gross_expense: 100, net_expense: 100, refunds_applied: 0, percentage: 100 / 12, subcategories: []};
  });
  await page.route("**/api/statistics/?**", route => route.fulfill({json: {
    ...report, categories, summary: {...report.summary, net_expense: 1200, analytical_result: report.summary.income - 1200},
  }}));
  await openApp(page, "/?tab=statistics");
  const links = page.locator(".stats-overview .stats-category-quick-links a");
  await expect(links).toHaveCount(9);
  await showRing(page);
  const sector = page.getByRole("button", {name: /Sin categoría:/});
  await sector.press("Space");
  await expect(sector).toBeFocused();
  await expect(links).toHaveCount(10);
  const bars = page.getByRole("button", {name: "Ver barras"});
  await bars.press("Enter");
  await expect(bars).toHaveCount(0);
  await expect(links.nth(9)).toHaveAttribute("aria-current", "true");
  await expect(links.nth(9)).toHaveAttribute("href", categories[9].movements_url);
  await toggleAmounts(page, true);
  await expect(links).toHaveCount(9);
  await expect(page.locator(".stats-overview [aria-current=true]")).toHaveCount(0);
  await toggleAmounts(page, false);
  await showRing(page);
  await expect(sector).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".donut-copy--selected")).toHaveCount(0);
});

addStatisticsStep("chromium", "el resultado largo cabe en la columna y no revela su tamaño en privado", async (page) => {
  await page.setViewportSize({width: 768, height: 900});
  const report = statisticsScreenshotFixture;
  const total = 1_000_000_013_951.78;
  await page.route("**/api/statistics/?**", route => route.fulfill({json: {
    ...report, summary: {...report.summary, net_expense: total, analytical_result: report.summary.income - total},
    categories: [{...report.categories[0], gross_expense: total, net_expense: total, refunds_applied: 0, percentage: 100}],
  }}));
  await openApp(page, "/?tab=statistics");
  await waitForStatistics(page);
  const summary = page.locator(".stats-compare .stats-summary-panel");
  const value = summary.locator(".stats-primary-result strong");
  await expect(value).toContainText("-999.999.995.751,78");
  await page.evaluate(() => document.fonts.ready);
  const box = (await value.boundingBox())!;
  const column = (await summary.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(column.x + column.width);
  await toggleAmounts(page, true);
  await expect(value).not.toContainText(/\d/);
  await expect(summary.locator("[data-wide]")).toHaveCount(0);
});

addStatisticsStep("shared", "mantiene el color de la familia cuando cambia de posición o nombre", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  const report = statisticsScreenshotFixture;
  const [first, second, third] = report.categories;
  await page.route("**/api/statistics/?**", async route => {
    const period = new URL(route.request().url()).searchParams.get("period");
    // Keep the rank and amount of each row, but swap the two families.
    const categories = [
      {...first, family_id: second.family_id, family_name: "Alimentación", movements_url: second.movements_url},
      {...second, family_id: first.family_id, family_name: first.family_name, movements_url: first.movements_url},
      third,
    ];
    await route.fulfill({json: period === "3" ? {
      ...report, categories, scope: {...report.scope, period, label: "Trimestre de prueba"},
    } : report});
  });
  await openApp(page, "/?tab=statistics");
  await showRing(page);
  const markers = page.locator(".stats-overview .stats-category-rank i");
  const colors = () => markers.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor));
  const original = await colors();
  expect(new Set(original).size).toBe(3);
  await page.locator(".donut-segment").first().press("Enter");
  await expect(page.locator(".donut-copy--selected")).toHaveAttribute("href", first.movements_url);
  await page.getByRole("button", {name: "Cambiar informe"}).click();
  await page.getByRole("button", {name: "3 meses", exact: true}).click();
  await expect(page.locator(".stats-scope-meta")).toContainText("Trimestre de prueba");
  await page.keyboard.press("Escape");
  await expect(page.locator(".stats-overview [aria-current=true], .donut-copy--selected")).toHaveCount(0);
  await expect(page.getByRole("link", {name: /Alimentación/})).toHaveAttribute("href", second.movements_url);
  expect(await colors()).toEqual([original[1], original[0], original[2]]);
  await expect(page.locator(".donut-segment").first()).toHaveCSS("stroke", original[1]);
  await page.reload();
  await showRing(page);
  expect(await colors()).toEqual([original[1], original[0], original[2]]);
});

addStatisticsStep("chromium", "separa colores de serie y categorías y conserva el enlace de distribución", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);

  await test.step("los colores distinguen las tres series y las familias", async () => {
    const seriesColors = await page.locator(".chart-legend-inline .legend-chip.income, .chart-legend-inline .legend-chip.expense, .chart-legend-inline .legend-chip.result").evaluateAll((items) =>
      items.map((item) => getComputedStyle(item).color),
    );
    expect(new Set(seriesColors).size).toBe(3);

    await showRing(page);
    const firstCategory = page.locator(".stats-category-quick-links li").first();
    await expect(firstCategory).toBeVisible();
    const categoryColors = await page.locator(".stats-category-quick-links li i").evaluateAll((items) =>
      items.map((item) => getComputedStyle(item).backgroundColor),
    );
    expect(new Set(categoryColors).size).toBeGreaterThan(1);
    await expect(page.locator(".stats-money-map")).toHaveCount(0);
  });

  await test.step("la distribución conserva un único enlace y su geometría móvil", async () => {
    const categories = page.getByRole("region", {name: "Gastos por categoría"});
    await expect(categories).toBeVisible();
    await expect(categories.getByRole("heading", {name: "Gastos por categoría"})).toBeVisible();
    const rows = categories.locator(".stats-category-quick-links li");
    await expect(rows).toHaveCount(3);
    for (const row of await rows.all()) {
      await expect(row).toBeVisible();
      const link = row.locator("a");
      await expect(link).toHaveCount(1);
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("href", /tab=transactions/);
    }

    await page.setViewportSize({width: 390, height: 844});
    await expect(categories).toBeVisible();
    const documentWidth = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
    expect(documentWidth).toBeLessThanOrEqual(390);
  });
});

addStatisticsStep("chromium", "la shell anuncia datos estadísticos guardados al perder conexión", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);

  await page.context().setOffline(true);
  const offlineStatus = page.getByRole("status", {name: /Sin conexión/}).first();
  await expect(offlineStatus).toBeVisible();
  await page.evaluate((path) => window.dispatchEvent(new CustomEvent("miscuentas:offline-cache", {
    detail: {path, cachedAt: "2026-09-30T12:00:00.000Z"},
  })), seededReport);
  await expect(offlineStatus).toHaveAttribute("aria-label", /Mostrando datos guardados del/);
  await expect(page.locator(".stats-connectivity-status").filter({hasText: "Sin conexión."})).toHaveCount(0);
});

addStatisticsStep("webkit", "consultar un mes es de solo lectura y su cierre explícito queda disponible en la API", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/monthly-closes/") requests.push(request.method());
  });
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  const month = await selectOldestAvailableMonth(page);
  const detail = page.locator(".stats-month-detail-panel");
  await expect(detail).toBeVisible();
  await expect(detail.locator(".stats-month-detail-content, .empty-state")).toBeVisible();
  expect(await detail.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(requests).toEqual([]);

  // The statistics view no longer performs closes. Check the same month through the session API.
  const {origin, headers} = await apiContext(page);
  const url = `${origin}/api/monthly-closes/`;
  const readClose = async () => {
    const response = await page.request.get(url, {params: {month, basis: "analytics"}});
    expect(response.status()).toBe(200);
    return await response.json() as MonthlyCloseState;
  };
  const {preview, versions} = await readClose();
  expect(versions).toEqual([]);
  const declarations = Object.fromEntries(preview.issues.map(({key}) => [key, "Revisado y declarado para el cierre de prueba local."]));
  const created = await page.request.post(url, {
    headers,
    data: {month, basis: "analytics", source_digest: preview.source_digest, idempotency_key: randomUUID(), declarations, correction_reason: ""},
  });
  expect(created.status()).toBe(201);
  const history = await readClose();
  expect(history.versions).toHaveLength(1);
  expect(history.versions[0]).toMatchObject({
    month, version: 1, source_verification: "current", accounts: preview.accounts, issues: preview.issues, report: preview.report,
  });
  expect(Object.fromEntries(history.versions[0].declarations.map(({issue_key, reason}) => [issue_key, reason]))).toEqual(declarations);
});

addStatisticsStep("shared", "un mes sigue bajo el puntero al consultar y pulsar la parte alta de su barra", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  const month = page.locator(".svg-flow-hit").first();
  await month.scrollIntoViewIfNeeded();
  await waitForStableStatisticsLayout(page);
  const box = (await month.boundingBox())!;
  const point = [box.x + box.width / 2, box.y + 10] as const;
  await page.mouse.move(...point);
  await expect(page.locator(".chart-inspector")).toBeVisible();
  await waitForStableStatisticsLayout(page);
  await page.mouse.click(...point);
  await expect(monthSelector(page)).toHaveValue((await month.getAttribute("data-chart-point"))!);
});

addStatisticsStep("webkit", "la selección mensual conserva la geometría del gráfico y el selector", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();

  const geometry = async () => page.evaluate(() => {
    const box = (selector: string) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`No se encontró ${selector}.`);
      const rect = element.getBoundingClientRect();
      return {x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height)};
    };
    return {
      chart: box(".stats-trend-panel .chart-block"),
      selector: box(".stats-trend-panel .stats-month-picker-row"),
      summary: document.querySelector<HTMLElement>(".stats-month-totals")?.getBoundingClientRect().y ?? null,
    };
  });
  await waitForStableStatisticsLayout(page);
  const stableBefore = await geometry();
  await selectMonthWithStatus(page, "recorded");
  await expect(page.getByRole("region", {name: /Detalle mensual de/}).getByRole("heading").first()).toBeVisible();
  await expect(page.locator(".stats-month-totals")).toBeVisible();
  await expect(page.locator(".stats-category-panel")).toBeVisible();

  await waitForStableStatisticsLayout(page);
  const after = await geometry();
  expect(after.chart).toEqual(stableBefore.chart);
  expect(after.selector).toEqual(stableBefore.selector);
  expect(after.summary).not.toBeNull();
  expect(after.summary!).toBeGreaterThan(after.selector.y + after.selector.height);
});

addStatisticsStep("shared", "la tabla lleva al detalle mensual y los patrones a las suscripciones de Plan", async (page) => {
  await page.setViewportSize({width: 375, height: 812});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await expect(monthlyTableTrigger(page)).toHaveAttribute("aria-haspopup", "dialog");
  await monthlyTableTrigger(page).click();
  const openMonth = reportTable(page).getByRole("button", {name: /^Ver detalle de/}).first();
  await openMonth.focus();
  await openMonth.press("Enter");
  await expect(reportTable(page)).toHaveCount(0);
  await expect(page.getByRole("dialog", {name: "Evolución mensual"})).toHaveCount(0);
  const detail = page.getByRole("region", {name: /Detalle mensual de/});
  await expect(detail).toBeFocused();
  await expect(detail.getByRole("heading").first()).toBeInViewport();
  const firstMonth = await detail.getAttribute("aria-label");
  await monthlyTableTrigger(page).click();
  await reportTable(page).getByRole("button", {name: /^Ver detalle de/}).nth(1).click();
  await expect(detail).not.toHaveAttribute("aria-label", firstMonth!);
  await expect(detail).toBeFocused();
  await expect(detail.getByRole("heading").first()).toBeInViewport();
  await page.getByText("Análisis avanzado", {exact: true}).click();
  await analysisSheet(page).getByRole("button", {name: "Patrones"}).click();
  const planning = page.getByRole("link", {name: "Revisar suscripciones en Plan"});
  await expect(planning).toHaveAttribute("href", "/?tab=planning#planning-candidates-heading");
  await planning.click();
  await expect(page.locator("#planning-candidates-heading")).toBeFocused();
  await expect(page.locator("#planning-candidates-heading")).toBeInViewport();
  await expect(page).toHaveURL(/\?tab=planning#planning-candidates-heading$/);
});

addStatisticsStep("shared", "el periodo visible abre los controles y permite volver al resultado en una pantalla estrecha", async (page) => {
  await page.setViewportSize({width: 320, height: 667});
  await openPresetStatistics(page);
  await waitForStatistics(page);
  const period = page.getByRole("button", {name: /^Periodo del informe,/});
  await expect(period).toHaveText("12 meses");
  await expect(page.getByRole("button", {name: "Buscar y ejecutar", exact: true})).toBeVisible();
  await monthlyTableTrigger(page).scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await period.click();
  const panel = filterSheet(page);
  await expect(panel.getByRole("button", {name: "12 meses"})).toBeFocused();
  await panel.getByRole("button", {name: "3 meses"}).click();
  await expect(page.locator(".stats-period-shortcut")).toHaveText("3 meses");
  expect(await panel.evaluate(sheet => sheet.scrollWidth - sheet.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole("button", {name: "Cerrar", exact: true}).click();
  await expect(period).toHaveText("3 meses");
  await expect(period).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.getByRole("region", {name: "Resultado del periodo"})).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

addStatisticsStep("shared", "las fechas del informe conservan día, mes y año juntos con letra doble", async (page) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const toolbar = page.locator(".stats-scope-toolbar");
  const period = toolbar.locator("strong");
  await expect(period).toHaveText("01/12/2025 – 30/11/2026");
  expect(await period.evaluate(label => {
    const text = label.firstChild!;
    const range = document.createRange();
    return [...label.textContent!.matchAll(/\d{2}\/\d{2}\/\d{4}/g)].every(match => {
      range.setStart(text, match.index);
      range.setEnd(text, match.index + match[0].length);
      return range.getClientRects().length === 1;
    });
  })).toBe(true);
  const change = toolbar.getByRole("button", {name: "Cambiar informe"});
  await change.evaluate(button => button.scrollIntoView({block: "center", behavior: "instant"}));
  await expect(change).toBeInViewport({ratio: 1});
  expect(await toolbar.evaluate(bar => bar.scrollWidth - bar.clientWidth)).toBeLessThanOrEqual(1);
});

addStatisticsStep("shared", "los filtros ampliados caben en el diálogo y mantienen visible la opción activa", async page => {
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const trigger = page.locator(".stats-edit-scope");
  const panel = filterSheet(page);
  for (const [width, height] of [[320, 640], [568, 320], [1024, 768]]) {
    await page.setViewportSize({width, height});
    await trigger.press("Enter");
    const active = panel.getByRole("button", {name: "Personalizado"});
    await expect(active).toBeFocused();
    expect(await panel.evaluate(sheet => {
      const bounds = sheet.getBoundingClientRect();
      const heading = sheet.querySelector(".ui-sheet__heading")!.getBoundingClientRect();
      const focused = document.activeElement!.getBoundingClientRect();
      const controls = Array.from(sheet.querySelectorAll("input,button"));
      return focused.top >= heading.bottom - 1 && focused.bottom <= bounds.bottom + 1 &&
        sheet.scrollWidth <= sheet.clientWidth + 1 && controls.every(control => {
          const box = control.getBoundingClientRect();
          return box.left >= bounds.left - 1 && box.right <= bounds.right + 1 && control.scrollWidth <= control.clientWidth + 1;
        });
    })).toBe(true);
    await page.keyboard.press("Tab");
    await expect(panel.getByRole("button", {name: "Categorías analíticas"})).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(active).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  }
});

addStatisticsStep("shared", "cerrar un informe filtrado conserva el botón incluso al cambiar de ancho", async page => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await waitForStableStatisticsLayout(page);
  const trigger = page.locator(".stats-edit-scope");
  const panel = filterSheet(page);
  await trigger.evaluate(button => button.parentElement!.scrollIntoView({block: "start", behavior: "instant"}));
  const before = await trigger.boundingBox();
  await trigger.press("Enter");
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  expect(Math.abs((await trigger.boundingBox())!.y - before!.y)).toBeLessThanOrEqual(1);

  for (const [width, height] of [[1366, 768], [390, 844]]) {
    await trigger.press("Enter");
    await page.setViewportSize({width, height});
    await expect(panel).toBeVisible();
    await panel.getByRole("button", {name: "Cerrar", exact: true}).click();
    await expect(trigger).toBeFocused();
    await expect(trigger).toBeInViewport({ratio: 1});
    await expect(page.locator(".stats-scope-meta")).toContainText("1 filtro activo");
    await expect(page.locator(".stats-scope-meta strong")).toHaveText("01/12/2025 – 30/11/2026");
  }
});

addStatisticsStep("webkit", "el editor de filtros conserva foco y scroll con movimiento reducido", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openPresetStatistics(page);
  await waitForStatistics(page);

  const trigger = page.locator(".stats-edit-scope");
  await trigger.scrollIntoViewIfNeeded();
  await trigger.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const triggerBefore = await trigger.boundingBox();
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await expect(filterSheet(page)).toBeInViewport({ratio: 1});
  await expect(filterSheet(page).getByRole("button", {name: "12 meses"})).toBeFocused();
  expect((await trigger.boundingBox())!.y).toBeCloseTo(triggerBefore!.y, 0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(filterSheet(page)).toHaveCount(0);
  expect((await trigger.boundingBox())!.y).toBeCloseTo(triggerBefore!.y, 0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
});

addStatisticsStep("webkit", "Estadísticas conserva el informe visible, foco y geometría mientras aplica un filtro", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();

  const updatedLabel = "Informe actualizado E2E";
  const {promise: allowReport, resolve: releaseReport} = Promise.withResolvers<void>();
  await page.route("**/api/statistics/?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("basis") !== "all") {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await allowReport;
    if (!response.ok()) return route.fulfill({response});
    const report = await response.json() as StatisticsPayload;
    await route.fulfill({response, json: {...report, scope: {...report.scope, label: updatedLabel}}});
  });

  const trigger = page.locator(".stats-edit-scope");
  await trigger.focus();
  await trigger.press("Enter");
  await expect(filterSheet(page)).toBeVisible();
  await page.evaluate(async () => {
    const panel = document.querySelector<HTMLElement>("dialog.stats-filter-panel");
    if (!panel) throw new Error("No se encontró el panel de filtros.");
    let previous = panel.getBoundingClientRect().height;
    let stableFrames = 0;
    for (let frame = 0; frame < 60 && stableFrames < 3; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const current = panel.getBoundingClientRect().height;
      stableFrames = Math.abs(current - previous) < 0.5 ? stableFrames + 1 : 0;
      previous = current;
    }
  });
  const allCategories = page.getByRole("button", {name: "Todas las categorías", exact: true});
  await allCategories.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const oldSummary = await page.locator(".stats-summary-panel").innerText();
  const chartBefore = await page.locator(".stats-trend-panel .chart-block").boundingBox();
  const selectorBefore = await monthSelector(page).boundingBox();
  const request = page.waitForRequest((candidate) => (
    candidate.url().includes("/api/statistics/?")
    && new URL(candidate.url()).searchParams.get("basis") === "all"
  ));

  try {
    await allCategories.press("Enter");
    const refresh = await request;
    await expect(page.locator('.stats-view[aria-busy="true"]')).toBeVisible();
    await expect(page.getByRole("status").filter({hasText: "Actualizando el informe…"})).toHaveCount(1);
    expect(await page.locator(".stats-summary-panel").innerText()).toBe(oldSummary);
    await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();
    await expect(page.locator(".stats-category-panel")).toBeVisible();
    await expect(allCategories).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    const chartPending = await page.locator(".stats-trend-panel .chart-block").boundingBox();
    const selectorPending = await monthSelector(page).boundingBox();
    expect(chartPending).toEqual(chartBefore);
    expect(selectorPending).toEqual(selectorBefore);

    releaseReport();
    expect((await refresh.response())?.ok()).toBe(true);
    await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
    await expect(page.locator(".stats-scope-meta strong")).toHaveText(updatedLabel);
    await expect(page.locator(".stats-scope-meta").getByText("Todas las categorías", {exact: true})).toBeVisible();
    await expect(page.locator('.stats-view [role="alert"]')).toHaveCount(0);
    await expect(allCategories).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  } finally {
    releaseReport();
  }
});

addStatisticsStep("webkit", "Estadísticas conserva el informe y su punto de lectura si falla el refresh", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  const oldSummary = await page.getByRole("region", {name: "Resultado del periodo"}).innerText();
  await page.route("**/api/statistics/?**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("basis") === "all") {
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Informe no disponible."})});
      return;
    }
    await route.continue();
  });

  const trigger = page.locator(".stats-edit-scope");
  await trigger.click();
  const allCategories = page.getByRole("button", {name: "Todas las categorías", exact: true});
  await allCategories.focus();
  await page.evaluate(() => window.scrollTo(0, Math.min(180, document.documentElement.scrollHeight - innerHeight)));
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const request = page.waitForRequest((candidate) => (
    candidate.url().includes("/api/statistics/?")
    && new URL(candidate.url()).searchParams.get("basis") === "all"
  ));
  await allCategories.press("Enter");
  await request;

  await expect(filterSheet(page).getByRole("alert")).toContainText("Se mantienen los datos anteriores.");
  await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
  expect(await page.locator(".stats-summary-panel").innerText()).toBe(oldSummary);
  await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();
  await expect(page.locator(".stats-category-panel")).toBeVisible();
  await expect(allCategories).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
});

test("Movimientos conserva el reembolso posterior al editar y guardar los filtros de un concepto", async ({page}) => {
  await page.setViewportSize({width: 320, height: 844});
  await openApp(page, "/?tab=transactions&date_from=2026-06-01&date_to=2026-06-30&analytics=included&description=Compra+con+reembolso+parcial+E2E&statistics_attribution=purchase");
  const refund = page.getByText("Reembolso parcial posterior E2E", {exact: true});
  await expect(refund).toBeVisible();
  const actions = page.getByRole("button", {name: "Más opciones de movimientos"});
  await actions.click();
  await page.getByRole("button", {name: "Totales de esta vista"}).click();
  const breakdown = page.getByRole("group", {name: "Desglose del cálculo"});
  await expect(breakdown.getByRole("img", {name: /^Gasto neto: 70,00/})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", {name: "Quitar filtro Concepto exacto: Compra con reembolso parcial E2E"})).toBeVisible();
  const refundFilter = page.getByRole("button", {name: "Quitar filtro Reembolsos: Por fecha de compra"});
  expect(await refundFilter.locator("strong").evaluate((value) => value.scrollWidth <= value.clientWidth)).toBe(true);

  await actions.click();
  const savedViews = page.getByRole("button", {name: "Vistas guardadas", exact: true});
  await savedViews.click();
  await page.getByRole("button", {name: "Guardar filtros actuales"}).click();
  await page.getByRole("textbox", {name: "Nombre de la vista"}).fill("Compra y reembolso");
  await page.getByRole("button", {name: "Guardar vista", exact: true}).click();

  await refundFilter.click();
  await expect(refund).toHaveCount(0);
  await expect(page.locator("[data-ledger-item-id]").getByText("Compra con reembolso parcial E2E", {exact: true})).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("exact_description") === "Compra con reembolso parcial E2E"
    && !url.searchParams.has("statistics_attribution"));

  await actions.click();
  await savedViews.click();
  await page.getByRole("button", {name: "Compra y reembolso", exact: true}).click();
  await expect(refund).toBeVisible();
  await expect(refundFilter).toBeVisible();
});

test("la gráfica mensual abre un mes exacto con la interacción de su motor", {tag: "@app-critical"}, async ({page}) => {
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await expectStatisticsCharts(page);
  const detailResponse = page.waitForResponse((response) => /\/api\/statistics\/\d{4}\/\d{1,2}\//.test(response.url()) && response.ok());
  const chart = page.locator('.svg-flow-shell[role="img"][tabindex="0"]').first();
  await chart.focus();
  await expect(chart).toBeFocused();
  const firstMonth = await chart.locator(".svg-flow-hit").first().getAttribute("data-chart-point");
  expect(firstMonth).toBeTruthy();
  await chart.press("ArrowRight");
  await expect(page.locator(".chart-inspector").first()).toBeVisible();
  await chart.press("Enter");
  const monthResponse = await detailResponse;
  const monthPayload = await monthResponse.json() as MonthStatisticsPayload;
  expect(monthPayload.scope.date_from).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(monthPayload.scope.date_to).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  await expect(chart).toBeFocused();
  expect(monthPayload.scope.selected_month).toBe(firstMonth);
  await expect(monthSelector(page)).toHaveValue(firstMonth!);
  await expect(page.locator(".chart-inspector").first()).toBeVisible();
  const detail = page.getByRole("region", {name: /Detalle mensual de/});
  await expect(detail.getByRole("heading", {level: 2}).first()).toBeVisible();
  await expect(detail.locator(".stats-month-totals dt")).toHaveText(["Ingresos", "Gastos", "Resultado"]);
  const movementsLink = detail.getByRole("link", {name: /^Ver movimientos de /});
  await expect(movementsLink).toHaveAttribute("href", /statistics_attribution=report/);
  const movementRequest = page.waitForRequest((request) => {
    const requestUrl = new URL(request.url());
    return requestUrl.pathname === "/api/transactions/"
      && requestUrl.searchParams.get("statistics_attribution") === "report";
  });
  await movementsLink.click();
  const requestedMovements = new URL((await movementRequest).url()).searchParams;
  expect(requestedMovements.get("date_from")).toBe(monthPayload.scope.date_from);
  expect(requestedMovements.get("date_to")).toBe(monthPayload.scope.date_to);
  await page.getByRole("button", {name: "Totales de esta vista"}).click();
  await expect(page.getByRole("group", {name: "Desglose del cálculo"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("searchbox", {name: "Búsqueda"})).toBeEditable();
  const refundFilter = page.getByRole("button", {name: "Quitar filtro Reembolsos: Por fecha de compra"});
  await expect(refundFilter).toBeVisible();
  await refundFilter.click();
  await expect(page).toHaveURL((url) => !url.searchParams.has("statistics_attribution")
    && url.searchParams.get("date_from") === monthPayload.scope.date_from
    && url.searchParams.get("date_to") === monthPayload.scope.date_to);
});

addStatisticsStep("shared", "alterna ingresos y gastos sin recargar y abre la familia con la base y fechas del informe", async (page) => {
  await page.setViewportSize({width: 375, height: 844});
  const requests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/statistics/") requests.push(request.url());
  });
  const response = page.waitForResponse((result) => new URL(result.url()).pathname === "/api/statistics/");
  await openApp(page, `${seededStatistics}&basis=all`);
  await waitForStatistics(page);
  const result = await response;
  expect(result.request().headers().prefer).toBe('include="income_categories"');
  const report = await result.json() as StatisticsPayload;
  const firstIncome = report.income_categories?.[0];
  if (!firstIncome || !report.movements_url) throw new Error("Falta el desglose de ingresos del informe nativo.");
  const url = page.url();
  const toggle = page.getByRole("group", {name: "Analizar por categoría"});
  const expenses = toggle.getByRole("button", {name: "Gastos"});
  const income = toggle.getByRole("button", {name: "Ingresos"});
  const rows = page.getByRole("navigation", {name: "Abrir movimientos por familia principal"}).getByRole("link");
  await expect(expenses).toHaveAttribute("aria-pressed", "true");
  await expect(rows.first()).toHaveAttribute("href", report.categories[0].movements_url);
  const endPositions = await rows.locator("b").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().right));
  expect(new Set(endPositions).size).toBe(1);
  await income.focus();
  await income.press("Enter");
  await expect(income).toHaveAttribute("aria-pressed", "true");
  await expect(income).toBeFocused();
  await expect(page.getByRole("heading", {name: "Ingresos por categoría"})).toBeVisible();
  await expect(rows.first()).toContainText(firstIncome.family_name);
  await expect(rows.first()).toHaveAttribute("href", firstIncome.movements_url);
  await page.locator(".stats-overview .donut-segment").first().press("Enter");
  await expect(page.locator(".category-donut a")).toHaveAttribute("href", firstIncome.movements_url);
  await expect(page.getByRole("link", {name: "Ver todos los movimientos"})).toHaveAttribute("href", report.movements_url);
  await expect(page).toHaveURL(url);
  expect(requests).toHaveLength(1);
  const transactionRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/transactions/"
    && new URL(request.url()).searchParams.get("kind") === "income");
  await rows.first().click();
  const query = new URL((await transactionRequest).url()).searchParams;
  expect(query.get("date_from")).toBe(report.scope.date_from);
  expect(query.get("date_to")).toBe(report.scope.date_to);
  expect(query.get("analytics")).toBe("all");
  expect(query.get("category_family")).toBe(String(firstIncome.family_id ?? "uncategorized"));
  expect(query.get("statistics_attribution")).toBe("income");
  await expect(page.getByRole("button", {name: "Quitar filtro Reembolsos: Solo el exceso como ingreso"})).toBeVisible();
  await page.getByRole("button", {name: "Más opciones de movimientos"}).click();
  await page.getByRole("button", {name: "Totales de esta vista"}).click();
  await expect(page.getByRole("group", {name: "Desglose del cálculo"})).toContainText("Ingresos atribuidos");
});

addStatisticsStep("shared", "los gastos pequeños no invaden el sector de otra categoría", async (page) => {
  const amounts = [9998.99, 1, 0.01];
  const total = 10000;
  const report = statisticsScreenshotFixture;
  const categories = report.categories.map((row, i) => ({
    ...row, gross_expense: amounts[i], net_expense: amounts[i], refunds_applied: 0,
    percentage: amounts[i] / total * 100, subcategories: [],
  }));
  await page.route("**/api/statistics/?**", (route) => route.fulfill({json: {
    ...report, summary: {...report.summary, net_expense: total}, categories,
  }}));
  await openApp(page, "/?tab=statistics");
  await showRing(page);
  const sectors = page.locator(".donut-svg .donut-segment");
  await expect(sectors).toHaveCount(amounts.length);
  const lengths = await sectors.evaluateAll((paths: SVGPathElement[]) => paths.map((path) => path.getTotalLength()));
  const circumference = 2 * Math.PI * 90;
  for (const i of [1, 2]) {
    expect(lengths[i]).toBeGreaterThan(0);
    expect(lengths[i]).toBeLessThanOrEqual(circumference * amounts[i] / total);
    await sectors.nth(i).press("Enter");
    await expect(page.locator(".category-donut a")).toHaveAttribute("href", categories[i].movements_url);
  }
});

addStatisticsStep("shared", "las categorías conservan colores únicos y el drill-down semántico", async (page) => {
  await openApp(page, seededStatistics);
  await waitForStatistics(page);
  await expectStatisticsCharts(page);
  const donutShell = page.locator(".donut-svg");
  const donutBox = await donutShell.boundingBox();
  if (!donutBox) throw new Error("El donut no expone geometría.");
  const urlBeforeHoleClick = page.url();
  await page.mouse.click(donutBox.x + donutBox.width / 2, donutBox.y + donutBox.height / 2);
  await expect(page).toHaveURL(urlBeforeHoleClick);
  const familyLinks = page.getByRole("navigation", {name: "Abrir movimientos por familia principal"}).getByRole("link");
  await expect(familyLinks.first()).toBeVisible();
  const segments = donutShell.getByRole("button");
  await expect(segments).toHaveCount(3);
  await segments.first().press("Enter");
  await expect(segments.first()).toHaveAttribute("aria-pressed", "true");
  const selected = page.locator(".category-donut").getByRole("link", {name: /Ver movimientos/});
  await expect(selected).toHaveAttribute("href", (await familyLinks.first().getAttribute("href"))!);
  await segments.first().press("Escape");
  await expect(selected).toHaveCount(0);
  await expect(familyLinks).toHaveCount(3);
  for (const link of await familyLinks.all()) {
    await expect(link.locator("i")).toHaveCount(1);
    await expect(link.locator("i")).toBeVisible();
  }
  const colors = await familyLinks.locator("i").evaluateAll((markers) => markers.map((marker) => getComputedStyle(marker).backgroundColor));
  expect(new Set(colors).size).toBe(colors.length);
  const breakdown = page.getByRole("button", {name: /Desglose de gastos/}).first();
  await breakdown.click();
  const sheet = page.getByRole("dialog", {name: /^(Gastos del periodo|Desglose de gastos)$/});
  await expect(categoryTable(page)).toBeVisible();
  await expect(sheet.getByRole("button", {name: "Familias"})).toBeFocused();
  await sheet.getByRole("button", {name: "Subcategorías"}).click();
  await expect(categoryTable(page)).toHaveCount(0);
  await expect(sheet.getByRole("link").first()).toHaveAttribute("href", /statistics_attribution=purchase/);
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(breakdown).toBeFocused();

  const familyLink = familyLinks.first();
  const href = await familyLink.getAttribute("href");
  expect(href).toContain("category_family=");
  expect(href).toContain("statistics_attribution=purchase");
  const filteredRequest = page.waitForRequest((request) => {
    const requestUrl = new URL(request.url());
    return requestUrl.pathname === "/api/transactions/"
      && Boolean(requestUrl.searchParams.get("category_family"))
      && requestUrl.searchParams.get("statistics_attribution") === "purchase";
  });
  await familyLink.focus();
  await expect(familyLink).toBeFocused();
  await page.keyboard.press("Enter");
  const requestParams = new URL((await filteredRequest).url()).searchParams;
  await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
  const params = new URL(page.url()).searchParams;
  expect(params.get("category_family")).toBeTruthy();
  expect(params.get("statistics_attribution")).toBe("purchase");
  expect(requestParams.get("category_family")).toBe(params.get("category_family"));
  expect(requestParams.get("statistics_attribution")).toBe("purchase");
  expect(requestParams.get("date_from")).toBeTruthy();
  expect(requestParams.get("date_to")).toBeTruthy();
  await expect(page.getByRole("button", {name: /^Quitar filtro Categoría:/})).toBeVisible();
  await expect(page.getByRole("button", {name: "Quitar filtro Reembolsos: Por fecha de compra"})).toBeVisible();
});

addStatisticsStep("shared", "ocultar el flujo mensual conserva las fechas, el foco y el detalle sin dibujar cantidades", async (page) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, seededStatistics);
  const chart = page.locator(".stats-trend-panel .svg-flow-shell");
  const marks = chart.locator(".svg-flow-bar-income, .svg-flow-bar-expense, .svg-flow-net-dot, .svg-flow-net-line, .svg-flow-tick");
  const months = chart.locator("[data-chart-point]");
  await expect(months).toHaveCount(12);
  const visible = await marks.count();
  expect(visible).toBeGreaterThan(0);
  await monthSelector(page).selectOption("2026-06");
  await chart.focus();
  await toggleAmounts(page, true);
  await expect(chart).toBeFocused();
  await expect(chart).toHaveAccessibleName(/Importes y evolución ocultos/);
  await expect(marks).toHaveCount(0);
  await expect(months).toHaveCount(12);
  await expect(monthSelector(page)).toHaveValue("2026-06");
  await chart.press("ArrowRight");
  await expect(chart).toHaveAccessibleDescription(/jul 26/i);
  await expect(chart).not.toHaveAccessibleDescription(/\d[\d.,\s]*€/);
  await chart.press("Enter");
  await expect(monthSelector(page)).toHaveValue("2026-07");
  await expect(page.locator(".stats-month-totals")).toContainText("••••");
  await toggleAmounts(page, false);
  await expect(chart).toBeFocused();
  await expect(marks).toHaveCount(visible);
  await expect(monthSelector(page)).toHaveValue("2026-07");
  await expect(page.locator(".stats-month-totals")).not.toContainText("••••");
});

addStatisticsStep("shared", "los informes a 320px conservan privacidad, vínculos y foco al ver más resultados", async (page) => {
  await page.setViewportSize({width: 320, height: 667});
  await openPresetStatistics(page);
  await waitForStatistics(page);
  await toggleAmounts(page, true);
  await expect(page.locator(".app-frame")).toHaveClass(/is-privacy-mode/);
  const sheet = page.getByRole("dialog");
  const checkSheet = async () => {
    await expect(sheet).toHaveCount(1);
    await expect(sheet.getByRole("button", {name: "Cerrar"})).toBeInViewport();
    await expect(sheet).toContainText("••••");
    await expect(sheet).not.toContainText(/\d[\d.,\s]*[€%]/);
    await expect(sheet.locator("details, summary")).toHaveCount(0);
    expect(await sheet.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  };
  const breakdown = page.getByRole("button", {name: /Importes exactos y subcategorías/});
  await breakdown.click();
  await expect(categoryTable(page)).toBeVisible();
  await checkSheet();
  await sheet.getByRole("button", {name: "Subcategorías"}).click();
  const subcategories = statisticsScreenshotFixture.categories.flatMap(family => family.subcategories);
  expect(await sheet.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")))).toEqual(subcategories.map(item => item.movements_url));
  await checkSheet();
  await page.keyboard.press("Escape");
  await expect(breakdown).toBeFocused();

  const analysis = page.getByRole("button", {name: /Análisis avanzado/});
  await analysis.click();
  await expect(sheet.getByRole("combobox", {name: "Familia para explorar"})).toBeVisible();
  await checkSheet();
  await sheet.getByRole("button", {name: "Patrones"}).click();
  const merchants = sheet.getByRole("region", {name: "Conceptos que concentran gasto"});
  const rows = merchants.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await merchants.getByRole("button", {name: "Ver 3 más"}).press("Enter");
  await expect(rows.nth(3)).toBeFocused();
  await expect(rows.nth(3)).toBeInViewport();
  await merchants.getByRole("button", {name: "Ver 2 más"}).press("Enter");
  await expect(rows.nth(6)).toBeFocused();
  await expect(rows.nth(6)).toBeInViewport();
  expect(await merchants.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")))).toEqual(statisticsScreenshotFixture.analysis!.merchants.map(item => item.movements_url));
  await checkSheet();
  await sheet.getByRole("button", {name: "Cerrar"}).click();
  await expect(analysis).toBeFocused();

  await monthlyTableTrigger(page).click();
  await expect(reportTable(page)).toBeVisible();
  await checkSheet();
  await page.keyboard.press("Escape");
  await expect(monthlyTableTrigger(page)).toBeFocused();
});

addStatisticsStep("shared", "la matriz reúne el año si cabe y conserva el mes enfocado al dividirlo", async (page) => {
  await page.setViewportSize({width: 1920, height: 1080});
  await openPresetStatistics(page);
  const analysis = analysisSheet(page);
  await page.getByRole("button", {name: /Análisis de gastos/}).press("Enter");
  const region = analysis.getByRole("region", {name: "Matriz de gasto por familia y mes"});
  const tables = region.getByRole("table");
  const matrix = statisticsScreenshotFixture.analysis!.category_matrix;
  const july = region.getByRole("link", {name: /Vivienda E2E en julio de 2026/});
  const links = matrix.rows.flatMap(row => row.values.filter(value => value.net_expense > 0).map(value => value.movements_url)).sort();
  await expect(tables).toHaveCount(1);
  await expect(region.getByRole("columnheader", {name: /noviembre de 2026.*parcial/i})).toBeVisible();
  await expect(region.locator("td[data-unknown]").first()).toContainText("?");
  await july.focus();
  for (const width of [1024, 840, 1920]) {
    await page.setViewportSize({width, height: 768});
    await expect(tables).toHaveCount(width === 1920 ? 1 : 2);
    await expect(july).toBeFocused();
    await expect(july).toBeInViewport();
    await expect(region.locator("td")).toHaveCount(matrix.months.length * matrix.rows.length);
    expect(await region.getByRole("link").evaluateAll(items => items.map(item => item.getAttribute("href")).sort())).toEqual(links);
    expect(await region.locator("td").evaluateAll(cells => cells.every(cell => {
      const td = cell as HTMLTableCellElement;
      const table = td.closest("table")!;
      return td.headers === td.parentElement!.firstElementChild!.id + " " + table.tHead!.rows[0].cells[td.cellIndex].id;
    }))).toBe(true);
  }
  const expected = new URL(matrix.rows[0].values[7].movements_url, page.url());
  expected.searchParams.sort();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(url => {
    url.searchParams.sort();
    return url.href === expected.href;
  });
});

addStatisticsStep("shared", "el recorrido de una familia conserva los meses y el foco al volver a la tabla", async (page) => {
  await page.setViewportSize({width: 1024, height: 768});
  await openPresetStatistics(page);
  const trigger = page.getByRole("button", {name: /Análisis de gastos/});
  await trigger.press("Enter");
  const sheet = analysisSheet(page);
  const table = sheet.getByRole("region", {name: "Matriz de gasto por familia y mes"});
  const family = sheet.getByRole("combobox", {name: "Familia para explorar"});
  const explore = sheet.getByRole("button", {name: "Ver una familia"});
  const compare = sheet.getByRole("button", {name: "Ver tabla"});
  const food = statisticsScreenshotFixture.analysis!.category_matrix.rows[1];
  const july = sheet.getByRole("link", {name: /Comida E2E en julio de 2026/});
  await expect(table.getByRole("table")).toHaveCount(2);
  await expect(family).toHaveCount(0);
  await explore.press("Enter");
  await expect(compare).toBeFocused();
  await expect(table).toHaveCount(0);
  await page.keyboard.press("Tab");
  await expect(family).toBeFocused();
  await family.selectOption({label: food.family_name});
  await expect(sheet.getByRole("listitem")).toHaveCount(12);
  await expect(sheet.locator(".stats-matrix-family-total")).toContainText("Total del periodo");
  await expect(july).toHaveAttribute("href", food.values[7].movements_url);
  await expect(sheet.getByRole("link")).toHaveCount(food.values.filter(v => v.net_expense > 0).length);
  await expect(sheet.locator("li[data-unknown]").last()).toContainText("parcial");
  await compare.press("Enter");
  await expect(explore).toBeFocused();
  await expect(table).toBeVisible();
  await explore.press("Enter");
  await expect(family.locator("option:checked")).toHaveText(food.family_name);
  await compare.press("Enter");
  await july.focus();
  for (const width of [390, 1920, 1024]) {
    await page.setViewportSize({width, height: 844});
    await expect(july).toBeFocused();
    await expect(july).toHaveAttribute("href", food.values[7].movements_url);
    await expect(july).toBeInViewport();
    await expect(sheet.getByRole("table")).toHaveCount(width === 390 ? 0 : width === 1920 ? 1 : 2);
  }
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

addStatisticsStep("shared", "la matriz reserva espacio para las cifras largas y sus totales sin partir la moneda", async (page) => {
  const report = structuredClone(statisticsScreenshotFixture);
  const housing = report.analysis!.category_matrix.rows[0];
  housing.values[7].net_expense = 1_234_567_890_123.45;
  housing.net_expense = housing.values[7].net_expense + 4900;
  await page.route("**/api/statistics/?**", route => route.fulfill({json: report}));
  await page.setViewportSize({width: 1920, height: 1080});
  await openApp(page, "/?tab=statistics");
  await page.getByRole("button", {name: /Análisis de gastos/}).press("Enter");
  const region = analysisSheet(page).locator(".stats-matrix-scroll");
  await expect(region.getByRole("table")).toHaveCount(2);
  for (const width of [1920, 1024, 840]) {
    await page.setViewportSize({width, height: 768});
    await expect.poll(() => region.evaluate(node => node.scrollWidth <= node.clientWidth &&
      Array.from(node.querySelectorAll<HTMLElement>("td a, th .ui-money-amount")).every(item => {
        const range = document.createRange();
        range.selectNodeContents(item);
        const text = range.getBoundingClientRect();
        const cell = item.closest("td, th")!.getBoundingClientRect();
        return text.left >= cell.left && text.right <= cell.right && range.getClientRects().length === 1;
      })
    )).toBe(true);
  }
});

addStatisticsStep("webkit", "la matriz de categorías conserva su lectura y navegación en desktop y móvil", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, seededStatistics);
  await waitForStatistics(page);

  const advancedAnalysis = analysisSheet(page);
  const analysisButton = page.getByRole("button", {name: /Análisis de gastos/});
  await analysisButton.focus();
  await page.keyboard.press("Enter");
  await expect(advancedAnalysis).toHaveAttribute("open", "");
  await expect(advancedAnalysis.getByRole("button", {name: "Evolución"})).toBeFocused();
  const matrix = page.getByRole("table", {name: "Gasto neto de cada familia por mes"});
  await expect(matrix).toBeVisible();
  const matrixRegion = page.getByRole("region", {name: "Matriz de gasto por familia y mes"});
  const reportResponse = await page.request.get(seededReport);
  const payload = await reportResponse.json() as StatisticsPayload;
  const expectedMatrix = payload.analysis!.category_matrix;
  await expect(matrixRegion.locator("thead th:not(:first-child)")).toHaveCount(expectedMatrix.months.length);
  await expect(matrixRegion.locator("tbody td")).toHaveCount(expectedMatrix.rows.reduce((count, row) => count + row.values.length, 0));
  const matrixLinks = await matrixRegion.locator("tbody td a").evaluateAll(links => links.map(link => link.getAttribute("href")).sort());
  expect(matrixLinks).toEqual(expectedMatrix.rows.flatMap(row => row.values.filter(value => value.net_expense > 0).map(value => value.movements_url)).sort());

  const positiveCell = matrix.getByRole("link").first();
  await expect(positiveCell).toBeVisible();
  await expect(positiveCell).toHaveAttribute("href", /statistics_attribution=purchase/);
  await expect(positiveCell).toHaveAccessibleName(/€.*Ver movimientos de .+ en .+/);
  const positiveHref = new URL(await positiveCell.getAttribute("href") || "", page.url());
  expect(positiveHref.searchParams.get("category_family")).toBeTruthy();
  expect(positiveHref.searchParams.get("date_from")).toBeTruthy();
  expect(positiveHref.searchParams.get("date_to")).toBeTruthy();

  await page.setViewportSize({width: 840, height: 900});
  const matrixScroll = page.locator(".stats-matrix-scroll");
  await expect(matrixScroll).toBeVisible();
  const scrollMetrics = await matrixScroll.evaluate((element) => ({clientWidth: element.clientWidth, scrollWidth: element.scrollWidth}));
  expect(scrollMetrics.scrollWidth).toBeLessThanOrEqual(scrollMetrics.clientWidth);
  const matrixDocumentWidth = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  expect(matrixDocumentWidth).toBeLessThanOrEqual(840);
  const scrollBox = await matrixScroll.boundingBox();
  const familyCellBox = await matrix.locator("tbody th").first().boundingBox();
  if (!scrollBox || !familyCellBox) throw new Error("La matriz no expone geometría para comprobar su columna inicial.");
  expect(familyCellBox.x).toBeGreaterThanOrEqual(scrollBox.x);
  expect(familyCellBox.x + familyCellBox.width).toBeLessThanOrEqual(scrollBox.x + scrollBox.width + 1);

  await page.setViewportSize({width: 390, height: 844});
  const familySelector = page.getByRole("combobox", {name: "Familia para explorar"});
  await expect(familySelector).toBeVisible();
  const selectorHeight = await familySelector.evaluate((element) => element.getBoundingClientRect().height);
  expect(selectorHeight).toBeGreaterThanOrEqual(44);

  const documentWidth = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
  expect(documentWidth).toBeLessThanOrEqual(390);

  const mobileMatrix = page.locator(".stats-matrix-mobile-explorer");
  const monthlyLink = mobileMatrix.getByRole("link").first();
  await expect(monthlyLink).toBeVisible();
  await expect(monthlyLink).toHaveAccessibleName(/€.*Ver movimientos de .+ en .+/);

  const selectedFamily = await familySelector.inputValue();
  const familyOptions = familySelector.locator("option");
  const firstFamilyValue = await familyOptions.first().getAttribute("value");
  const alternativeFamily = familyOptions.nth(firstFamilyValue === selectedFamily ? 1 : 0);
  await expect(alternativeFamily).toBeAttached();
  const alternativeValue = await alternativeFamily.getAttribute("value");
  const alternativeName = await alternativeFamily.textContent();
  if (!alternativeValue) throw new Error("La matriz móvil no ofrece una segunda familia seleccionable.");
  await familySelector.selectOption(alternativeValue);
  await expect(familySelector).toHaveValue(alternativeValue);
  await expect(mobileMatrix.getByText("Total del periodo")).toBeVisible();
  await expect(mobileMatrix.locator(".stats-matrix-family-total > span")).toHaveText(alternativeName || "");
  await page.setViewportSize({width: 1920, height: 1080});
  await expect(matrixRegion.getByRole("table")).toHaveCount(1);
  await expect(page.locator("dialog.stats-advanced-analysis[open]:not(:modal)")).toBeVisible();
  await expect(page.locator(".stats-edit-scope")).toBeEnabled();
  await page.setViewportSize({width: 390, height: 844});
  await expect(familySelector).toHaveValue(alternativeValue);
  await expect(page.locator("dialog.stats-advanced-analysis:modal")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(advancedAnalysis).toHaveCount(0);
  await expect(page.getByRole("button", {name: /Análisis avanzado/})).toBeFocused();
});

for (const viewport of [{label: "móvil", width: 390, height: 844}, {label: "desktop", width: 1280, height: 900}]) {
  for (const reducedMotion of [false, true] as const) {
    addStatisticsStep("webkit", `G12-G1 Estadísticas ${viewport.label} aplica rango personalizado conservando foco ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
      const {promise: customGate, resolve: releaseCustom} = Promise.withResolvers<void>();
      const {promise: customStarted, resolve: markCustomStarted} = Promise.withResolvers<void>();
      let customRequests = 0;
      await page.route("**/api/statistics/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname !== "/api/statistics/" || url.searchParams.get("period") !== "custom") return route.fallback();
        customRequests += 1;
        markCustomStarted();
        await customGate;
        await route.fulfill({response: await route.fetch()});
      });

      try {
        await openPresetStatistics(page);
        await waitForStatistics(page);
        await page.getByRole("button", {name: "Cambiar informe"}).click();
        await page.getByRole("button", {name: "Personalizado"}).click();
        const today = todayInMadrid();
        await replaceControlledInput(page.getByLabel("Desde"), `${today.slice(0, 7)}-01`);
        await replaceControlledInput(page.getByLabel("Hasta"), today);
        const apply = page.locator(".stats-custom-range-row button[type=submit]");
        await expect(apply).toHaveAccessibleName("Aplicar rango");
        await apply.scrollIntoViewIfNeeded();
        await apply.focus();
        const scrollBefore = await page.evaluate(() => window.scrollY);
        const applyTop = (await apply.boundingBox())?.y;
        const summaryPanel = page.locator(".stats-summary-panel");
        const previousSummary = await summaryPanel.innerText();
        await apply.press("Enter");
        await customStarted;

        await expectBusyButtonFocused(apply);
        expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        expect((await apply.boundingBox())?.y).toBeCloseTo(applyTop!, 0);
        expect(await summaryPanel.innerText()).toBe(previousSummary);
        await apply.evaluate((button) => (button as HTMLButtonElement).form?.requestSubmit(button as HTMLButtonElement));
        expect(customRequests).toBe(1);

        releaseCustom();
        await expect(apply).toHaveAccessibleName("Aplicar rango");
        await expect(apply).toBeFocused();
        await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
        await expect(summaryPanel).toBeVisible();
        await expect(filterSheet(page).getByRole("alert")).toHaveCount(0);
        expect(customRequests).toBe(1);
      } finally {
        releaseCustom();
      }
    });
  }
}

for (const viewport of [{label: "estrecho", width: 320, height: 667}, {label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  addStatisticsStep("webkit", `el detalle mensual vacío conserva selector y scroll en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: "reduce"});
    await openApp(page, seededStatistics);
    await waitForStatistics(page);
    await waitForStableStatisticsLayout(page);

    const selector = monthSelector(page);
    await selector.scrollIntoViewIfNeeded();
    await selector.focus();
    const selectorDocumentTop = await selector.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
    const scrollLimit = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
    await page.evaluate((target) => window.scrollTo(0, target), Math.min(Math.max(0, selectorDocumentTop - 140), scrollLimit));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const selectorTopBefore = (await selector.boundingBox())?.y;
    expect(scrollBefore).toBeGreaterThan(0);
    expect(selectorTopBefore).not.toBeUndefined();

    const selectedMonth = await selectMonthWithStatus(page, "unknown");
    const detailPanel = page.locator(".stats-month-detail-panel");
    await expect(selector).toHaveValue(selectedMonth);
    await expect(detailPanel.getByText("Sin actividad en este mes.")).toBeVisible();
    await expect(detailPanel.getByText("Sin datos")).toBeVisible();
    await expect(detailPanel.locator("canvas")).toHaveCount(0);
    await expect(detailPanel.getByRole("table", {name: "Datos diarios del mes seleccionado"})).toHaveCount(0);
    await expect(selector).toBeFocused();
    await waitForStableStatisticsLayout(page);
    // WebKit may adjust document scroll as the summary below the focused control appears;
    // the user-visible invariant is that the focused selector stays at the same viewport position.
    expect((await selector.boundingBox())?.y).toBeCloseTo(selectorTopBefore!, 0);
  });
}

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  addStatisticsStep("webkit", `el informe conserva foco y scroll cuando el resultado pasa a vacío en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: "reduce"});
    const {promise: emptyReportGate, resolve: releaseEmptyReport} = Promise.withResolvers<void>();
    const {promise: emptyReportStarted, resolve: markEmptyReportStarted} = Promise.withResolvers<void>();
    await page.route("**/api/statistics/?**", async (route) => {
      if (new URL(route.request().url()).searchParams.get("basis") !== "all") return route.continue();
      markEmptyReportStarted();
      await emptyReportGate;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(emptyStatisticsFixture)});
    });

    try {
      await openPresetStatistics(page);
      await waitForStatistics(page);
      await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();
      const trigger = page.locator(".stats-edit-scope");
      // The desktop control is already near the top. Align it below the sticky
      // header so the test still exercises a non-zero scroll position.
      await trigger.evaluate((control) => control.scrollIntoView({block: "start"}));
      await trigger.focus();
      await trigger.press("Enter");
      const allCategories = page.getByRole("button", {name: "Todas las categorías", exact: true});
      await expect(allCategories).toBeVisible();
      await allCategories.focus();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      const filterTopBefore = (await allCategories.boundingBox())?.y;
      const previousSummary = await page.locator(".stats-summary-panel").innerText();
      expect(scrollBefore).toBeGreaterThan(0);
      expect(filterTopBefore).not.toBeUndefined();

      await allCategories.press("Enter");
      await emptyReportStarted;
      await expect(page.locator('.stats-view[aria-busy="true"]')).toBeVisible();
      await expect(page.locator(".stats-trend-panel .chart-block")).toBeVisible();
      expect(await page.locator(".stats-summary-panel").innerText()).toBe(previousSummary);
      await expect(allCategories).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

      releaseEmptyReport();
      await expect(page.getByText("Sin movimientos en este periodo.")).toBeVisible();
      await expect(monthSelector(page)).toHaveCount(0);
      await expect(page.locator(".stats-trend-panel")).toHaveCount(0);
      await expect(page.locator(".stats-category-panel")).toHaveCount(0);
      await expect(allCategories).toBeFocused();
      expect((await allCategories.boundingBox())?.y).toBeCloseTo(filterTopBefore!, 0);
      const maximum = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight));
      const expectedScroll = Math.min(maximum, scrollBefore);
      expect(Math.abs(await page.evaluate(() => window.scrollY) - expectedScroll)).toBeLessThanOrEqual(1.5);
      await expect(allCategories).toBeInViewport({ratio: 1});
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
      await expect(trigger).toBeInViewport();
      const emptySummary = page.getByRole("region", {name: "Resultado del periodo"});
      await expect(emptySummary).toContainText("Desconocido");
      await expect(page.getByRole("region", {name: "Resumen complementario"})).toHaveCount(0);
      await expect(emptySummary).not.toContainText("0,00 €");
      await expect(page.locator(".stats-previous-label")).toHaveCount(0);
    } finally {
      releaseEmptyReport();
    }
  });
}

addStatisticsStep("chromium", "un error inicial ofrece reintento y recupera el informe", async (page) => {
  let failStatistics = true;
  await page.route("**/api/statistics/?**", async (route) => {
    if (failStatistics) {
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Fallo E2E controlado"})});
      return;
    }
    await route.continue();
  });

  await openApp(page, seededStatistics);
  await expect(page.getByRole("alert")).toHaveText("Fallo E2E controlado");
  failStatistics = false;
  const recovered = page.waitForResponse((response) => response.url().includes("/api/statistics/?") && response.ok());
  await page.getByRole("button", {name: "Reintentar"}).click();
  await recovered;
  await waitForStatistics(page);
});

for (const viewport of [320, 390, 768, 1280]) {
  const scope: StatisticsScope = viewport === 320 || viewport === 768 ? "webkit" : "chromium";
  addStatisticsStep(scope, `no desborda y mantiene objetivos táctiles a ${viewport}px`, async (page) => {
    await page.setViewportSize({width: viewport, height: 900});
    await openApp(page, seededStatistics);
    await waitForStatistics(page);
    const categoryNavigation = page.getByRole("navigation", {name: "Abrir movimientos por familia principal"});
    await expect(categoryNavigation.getByRole("link").first()).toBeVisible();

    await expect(page.locator(".stats-view details, .stats-view summary")).toHaveCount(0);
    const geometry = await page.evaluate(() => {
      const root = document.documentElement;
      const body = document.body;
      const visibleControls = [...document.querySelectorAll<HTMLElement>("#main-content button, #main-content a[href], #main-content input, #main-content select, #main-content summary")]
        .filter((element) => {
          const style = getComputedStyle(element);
          return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
        });
      // Donut anchors have a nonrectangular SVG stroke hit area; the adjacent list is the full-size touch target.
      const rectangularControls = visibleControls.filter((element) => !element.closest(".donut-svg"));
      const shortCategoryLinks = [...document.querySelectorAll<HTMLElement>(".stats-category-quick-links a")]
        .filter((element) => element.getClientRects().length > 0 && element.getBoundingClientRect().height < 43.5)
        .map((element) => element.textContent?.trim() || element.getAttribute("aria-label") || "category link");
      return {
        documentWidth: Math.max(root.scrollWidth, body.scrollWidth),
        viewportWidth: root.clientWidth,
        shortControls: rectangularControls.filter((element) => element.getBoundingClientRect().height < 43.5).map((element) => element.textContent?.trim() || element.getAttribute("aria-label") || element.tagName),
        shortCategoryLinks,
        overflowing: [...document.body.querySelectorAll<HTMLElement>("*")]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            return rect.right > root.clientWidth + 1 || rect.left < -1;
          })
          .slice(0, 12)
          .map((element) => {
            const rect = element.getBoundingClientRect();
            return {
              element: `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${element.className && typeof element.className === "string" ? `.${element.className.trim().replace(/\s+/g, ".")}` : ""}`,
              left: Math.round(rect.left),
              right: Math.round(rect.right),
              width: Math.round(rect.width),
              clientWidth: element.clientWidth,
              scrollWidth: element.scrollWidth,
            };
          }),
        categoryTop: document.querySelector<HTMLElement>(".stats-category-panel")?.offsetTop ?? null,
        summaryTop: document.querySelector<HTMLElement>(".stats-summary-panel")?.offsetTop ?? null,
        filtersVisible: Boolean(document.querySelector<HTMLElement>(".stats-filter-panel")?.getClientRects().length),
      };
    });
    expect(geometry.documentWidth, JSON.stringify(geometry.overflowing, null, 2)).toBeLessThanOrEqual(geometry.viewportWidth);
    expect(geometry.shortControls).toEqual([]);
    expect(geometry.shortCategoryLinks).toEqual([]);
    if (viewport <= 390) {
      expect(geometry.categoryTop).not.toBeNull();
      expect(geometry.summaryTop).not.toBeNull();
      expect(geometry.summaryTop!).toBeLessThan(900);
      expect(geometry.filtersVisible).toBe(false);
      expect(geometry.categoryTop!).toBeGreaterThan(geometry.summaryTop!);
      await expect(page.getByRole("button", {name: "Cambiar informe"})).toBeVisible();
      await page.getByRole("button", {name: "Cambiar informe"}).click();
      await expect(page.getByText("A medida", {exact: true})).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(monthlyTableTrigger(page)).toBeVisible();
    }
  });
}

for (const viewport of [
  {width: 320, height: 844},
  {width: 1280, height: 900},
]) {
  addStatisticsStep("shared", `captura la pantalla estadística completa a ${viewport.width}px`, async (page, testInfo) => {
    await page.setViewportSize(viewport);
    await page.clock.setFixedTime("2026-11-03T12:00:00+01:00");
    await openPresetStatistics(page);
    await waitForStatistics(page);
    await expect(page.locator(".stats-month-detail-panel")).toHaveCount(0);
    const comparison = page.getByRole("region", {name: "Resumen complementario"});
    await expect(comparison).toContainText("Tasa de ahorro");
    await expect(page.getByRole("status", {name: "Cobertura estadística"})).toContainText(/mes(es)? sin datos/);
    await expect(comparison.locator(".stats-previous-label")).toHaveCount(0);
    await page.waitForLoadState("networkidle");
    await expect(page.locator(".stats-category-panel")).toBeVisible();
    await expect(page.locator(".stats-money-map")).toHaveCount(0);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expectStatisticsCharts(page, viewport.width === 1280);
    const renderedShares = await page.locator(".donut-svg").evaluate(async (source) => {
      const clone = source.cloneNode(true) as SVGSVGElement;
      clone.setAttribute("width", "480");
      clone.setAttribute("height", "480");
      const sourceShapes = source.querySelectorAll("circle, path");
      const clonedShapes = clone.querySelectorAll("circle, path");
      sourceShapes.forEach((shape, index) => {
        const style = getComputedStyle(shape);
        const target = clonedShapes[index] as SVGGeometryElement;
        if (shape.classList.contains("donut-track")) target.style.opacity = "0";
        target.style.strokeWidth = style.strokeWidth;
        target.style.fill = style.fill;
        target.style.stroke = style.stroke;
        target.style.vectorEffect = style.vectorEffect;
      });
      const blobUrl = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(clone)], {type: "image/svg+xml"}));
      try {
        const image = new Image();
        image.src = blobUrl;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 480;
        canvas.height = 480;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("No se pudo crear el canvas de validación del donut.");
        context.drawImage(image, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        const segmentColors = [...source.querySelectorAll<SVGGeometryElement>(".donut-segment")].map((segment) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = getComputedStyle(segment).stroke;
          context.fillRect(0, 0, 1, 1);
          const pixel = context.getImageData(0, 0, 1, 1).data;
          return [pixel[0], pixel[1], pixel[2]] as const;
        });
        const counts = segmentColors.map(() => 0);
        for (let index = 0; index < pixels.length; index += 4) {
          if (pixels[index + 3] < 96) continue;
          let nearest = -1;
          let distance = Number.POSITIVE_INFINITY;
          segmentColors.forEach(([red, green, blue], colorIndex) => {
            const candidate = Math.hypot(pixels[index] - red, pixels[index + 1] - green, pixels[index + 2] - blue);
            if (candidate < distance) {
              distance = candidate;
              nearest = colorIndex;
            }
          });
          if (distance < 72 && nearest >= 0) counts[nearest] += 1;
        }
        const total = counts.reduce((sum, count) => sum + count, 0);
        return counts.map((count) => total ? count / total : 0);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
    });
    const categories = statisticsScreenshotFixture.categories.filter((category) => category.net_expense > 0);
    const totalExpense = statisticsScreenshotFixture.summary.net_expense;
    expect(renderedShares).toHaveLength(categories.length);
    for (const [index, category] of categories.entries()) {
      const share = (category.net_expense / totalExpense) * 100;
      const expectedVisibleShare = share - Math.min(0.48, share * 0.15);
      const totalVisibleShare = categories.reduce((sum, item) => {
        const itemShare = (item.net_expense / totalExpense) * 100;
        return sum + itemShare - Math.min(0.48, itemShare * 0.15);
      }, 0);
      expect(Math.abs(renderedShares[index] - expectedVisibleShare / totalVisibleShare), `Píxeles visibles del donut para ${category.family_name}`).toBeLessThanOrEqual(0.03);
    }
    if (viewport.width === 1280) {
      await page.getByRole("button", {name: "Ver barras"}).click();
      await page.mouse.move(0, 0);
      await expect(page.locator(".stats-share")).toHaveCount(categories.length);
    }
    await expect(page).toHaveScreenshot(`statistics-full-${viewport.width}-${testInfo.project.name}.png`, {
      fullPage: true,
      // Full-page font rasterization varies slightly between Chromium processes;
      // geometry, copy, colors and the whole report still remain under snapshot control.
      maxDiffPixelRatio: 0.015,
    });
  });
}

for (const [locale, text] of Object.entries({es, en, fr, de})) {
  test("El selector de mes y la tabla se pueden usar con texto ampliado · " + locale, async ({page}) => {
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    await openPresetStatistics(page);
    const picker = page.getByLabel(text["stats.monthToInspect"], {exact: true});
    const table = monthlyTableTrigger(page);
    await expect(picker).toBeVisible();
    await expect(table).toBeVisible();
    for (const size of ["100%", "125%"]) {
      await page.evaluate(fontSize => { document.documentElement.style.fontSize = fontSize; }, size);
      for (const width of [320, 360, 361, 375, 430, 480, 390]) {
        await page.setViewportSize({width, height: 844});
        await waitForStableStatisticsLayout(page);
        // Read both boxes in the same frame. The chart above them also resizes.
        const bounds = await picker.evaluate(select => {
          const button = select.closest(".stats-month-controls")?.querySelector(".stats-month-table-trigger");
          if (!button) throw new Error("Falta el botón de la tabla mensual.");
          const month = select.getBoundingClientRect();
          const trigger = button.getBoundingClientRect();
          return {
            right: Math.max(month.right, trigger.right),
            gap: Math.max(trigger.left - month.right, trigger.top - month.bottom),
          };
        });
        const context = locale + " · " + size + " · " + width + "px";
        expect(bounds.right, context).toBeLessThanOrEqual(width + 1);
        expect(bounds.gap, context).toBeGreaterThanOrEqual(0);
      }
    }
    await picker.focus();
    await page.keyboard.press("Tab");
    await expect(table).toBeFocused();
    await table.click();
    await expect(page.getByRole("dialog", {name: text["stats.monthlyTrend"]})).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(table).toBeFocused();
  });
}

test("Los dos informes siguen juntos al desplegar el desglose en escritorio", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openPresetStatistics(page);
  const links = page.locator(".stats-period-reports .stats-report-action");
  await links.first().press("Enter");
  const breakdown = page.locator(".stats-period-reports dialog[open]:not(:modal)");
  for (const width of [1440, 1920]) {
    await page.setViewportSize({width, height: 900});
    await expect(breakdown).toBeVisible();
    const [table, analysis] = await links.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
    expect(table.left).toBeCloseTo(analysis.left, 0);
    expect(analysis.top).toBeGreaterThanOrEqual(table.bottom);
    expect(analysis.bottom).toBeLessThanOrEqual((await breakdown.boundingBox())!.y);
    expect((await breakdown.boundingBox())!.width).toBeGreaterThan(width * .7);
  }
  await page.keyboard.press("Escape");
  await expect(links.first()).toBeFocused();
});

test("Al volver a Estadísticas el informe abierto respeta el foco de navegación", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openPresetStatistics(page);
  await page.locator(".stats-report-action").nth(1).press("Enter");
  await expect(page.locator(".stats-matrix-scroll")).toBeInViewport();
  // Move away from the opening anchor so a second scrollIntoView cannot
  // accidentally match the reading position restored by useTabPosition.
  const reading = await page.evaluate(() => {
    window.scrollBy({top: -180, behavior: "instant"});
    return window.scrollY;
  });
  expect(reading).toBeGreaterThan(0);
  const rail = page.locator(".desktop-rail");
  await rail.getByRole("button", {name: "Resumen", exact: true}).press("Enter");
  await expect(page.locator(".dashboard-shell")).toBeVisible();
  await rail.getByRole("button", {name: "Estadísticas", exact: true}).press("Enter");
  await expect(page.locator(".stats-view")).toBeVisible();
  await expect(page.locator(".stats-advanced-analysis :focus")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(reading);
});

test("Desglose y Análisis comparten espacio y recuperan selección, foco y lectura en PC", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 720});
  await openPresetStatistics(page);
  const group = page.locator(".stats-period-reports");
  const triggers = group.locator(".stats-report-action");
  const sheet = group.locator("dialog[open]");
  const bar = sheet.locator(".stats-report-switch");
  const breakdown = bar.getByRole("button", {name: "Desglose de gastos"});
  const analysis = bar.getByRole("button", {name: "Análisis de gastos"});
  await triggers.first().press("Enter");
  await expect(sheet).toHaveCount(1);
  await expect(sheet).toHaveAccessibleName("Desglose de gastos");
  await expect(sheet).toContainText(statisticsScreenshotFixture.scope.label);
  await expect(sheet).toContainText("Categorías analíticas");
  const subs = sheet.getByRole("button", {name: "Subcategorías", exact: true});
  await subs.press("Enter");
  const last = sheet.locator(".stats-subcategory-groups a").last();
  await last.focus();
  await expect(last).toBeInViewport();
  const top = (await last.boundingBox())!.y;
  await expect(analysis).toBeInViewport();
  await analysis.click();
  await expect(sheet).toHaveCount(1);
  await expect(last).toBeHidden();
  await expect(sheet).toHaveAccessibleName("Análisis de gastos");
  await expect(analysis).toHaveAttribute("aria-pressed", "true");
  await expect(analysis).toHaveCSS("text-decoration-line", "none");
  await sheet.getByRole("button", {name: "Ver una familia"}).press("Enter");
  const family = sheet.getByRole("combobox", {name: "Familia para explorar"});
  await family.selectOption({index: 1});
  await family.focus();
  await page.mouse.move(900, 480);
  await page.mouse.wheel(0, 325);
  await expect.poll(async () => (await sheet.boundingBox())!.y).toBeLessThan(0);
  await waitForStableStatisticsLayout(page);
  const familyTop = (await family.boundingBox())!.y;
  const monthTop = (await sheet.locator(".stats-matrix-mobile-explorer li").last().boundingBox())!.y;
  const header = (await sheet.locator(".ui-sheet__heading").boundingBox())!;
  expect((await sheet.locator(".stats-matrix-selection").boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
  await breakdown.press("Enter");
  await expect(subs).toHaveAttribute("aria-pressed", "true");
  await expect(last).toBeFocused();
  await expect.poll(async () => Math.abs((await last.boundingBox())!.y - top)).toBeLessThan(2);
  await analysis.press("Enter");
  await expect(family.locator("option:checked")).toHaveText(statisticsScreenshotFixture.analysis!.category_matrix.rows[1].family_name);
  await expect(family).toBeFocused();
  expect(Math.abs((await family.boundingBox())!.y - familyTop)).toBeLessThan(2);
  expect(Math.abs((await sheet.locator(".stats-matrix-mobile-explorer li").last().boundingBox())!.y - monthTop)).toBeLessThan(2);
  await expect(triggers.last()).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(triggers.last()).toBeFocused();
  await expect(triggers.last()).toBeInViewport();
});

test("Cambiar de informe y de ancho conserva una sola consulta de gastos", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openPresetStatistics(page);
  const reports = page.locator(".stats-period-reports");
  const controls = reports.locator(".stats-report-action");
  await controls.last().press("Enter");
  await reports.getByRole("button", {name: "Patrones", exact: true}).press("Enter");
  await controls.first().press("Enter");
  await expect(reports.locator("dialog[open]")).toHaveCount(1);
  await expect(reports.getByRole("link", {name: /Ver movimientos.*Vivienda E2E/})).toBeVisible();
  await reports.locator(".stats-report-switch button").last().press("Enter");
  const patterns = reports.getByRole("button", {name: "Patrones", exact: true});
  await expect(patterns).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({width: 390, height: 844});
  await expect(reports.locator("dialog:modal")).toHaveCount(1);
  await expect(reports.locator(".stats-report-switch")).toHaveCount(0);
  await expect(patterns).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({width: 1056, height: 768});
  await expect(reports.locator("dialog[open][data-inline]")).toHaveCount(1);
  await expect(patterns).toHaveAttribute("aria-pressed", "true");
  await reports.locator(".ui-sheet__close").click();
  await expect(controls.last()).toBeFocused();

  await controls.first().press("Enter");
  await reports.locator(".stats-report-switch button").last().click();
  await page.setViewportSize({width: 390, height: 844});
  await expect(reports.locator("dialog:modal")).toHaveCount(1);
  await expect(reports.locator(".category-summary-table")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(controls.last()).toBeFocused();
});

test("Análisis recuerda la lectura sin selección y el foco de un mes", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 780});
  await openPresetStatistics(page);
  await page.locator(".stats-period-reports .stats-report-action").last().press("Enter");
  const sheet = page.locator(".stats-period-reports dialog[open]");
  const buttons = sheet.locator(".stats-report-switch button");
  const top = async () => (await sheet.boundingBox())!.y;
  await expect(buttons.last()).toBeInViewport();
  await page.mouse.move(900, 480);
  await page.mouse.wheel(0, 235);
  await expect.poll(top).toBeLessThan(-100);
  await waitForStableStatisticsLayout(page);
  const position = await top();
  await buttons.first().click();
  await buttons.last().click();
  expect(Math.abs(await top() - position)).toBeLessThan(2);
  const month = sheet.locator(".stats-matrix-scroll a:visible").last();
  await month.focus();
  const y = (await month.boundingBox())!.y;
  await buttons.first().click();
  await buttons.last().click();
  await expect(month).toBeFocused();
  expect(Math.abs((await month.boundingBox())!.y - y)).toBeLessThan(2);
});

test("Desglose sin Análisis presenta un título sin conmutador", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 720});
  await page.route(/\/api\/statistics\/\?period=12&basis=analytics$/, route =>
    route.fulfill({json: {...statisticsScreenshotFixture, analysis: null}}));
  await openApp(page, "/?tab=statistics");
  await page.locator(".stats-period-reports .stats-report-action").press("Enter");
  const report = page.getByRole("dialog", {name: "Desglose de gastos"});
  await expect(report.locator(".stats-report-bar strong")).toHaveText("Desglose de gastos");
  await expect(report.locator(".stats-report-switch")).toHaveCount(0);
});

test("Al volver desde Movimientos en PC se recupera el enlace de gastos incluso al cambiar de ancho", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openPresetStatistics(page);
  await page.locator(".stats-kind button").last().click();
  const reports = page.locator(".stats-period-reports");
  await expect(reports.locator("h3")).toHaveText("Estos informes muestran solo gastos");
  await reports.locator(".stats-report-action").first().press("Enter");
  const rows = reports.locator(".category-summary-table a");
  const link = rows.nth(1);
  await link.click();
  await expect(page.locator(".transactions-page")).toBeVisible();
  await page.setViewportSize({width: 1056, height: 768});
  await page.goBack();
  await expect(link).toBeFocused();
  await expect(link).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(rows.nth(2)).toBeFocused();
});

test("El detalle de julio en PC identifica el mes en las dos tablas y devuelve el foco al gráfico", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 720});
  await openApp(page, seededStatistics);
  await monthSelector(page).selectOption("2026-07");
  const trigger = page.locator(".stats-month-detail-panel .stats-report-action");
  await trigger.press("Enter");
  const dialog = page.locator("dialog:modal");
  await expect(dialog).toHaveAccessibleName("Gastos · julio de 2026");
  await dialog.getByRole("button", {name: "Cerrar · julio de 2026"}).click();
  await expect(trigger).toBeFocused();
  await page.locator(".stats-back-to-chart").press("Enter");
  await expect(monthSelector(page)).toBeFocused();
  await expect(page.locator(".stats-trend-panel .section-header")).toBeInViewport();
  await monthlyTableTrigger(page).click();
  await expect(dialog).toHaveAccessibleName("Evolución mensual · julio de 2026");
  await page.keyboard.press("Escape");
  await expect(monthlyTableTrigger(page)).toBeFocused();
});

test("Al cambiar de periodo en PC se anuncia el nuevo título si desaparece la fila enfocada", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 800});
  await openPresetStatistics(page);
  let deliver!: () => void;
  const waiting = new Promise<void>(resolve => { deliver = resolve; });
  await page.route(/\/api\/statistics\/\?period=6&basis=analytics$/, async route => {
    await waiting;
    const report = statisticsScreenshotFixture;
    await route.fulfill({json: {...report, categories: [], analysis: null,
      scope: {...report.scope, date_from: "2026-06-01", period: "6", label: "Últimos seis meses"}}});
  });
  await page.locator(".stats-period-reports .stats-report-action").first().press("Enter");
  await page.locator(".stats-edit-scope").click();
  await filterSheet(page).getByRole("button", {name: "6 meses", exact: true}).click();
  const link = page.locator(".stats-period-reports .category-summary-table a").first();
  await link.focus();
  await expect(link).toBeFocused();
  deliver();
  const heading = page.locator(".stats-scope-meta strong");
  await expect(heading).toHaveText("Últimos seis meses");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
});

test("Regreso a Desglose al pasar de PC a ventana compacta desde Movimientos", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openPresetStatistics(page);
  await page.locator(".stats-period-reports .stats-report-action").first().press("Enter");
  const links = page.locator(".stats-period-reports .category-summary-table a");
  await links.nth(1).press("Enter");
  await expect(page.locator(".transactions-page")).toBeVisible();
  await page.setViewportSize({width: 900, height: 768});
  await page.goBack();
  await expect(links.nth(1)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(links.nth(2)).toBeFocused();
});

test("Regreso al desglose mensual de PC desde Movimientos", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 800});
  await openApp(page, seededStatistics);
  await monthSelector(page).selectOption("2026-07");
  await page.locator(".stats-month-detail-panel .stats-report-action").press("Enter");
  const row = page.locator("dialog:modal .category-summary-table tbody tr").first();
  const link = row.getByRole("link");
  await expect.soft(link).toHaveAccessibleName("Ver movimientos · " + await row.locator("th").innerText() + " · julio de 2026");
  await link.click();
  await expect(page.locator(".transactions-page")).toBeVisible();
  const refreshed = page.waitForResponse(/\/api\/statistics\/2026\/0?7\//);
  await page.goBack();
  await refreshed;
  await expect(page.locator("#statistics-month-detail")).not.toHaveAttribute("aria-busy", "true");
  await expect(link).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.locator(".stats-month-detail-panel .stats-report-action")).toBeFocused();
});
