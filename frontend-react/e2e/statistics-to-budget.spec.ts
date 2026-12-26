import type {Page} from "playwright/test";
import {apiContext, expect, installPageErrorGuard, openApp, replaceControlledInput, test} from "./helpers";

const MONTH = "2026-01";
const reportStart = "2025-12-01";
const reportEnd = `${MONTH}-31`;

async function createExpenseCategory(page: Page, name: string) {
  const {origin, headers} = await apiContext(page);
  const response = await page.request.post(`${origin}/api/categories/`, {
    headers,
    data: {name, kind: "expense", parent: "", color: "#3478f6", icon: "", active: true, exclude_from_analytics: false},
  });
  expect(response.status()).toBe(201);
  return (await response.json()).category.id as number;
}

async function createExpense(page: Page, accountId: number, categoryId: number, date: string, amount: string, description: string) {
  const {origin, headers} = await apiContext(page);
  const response = await page.request.post(`${origin}/api/transactions/`, {
    headers,
    data: {kind: "expense", account: String(accountId), category: String(categoryId), date, amount, description},
  });
  expect(response.status()).toBe(201);
}

async function createSpike(page: Page, suffix: string) {
  await openApp(page);
  const {origin} = await apiContext(page);
  const bootstrap = await page.request.get(`${origin}/api/bootstrap/`).then((response) => response.json());
  const accountId = bootstrap.accounts.find((account: {active: boolean}) => account.active)?.id as number | undefined;
  expect(accountId).toBeTruthy();

  const categoryName = `Pico M16 ${suffix}`;
  const categoryId = await createExpenseCategory(page, categoryName);
  // Only months with 31 days qualify for the full January comparison.
  for (const historyMonth of ["2025-07", "2025-08", "2025-10"]) {
    await createExpense(page, accountId!, categoryId, `${historyMonth}-10`, "100.00", `${categoryName} histórico ${historyMonth}`);
  }
  await createExpense(page, accountId!, categoryId, `${MONTH}-10`, "200.00", `${categoryName} pico actual`);

  const report = await page.request.get(`${origin}/api/statistics/2026/1/?basis=analytics&date_from=${reportStart}&date_to=${reportEnd}`);
  expect(report.status()).toBe(200);
  const monthData = await report.json();
  expect(monthData.insights.spikes.items).toContainEqual(expect.objectContaining({
    family_id: categoryId, current_net_expense: 200, median_net_expense: 100,
  }));
  return {categoryId, categoryName, month: MONTH};
}

async function openSpike(page: Page, categoryName: string) {
  await openApp(page, `/?tab=statistics&period=custom&basis=analytics&date_from=${reportStart}&date_to=${reportEnd}&month=${MONTH}`);
  await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
  const action = page.getByRole("button", {name: `Preparar presupuesto de ${categoryName}`, exact: true});
  await expect(action).toBeVisible();
  return action;
}

function trackBudgetWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", (request) => {
    const {pathname} = new URL(request.url());
    if (["POST", "PATCH", "DELETE"].includes(request.method()) && /^\/api\/budgets\/(?:\d+\/)?$/.test(pathname)) {
      writes.push(`${request.method()} ${pathname}`);
    }
  });
  return writes;
}

function budgetForm(page: Page) {
  return page.getByRole("region", {name: "Añadir elementos al seguimiento"}).locator("form.entry-form").first();
}

test("M16 un pico abre el presupuesto del mes y categoría exactos; solo guardar escribe @webkit-only", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 844});
  const spike = await createSpike(page, String(Date.now()));
  const budgetWrites = trackBudgetWrites(page);
  const action = await openSpike(page, spike.categoryName);
  const actionBox = await action.boundingBox();
  expect(actionBox?.width).toBeGreaterThanOrEqual(44);
  expect(actionBox?.height).toBeGreaterThanOrEqual(44);
  expect((actionBox?.x ?? 0) + (actionBox?.width ?? 0)).toBeLessThanOrEqual(391);

  await action.click();
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  const route = new URL(page.url());
  expect(route.searchParams.get("tab")).toBe("planning");
  expect(route.searchParams.get("plan_month")).toBe(spike.month);
  expect(route.searchParams.get("budget_category")).toBe(String(spike.categoryId));
  for (const [key, value] of route.searchParams) {
    expect(`${key}=${value}`).not.toMatch(/amount|limit|200\.00|100\.00|Pico M16/i);
  }

  const form = budgetForm(page);
  await expect(form.locator('input[name="month"]')).toHaveValue(spike.month);
  await expect(form.locator('select[name="category"]')).toHaveValue(String(spike.categoryId));
  await expect(form.locator('input[name="limit"]')).toHaveValue("");
  await expect(page.getByRole("status").filter({hasText: "No se ha guardado"})).toBeVisible();
  expect(budgetWrites).toEqual([]);

  await form.locator('input[name="limit"]').fill("245.50");
  expect(new URL(page.url()).search).not.toContain("245.50");
  expect(await page.evaluate(() => JSON.stringify(window.history.state))).not.toContain("245.50");
  const created = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/budgets/");
  await form.getByRole("button", {name: "Guardar presupuesto"}).click();
  const response = await created;
  expect(response.status()).toBe(201);
  expect(budgetWrites).toHaveLength(1);
  await expect.poll(() => new URL(page.url()).searchParams.has("budget_category")).toBe(false);
  const saved = await page.request.get(`${new URL(page.url()).origin}/api/planning/?month=${spike.month}`).then((result) => result.json());
  expect(saved.budgets.find((item: {category: {id: number}}) => item.category.id === spike.categoryId)?.limit).toBe(245.5);
  assertNoPageErrors();
});

