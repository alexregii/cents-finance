import {expect, test, type BrowserContext, type Page} from "playwright/test";
import {installPageErrorGuard, toggleAmounts} from "./helpers";
import type {StatisticsPayload} from "../src/features/statistics/types";

const seededStatistics = "/?tab=statistics&period=custom&date_from=2026-01-01&date_to=2026-08-31";
const isAgAsset = (url: string) => /(?:engines\/ag|ag-charts|AgCategoryDonut|agChartSetup)/i.test(url);
const isSvgAsset = (url: string) => /SvgCategoryDonut/i.test(url);

async function expectSeriesColors(page: Page) {
  const panel = page.locator(".stats-trend-panel");
  await expect(panel.locator(".svg-flow-net-line")).toHaveCount(6);
  for (const [tone, selector, property] of [
    ["income", ".svg-flow-bar-income", "fill"],
    ["expense", ".svg-flow-bar-expense", "fill"],
    ["result", ".svg-flow-net-line", "stroke"],
  ] as const) {
    const shape = panel.locator(selector).first();
    await expect(shape).toBeVisible();
    const chip = panel.locator(`.chart-legend-inline .legend-chip.${tone}`);
    await expect(shape).toHaveCSS(property, await chip.evaluate(element => getComputedStyle(element).color));
  }
}

async function activateAgCategorySector(page: Page) {
  const shell = page.locator(".ag-donut-shell").first();
  await shell.scrollIntoViewIfNeeded();
  const box = await shell.boundingBox();
  if (!box) throw new Error("AG Charts no expone el donut de categorías.");
  const initialUrl = page.url();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page).toHaveURL(initialUrl);
  const chart = shell.locator('[role=img][tabindex="0"]').first();
  await chart.focus();
  await expect(chart).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(shell.locator(".ag-charts-tooltip").first()).toBeVisible();
  await expect(shell.locator(".ag-charts-tooltip").first()).toContainText("€");
  await page.keyboard.press("Enter");
  await page.locator(".category-donut a.donut-copy--selected").click();
}

