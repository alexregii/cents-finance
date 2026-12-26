import type {Page, TestInfo} from "playwright/test";
import {expect, installPageErrorGuard, openApp, runAppSteps, test, toggleAmounts} from "./helpers";
import {expectDailyBalanceControl} from "./dashboard-helpers";

async function verifyMoneySemantics(page: Page, testInfo: TestInfo, width: number) {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width, height: 900});
  const days: Array<{date: string; balance: number}> = [];
  const metrics = {
    total_balance: 0, income: 0, expense: 0, net_savings: 0,
    expected_income: 3400, commitments: 400, savings_goal: 0, safe_to_spend: 3000,
  };
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.preferences = {...payload.preferences, content_mode: "full", hidden_widgets: []};
    payload.metrics = {
      ...payload.metrics, ...metrics, start: days[0].date, end: "2026-07-31",
      projection: {...payload.metrics.projection, as_of: days[days.length - 1].date},
    };
    payload.monthly_report = {period: "custom", basis: "all", date_from: payload.metrics.start, date_to: payload.metrics.projection.as_of};
    payload.accounts = payload.accounts.map((account: Record<string, unknown>) => ({...account, balance: 0, opening_balance: 0}));
    payload.dashboard.account_balances = payload.dashboard.account_balances.map((account: Record<string, unknown>) => ({...account, balance: 0}));
    await route.fulfill({response, body: JSON.stringify(payload)});
  });
  await page.route("**/api/dashboard/overview/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.total_balance = 0;
    payload.daily_balances = days;
    await route.fulfill({response, json: payload});
  });
  await page.route(/\/api\/planning\/\?month=/, async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.margin = {expected_income: 3400, confirmed_expense: 0, pending_recurring: 400, savings_goal: 0, available: 3000};
    payload.goal = {...payload.goal, active: false, target: 0};
    payload.projection = {...payload.projection, sufficient: false};
    payload.metrics = {...payload.metrics, ...metrics};
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  const dashboard = page.locator(".dashboard-shell");
  for (const date of ["2026-07-01", "2026-07-02"]) {
    days.push({date, balance: 0});
    await openApp(page, "/?tab=dashboard");
    await expect(dashboard.getByRole("region", {name: "Estado del mes", exact: true})).toContainText("Saldo total");
    await expect(dashboard.locator(".dashboard-balance").getByRole("img", {name: /^Saldo total: 0,00\s*€$/})).toBeVisible();
    await expectDailyBalanceControl(page, days);
  }
  await expect(dashboard).toContainText("Ingresos menos gastos");
  await dashboard.getByRole("button", {name: "Más información", exact: true}).click();
  await expect(dashboard.locator(".dashboard-safe-spend-note")).toContainText("Margen mensual previsto");
  await expect(dashboard.locator(".dashboard-safe-spend-note").getByRole("img", {name: /^Margen mensual previsto: 3\.?000,00\s*€$/})).toBeVisible();
  await expect(dashboard.getByRole("link", {name: "Ver desglose en Plan", exact: true})).toHaveAttribute("href", "/?tab=planning&plan_month=2026-07#planning-margin-title");
  await expect(dashboard).not.toContainText("Gasto seguro");
  await expect(dashboard).not.toContainText("Disponible hasta final de mes");
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth))).toBeLessThanOrEqual(width);
  await page.screenshot({path: testInfo.outputPath(`m03-dashboard-${width}.png`), fullPage: true});

  if (width === 390) {
    await toggleAmounts(page, true);
    await expect(dashboard.locator(".dashboard-safe-spend-note")).toContainText("•••• €");
    await expect(dashboard.locator(".ui-money-amount number-flow-react")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText(/3\.?000,00/);
    expect(await page.locator('[aria-label*="3000"], [title*="3000"]').count()).toBe(0);
  }

  await dashboard.getByRole("link", {name: "Ver desglose en Plan", exact: true}).click();
  await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeVisible();
  const margin = page.locator(".planning-margin-panel");
  const heading = margin.getByRole("heading", {name: "Margen mensual previsto", exact: true});
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await expect(margin.locator(".planning-margin-lead")).toBeInViewport({ratio: 0.9});
  if (width === 390) {
    await expect(margin).toContainText("•••• €");
    await expect(margin).not.toContainText(/(?:3\.?000|3\.?400|400),00/);
    await toggleAmounts(page, false);
  }
  await expect(margin).toContainText("Margen mensual previsto");
  await expect(margin.locator(".planning-margin-lead").getByLabel(/^Importe: 3\.?000,00\s+€$/)).toBeVisible();
  const income = margin.locator(".planning-margin-breakdown > div").filter({hasText: "Ingresos esperados, incluidos pendientes"});
  await expect(income.locator("dd")).toHaveText(/^3\.?400,00\s+€$/);
  await expect(margin).toContainText("Gasto confirmado");
  const recurring = margin.locator('.planning-margin-breakdown [data-item="pending_recurring"]');
  await expect(recurring.locator("dt")).toHaveText("Recurrentes pendientes");
  await expect(recurring.locator("dd")).toHaveText(/^[−-]400,00\s+€$/);
  await expect(margin).toContainText("Objetivo de ahorro");
  await expect(margin).not.toContainText("Saldo total");
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth))).toBeLessThanOrEqual(width);
  await page.screenshot({path: testInfo.outputPath(`m03-planning-${width}.png`), fullPage: true});

  await openApp(page, "/?tab=statistics&period=custom&basis=all&date_from=2026-02-01&date_to=2026-07-31");
  await expect(page.locator(".stats-scope-meta")).toContainText("Todas las categorías");
  const result = page.getByRole("region", {name: "Resultado del periodo", exact: true});
  await expect(result).toContainText("Ingresos menos gastos");
  await expect(result.getByLabel(/^Gasto neto del periodo actual/)).toBeVisible();
  await expect(page.getByRole("region", {name: "Resumen complementario", exact: true})).toContainText("Tasa de ahorro");
  await expect(result).not.toContainText("Saldo total");
  await expect(page.locator(".chart-engine-loading")).toHaveCount(0);
  await expect(page.locator(".svg-flow-chart .svg-flow-bar-income").first()).toBeVisible();
  await expect(page.locator(".donut-svg .donut-segment").first()).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  expect(await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth))).toBeLessThanOrEqual(width);
  await page.screenshot({path: testInfo.outputPath(`m03-statistics-${width}.png`), fullPage: true});
  if (width === 390) {
    await toggleAmounts(page, true);
    await expect(result).not.toContainText(/\d[\d.,]*\s*€/);
    const accessibleCopy = await result.locator("[aria-label], [title]").evaluateAll((elements) =>
      elements.map((element) => `${element.getAttribute("aria-label") || ""} ${element.getAttribute("title") || ""}`).join(" "));
    expect(accessibleCopy).not.toMatch(/\d[\d.,]*\s*€/);
  }

  assertNoPageErrors();
}

test("M03 separa saldo, resultado y margen previsto en móvil @webkit-only", async ({browser}, testInfo) => {
  const widths = [320, 390] as const;
  await runAppSteps(
    browser,
    testInfo,
    widths.map((width) => ({title: `${width}px`, width})),
    ({width}, page) => verifyMoneySemantics(page, testInfo, width),
  );
});

test("M03 separa saldo, resultado y margen previsto a 1280px @chromium-only", async ({page}, testInfo) => {
  await verifyMoneySemantics(page, testInfo, 1280);
});