test("M16 conserva un borrador de Plan al volver desde Statistics y recorrer atrás/adelante @chromium-only", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 844});
  const spike = await createSpike(page, String(Date.now()));
  const draftCategoryId = await createExpenseCategory(page, `Borrador M16 ${Date.now()}`);
  const budgetWrites = trackBudgetWrites(page);
  await openApp(page, `/?tab=planning&plan_month=${spike.month}`);
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const composer = page.getByRole("region", {name: "Añadir elementos al seguimiento"});
  await composer.getByRole("button", {name: "Nuevo presupuesto"}).click();
  const form = budgetForm(page);
  await form.locator('input[name="month"]').fill(spike.month);
  await form.locator('input[name="limit"]').fill("333.33");
  await form.locator('select[name="category"]').selectOption(String(draftCategoryId));

  await page.getByRole("button", {name: /Estad/}).click();
  await expect(page).toHaveURL(/tab=statistics/);
  await page.getByRole("button", {name: "Cambiar informe"}).click();
  const filters = page.getByRole("dialog", {name: "Cambiar periodo y base"});
  await filters.getByRole("button", {name: "Personalizado"}).click();
  await replaceControlledInput(filters.getByLabel("Desde"), reportStart);
  await replaceControlledInput(filters.getByLabel("Hasta"), reportEnd);
  await filters.getByRole("button", {name: "Aplicar rango"}).click();
  await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
  await page.keyboard.press("Escape");
  const months = page.getByLabel("Mes para profundizar");
  await expect(months.locator("option")).toHaveCount(3);
  await months.selectOption(spike.month);
  const prepare = page.getByRole("button", {name: `Preparar presupuesto de ${spike.categoryName}`, exact: true});
  await expect(prepare).toBeVisible();
  await prepare.click();
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(form.locator('input[name="month"]')).toHaveValue(spike.month);
  await expect(form.locator('select[name="category"]')).toHaveValue(String(draftCategoryId));
  await expect(form.locator('input[name="limit"]')).toHaveValue("333.33");
  await expect(page.getByRole("status").filter({hasText: "Se conservó el borrador"})).toBeVisible();
  expect(new URL(page.url()).search).not.toContain("333.33");
  expect(await page.evaluate(() => JSON.stringify(window.history.state))).not.toContain("333.33");
  expect(budgetWrites).toEqual([]);

  await page.goBack();
  await expect(page).toHaveURL(/tab=statistics/);
  await page.goForward();
  await expect(page).toHaveURL(/tab=planning/);
  await expect(form.locator('input[name="limit"]')).toHaveValue("333.33");
  await expect(form.locator('select[name="category"]')).toHaveValue(String(draftCategoryId));
  expect(budgetWrites).toEqual([]);
  assertNoPageErrors();
});

test("consultar otro mes en la gráfica no desplaza Preparar presupuesto ni cambia la categoría", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  const spike = await createSpike(page, String(Date.now()));
  const action = await openSpike(page, spike.categoryName);
  const chart = page.locator(".stats-trend-panel .svg-flow-shell");
  await expect(chart.locator(".svg-flow-chart")).toBeVisible();
  await page.evaluate(async () => {await document.fonts.ready;});
  const position = () => action.evaluate((button) => {
    const start = document.querySelector(".stats-trend-panel")!.getBoundingClientRect().top;
    return button.getBoundingClientRect().top - start;
  });
  const before = await position();
  const period = page.locator(".stats-flow-period strong");
  const selected = await period.innerText();
  await chart.press("ArrowLeft");
  await expect(period).not.toHaveText(selected, {useInnerText: true});
  expect(Math.abs(await position() - before)).toBeLessThan(0.5);
  await action.focus();
  await expect(period).toHaveText(selected, {useInnerText: true});
  expect(Math.abs(await position() - before)).toBeLessThan(0.5);
  await action.click();
  const form = budgetForm(page);
  await expect(form.locator('select[name="category"]')).toHaveValue(String(spike.categoryId));
  await expect(page).toHaveURL(new RegExp(`plan_month=${MONTH}`));
});