async function inspectEngine(context: BrowserContext, origin: string, engine: "svg" | "ag-charts", requested = engine) {
  const page = await context.newPage();
  const assertNoPageErrors = installPageErrorGuard(page);
  const scripts: string[] = [];
  const invalidOptions: string[] = [];
  page.on("console", (message) => {
    if (engine === "ag-charts" && message.type() === "warning" && /unknown option.*localeText|not a valid color|invalid value.*var\(--/i.test(message.text())) {
      invalidOptions.push(message.text());
    }
  });
  page.on("request", (request) => {
    if (request.resourceType() === "script") scripts.push(request.url());
  });

  await page.goto(`${origin}${seededStatistics}${requested === "ag-charts" ? "&statisticsChartEngine=ag-charts" : ""}`);
  await expect(page.getByRole("heading", {name: "Resultado del periodo"})).toBeVisible();
  await expect(
    page.locator(`.stats-view[data-chart-engine="${engine}"][aria-busy="false"]`),
  ).toBeVisible({timeout: 30_000});
  await expect(page.getByLabel("Mes para profundizar")).toBeVisible({timeout: 30_000});
  await expect(page.getByRole("navigation", {name: "Abrir movimientos por familia principal"})).toBeVisible({timeout: 30_000});
  await page.getByText("Tabla mensual completa", {exact: true}).click();
  await expect(page.getByRole("table", {name: "Datos de evolución mensual"})).toBeVisible({timeout: 30_000});
  await page.keyboard.press("Escape");
  await expectSeriesColors(page);
  const chart = page.locator('.stats-trend-panel .svg-flow-shell[role="img"][tabindex="0"]');
  await chart.press("ArrowRight");
  await chart.press("Enter");
  await expect(page.getByLabel("Mes para profundizar")).not.toHaveValue("");
  await expect(page.locator(".chart-inspector").first()).toBeVisible();
  await expect(page.getByRole("region", {name: /Detalle mensual de/})).toBeVisible();
  await page.getByRole("button", {name: "Ver anillo"}).click();
  if (engine === "ag-charts") {
    await expect(page.locator(".ag-donut-shell canvas").first()).toBeVisible();
    await toggleAmounts(page, true);
    await expect(page.locator(".ag-donut-shell")).toHaveCount(0);
    await expect(page.locator(".stats-overview .donut-empty-ring")).toBeVisible();
    await expect(page.locator(".stats-overview")).not.toContainText(/\d[\d.,\s]*[€%]/u);
    await toggleAmounts(page, false);
    await activateAgCategorySector(page);
    await expect(page).toHaveURL(/tab=transactions/);
    expect(invalidOptions).toEqual([]);
  } else {
    await expect(page.locator(".donut-svg").first()).toBeVisible();
  }
  await page.waitForLoadState("networkidle");
  assertNoPageErrors();
  await page.close();
  return scripts;
}

async function inspectUnknownMonth(context: BrowserContext, origin: string, engine: "svg" | "ag-charts", requested = engine) {
  const page = await context.newPage();
  const assertNoPageErrors = installPageErrorGuard(page);
  const report = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/statistics/");
  await page.goto(`${origin}${seededStatistics}${requested === "ag-charts" ? "&statisticsChartEngine=ag-charts" : ""}`);
  const {monthly_series} = await (await report).json() as StatisticsPayload;
  const unknownMonth = "2026-08";
  expect(monthly_series.slice(-2)).toMatchObject([
    {month: "2026-07", activity_status: "recorded"},
    {month: unknownMonth, activity_status: "unknown"},
  ]);
  await expect(page.locator(`.stats-view[data-chart-engine="${engine}"][aria-busy="false"]`)).toBeVisible({timeout: 30_000});
  await expect(page.getByRole("status", {name: "Cobertura estadística"})).toContainText(/mes(es)? sin datos/);
  const unknownMonthLabel = new Intl.DateTimeFormat("es-ES", {month: "long", year: "numeric"}).format(new Date(`${unknownMonth}-01T00:00:00`));
  await page.getByLabel("Mes para profundizar").selectOption(unknownMonth);
  await expect(page.locator(".chart-inspector")).toContainText("faltan datos para confirmar si el gasto fue cero");
  const detail = page.getByRole("region", {name: `Detalle mensual de ${unknownMonthLabel}`});
  await expect(detail.getByText("Sin datos", {exact: true})).toBeVisible();
  await expect(detail.getByText("Sin actividad en este mes.")).toBeVisible();
  await expect(detail.locator(".stats-month-totals")).toHaveCount(0);

  await page.getByText("Tabla mensual completa", {exact: true}).click();
  await expect(page.getByRole("table", {name: "Datos de evolución mensual"}).getByRole("row", {name: new RegExp(unknownMonthLabel)})).toContainText("Cobertura sin verificar");
  await page.keyboard.press("Escape");
  await page.getByText("Análisis de gastos", {exact: true}).click();
  const matrix = page.getByRole("region", {name: "Matriz de gasto por familia y mes"});
  await expect(matrix.getByRole("table", {name: "Gasto neto de cada familia por mes"})).toBeVisible();
  await expect(matrix.getByRole("cell", {name: `Faltan datos para determinar el gasto de ${unknownMonthLabel}.`}).first()).toBeVisible();

  // A horizontal SVG line has zero bounding-box height even with a visible stroke.
  const gap = page.locator(".svg-flow-col.is-active .svg-flow-unknown");
  await expect(gap).toHaveCSS("stroke-dasharray", "2px, 2px");
  await expect(gap).not.toHaveCSS("stroke", "none");
  expect(await gap.evaluate((line: SVGLineElement) => line.getTotalLength())).toBeGreaterThan(0);
  await page.waitForLoadState("networkidle");
  assertNoPageErrors();
  await page.close();
}

test("motores de gráficos cargan aislados, cubren cobertura parcial/vacía y cumplen CSP", async ({browser, browserName, baseURL}, testInfo) => {
  if (!baseURL) throw new Error("El runner de gráficos debe configurar baseURL.");
  const {port} = new URL(baseURL);
  const svgOrigin = `http://127.0.0.1:${Number(port) + 1}`;
  const agChartsOrigin = `http://127.0.0.1:${Number(port) + 2}`;
  // WebKit should honor the fallback even when the URL explicitly requests AG Charts.
  const expectedEngine = browserName === "webkit" ? "svg" : "ag-charts";
  const stepTimeout = 45_000;
  const steps: Array<{title: string; mobile?: boolean; run: (context: BrowserContext) => Promise<void>}> = [
    {
      title: "cada puerto carga un solo motor de categorías y comparte las tablas semánticas",
      run: async (context) => {
        const svgScripts = await inspectEngine(context, svgOrigin, "svg");
        expect(svgScripts.some(isSvgAsset)).toBe(true);
        expect(svgScripts.some(isAgAsset)).toBe(false);

        const agChartsScripts = await inspectEngine(context, agChartsOrigin, expectedEngine, "ag-charts");
        expect(agChartsScripts.some(isAgAsset)).toBe(expectedEngine === "ag-charts");
        expect(agChartsScripts.some(isSvgAsset)).toBe(expectedEngine === "svg");
      },
    },
    {
      title: "SVG conserva la selección táctil, el foco y la privacidad a 390 px",
      mobile: true,
      run: async (context) => {
        const page = await context.newPage();
        const assertNoPageErrors = installPageErrorGuard(page);
        await page.goto(`${svgOrigin}${seededStatistics}`);
        const chart = page.locator('.svg-flow-shell[role="img"][tabindex="0"]').first();
        await expect(chart).toBeVisible();
        const box = await chart.boundingBox();
        if (!box) throw new Error("Falta la zona táctil del gráfico.");
        await chart.tap({position: {x: box.width * 0.55, y: box.height * 0.45}});
        const picker = page.getByLabel("Mes para profundizar");
        await expect(picker).not.toHaveValue("");
        const tapped = await picker.inputValue();
        const months = await picker.locator("option").evaluateAll((options: HTMLOptionElement[]) =>
          options.map((option) => option.value).filter(Boolean).reverse());
        await chart.press("ArrowRight");
        await chart.press("Enter");
        await expect(picker).toHaveValue(months[(months.indexOf(tapped) + 1) % months.length]);
        await expect(chart).toBeFocused();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        await chart.press("ArrowLeft");
        await chart.press("Space");
        await expect(picker).toHaveValue(tapped);
        const sectors = page.locator(".donut-segment, .donut-segment-link");
        await expect(sectors.first()).toBeVisible();
        await toggleAmounts(page, true);
        await expect(sectors).toHaveCount(0);
        await expect(page.locator(".stats-overview .donut-empty-ring")).toBeVisible();
        await expect(page.locator(".stats-overview")).not.toContainText(/\d[\d.,\s]*[€%]/u);
        await expect(page.locator(".stats-category-quick-links a").first()).toHaveAttribute("href", /tab=transactions/);
        await expect(page.locator(".stats-month-detail-panel")).not.toContainText(/\d[\d.,\s]*€/u);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
        assertNoPageErrors();
        await page.close();
      },
    },
    {
      title: "ambas configuraciones explican los meses sin cobertura acreditada",
      run: async (context) => {
        await inspectUnknownMonth(context, svgOrigin, "svg");
        await inspectUnknownMonth(context, agChartsOrigin, expectedEngine, "ag-charts");
      },
    },
    {
      title: "SVG dibuja discontinuo el extremo del periodo parcial",
      run: async (context) => {
        const page = await context.newPage();
        await page.goto(`${svgOrigin}/?tab=statistics&period=custom&date_from=2026-01-02&date_to=2026-03-31`);
        await expect(page.locator('.stats-view[data-chart-engine="svg"][aria-busy="false"]')).toBeVisible({timeout: 30_000});
        await expect(page.locator(".chart-partial-description")).toContainText("segmentos discontinuos");
        await expect(page.locator(".chart-legend-inline .legend-chip.partial")).toHaveText("Mes parcial");
        const segments = page.locator(".stats-trend-panel .svg-flow-net-line");
        await expect(segments).toHaveCount(2);
        await expect(segments.first()).toHaveClass(/is-partial/);
        await expect(segments.first()).toHaveCSS("stroke-dasharray", "4px, 3px");
        await expect(segments.last()).toHaveCSS("stroke-dasharray", "none");
        await page.close();
      },
    },
    {
      title: "SVG carga bajo la CSP del servidor sin infracciones",
      run: async (context) => {
        const page = await context.newPage();
        await page.addInitScript(() => {
          const violations: string[] = [];
          document.addEventListener("securitypolicyviolation", (event) => violations.push(`${event.violatedDirective}: ${event.blockedURI}`));
          (window as Window & {__cspViolations?: string[]}).__cspViolations = violations;
        });
        await page.route((url) => url.origin === svgOrigin && url.pathname === "/", async (route) => {
          const response = await route.fetch();
          await route.fulfill({
            response,
            headers: {
              ...response.headers(),
              "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
            },
          });
        });
        const documentResponse = await page.goto(`${svgOrigin}${seededStatistics}`);
        expect(await documentResponse?.headerValue("content-security-policy")).toContain("default-src 'self'");
        await expect(page.locator('.stats-view[data-chart-engine="svg"][aria-busy="false"]')).toBeVisible({timeout: 30_000});
        await expect(page.locator(".svg-flow-chart").first()).toBeVisible();
        await page.getByRole("button", {name: "Ver anillo"}).click();
        await expect(page.locator(".donut-svg").first()).toBeVisible();
        expect(await page.evaluate(() => (window as Window & {__cspViolations?: string[]}).__cspViolations)).toEqual([]);
        await page.close();
      },
    },
  ];

  testInfo.setTimeout(steps.length * (stepTimeout + 5_000));
  const failures: unknown[] = [];
  for (const step of steps) {
    let context: Promise<BrowserContext> | undefined;
    try {
      try {
        await test.step(step.title, async () => {
          context = browser.newContext(step.mobile ? {viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true} : {});
          await step.run(await context);
        }, {timeout: stepTimeout});
      } finally {
        await context?.then((activeContext) => activeContext.close(), () => undefined);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} scenario(s) failed`);
});
