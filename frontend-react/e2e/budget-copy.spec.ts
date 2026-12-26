import type {Locator, Page} from "playwright/test";
import {expect, installPageErrorGuard, openApp, test, toggleAmounts} from "./helpers";

// Every case starts with a fresh worker database. Always cover the December rollover.
const sourceMonth = "2098-12";
const targetMonth = "2099-01";

async function budgetSetup(page: Page) {
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === "csrftoken")?.value;
  expect(csrf).toBeTruthy();
  const headers = {"X-CSRFToken": csrf!};

  async function createExpenseCategory(name: string) {
    const response = await page.request.post("/api/categories/", {
      headers,
      data: {name, kind: "expense", parent: "", color: "#3478f6", icon: "", active: true, exclude_from_analytics: false},
    });
    expect(response.status()).toBe(201);
    return (await response.json()).category.id as number;
  }

  async function createBudget(month: string, categoryId: number, limit: string) {
    const response = await page.request.post("/api/budgets/", {
      headers, data: {month, category: String(categoryId), limit},
    });
    expect(response.status()).toBe(201);
    return (await response.json()).budget.id as number;
  }

  return {headers, createExpenseCategory, createBudget};
}

async function getBudgets(page: Page, month: string) {
  const response = await page.request.get(`/api/planning/?month=${month}`);
  expect(response.status()).toBe(200);
  const {budgets}: {budgets: Array<{id: number; category: {id: number}; limit: number}>} = await response.json();
  return new Map(budgets.map(({id, category, limit}) => [category.id, {id, limit}]));
}

async function openCopyPanel(page: Page) {
  const trigger = page.locator("#planning-budget-copy-trigger");
  await expect(trigger).toHaveAccessibleName("Copiar de otro mes");
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await trigger.click();
  const panel = page.getByRole("dialog", {name: "Copiar presupuestos de otro mes"});
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel("Mes de origen")).toBeFocused();
  return panel;
}

async function expectPreview(panel: Locator, message: string) {
  const status = panel.getByRole("status");
  await expect(status).toBeVisible();
  await expect(status).toMatchAriaSnapshot(`- status: "${message}"`);
}

async function expectCopyPanelGeometry(panel: Locator, rowCount: number) {
  const geometry = await panel.evaluate((element) => ({
    panelOverflow: element.scrollWidth - element.clientWidth,
    pageOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth,
    buttonHeights: [...element.querySelectorAll<HTMLButtonElement>("button")]
      .filter((button) => button.getClientRects().length > 0)
      .map((button) => button.getBoundingClientRect().height),
    rowHeights: [...element.querySelectorAll<HTMLElement>(".budget-copy-item")]
      .map((row) => row.getBoundingClientRect().height),
  }));
  expect(geometry.panelOverflow).toBeLessThanOrEqual(1);
  expect(geometry.pageOverflow).toBeLessThanOrEqual(1);
  expect(geometry.buttonHeights.every((height) => height >= 44)).toBe(true);
  expect(geometry.rowHeights).toHaveLength(rowCount);
  expect(geometry.rowHeights.every((height) => height >= 44)).toBe(true);
}

test("M15 la vista previa muestra nuevos, existentes e inactivos sin escribir y copia solo el valor seleccionado por defecto", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 900});
  expect((await page.request.get("/api/auth/session/")).status()).toBe(200);
  const {headers, createExpenseCategory, createBudget} = await budgetSetup(page);
  for (let index = 0; index < 14; index += 1) {
    const category = await createExpenseCategory(`M15 base ${String(index + 1).padStart(2, "0")}`);
    await createBudget(targetMonth, category, "10.00");
  }
  await openApp(page, `/?tab=planning&plan_month=${targetMonth}`);
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const composer = page.getByRole("region", {name: "Añadir elementos al seguimiento"});
  await composer.getByRole("button", {name: "Nuevo presupuesto"}).click();
  const draftCategory = composer.locator('select[name="category"]');
  const draftCategoryId = Number(await draftCategory.locator("option").nth(1).getAttribute("value"));
  const draftBudgetBefore = (await getBudgets(page, targetMonth)).get(draftCategoryId);
  await composer.getByLabel("Límite", {exact: true}).fill("42.75");
  await draftCategory.selectOption(String(draftCategoryId));

  const newCategory = await createExpenseCategory("ZZZ Nueva M15");
  const existingCategory = await createExpenseCategory("Existente M15");
  const inactiveCategory = await createExpenseCategory("Archivada M15");
  await createBudget(sourceMonth, newCategory, "125.00");
  await createBudget(sourceMonth, existingCategory, "300.00");
  await createBudget(sourceMonth, inactiveCategory, "40.00");
  const existingBudgetId = await createBudget(targetMonth, existingCategory, "275.00");
  const deactivate = await page.request.patch(`/api/categories/${inactiveCategory}/`, {headers, data: {active: false}});
  expect(deactivate.status()).toBe(200);

  const panel = await openCopyPanel(page);
  await expect(page.locator("#planning-budgets .budget-row").last()).not.toBeInViewport();
  await panel.getByLabel("Mes de origen").fill(sourceMonth);
  await panel.getByRole("button", {name: "Ver vista previa"}).click();
  await expectPreview(panel, "Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.");
  expect(page.url()).not.toMatch(/125\.00|300\.00|40\.00|preview_token/);
  await expectCopyPanelGeometry(panel, 3);

  const newToggle = panel.getByRole("checkbox", {name: "Copiar presupuesto de ZZZ Nueva M15"});
  const existingToggle = panel.getByRole("checkbox", {name: "Sobrescribir presupuesto de Existente M15"});
  const inactiveToggle = panel.getByRole("checkbox", {name: "Copiar presupuesto de Archivada M15"});
  await expect(newToggle).toBeChecked();
  await expect(existingToggle).not.toBeChecked();
  await expect(inactiveToggle).toBeDisabled();
  const before = await getBudgets(page, targetMonth);
  expect(before.has(newCategory)).toBe(false);
  expect(before.get(existingCategory)?.limit).toBe(275);

  await panel.getByRole("button", {name: "Copiar 1 presupuesto"}).click();
  await expect(page.locator("#planning-budget-copy-panel")).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", {name: "Copiar de otro mes", exact: true})).toBeEnabled();
  await expect(page.getByRole("status").filter({hasText: "Copia completada: 1 presupuesto nuevo."})).toBeVisible();
  const after = await getBudgets(page, targetMonth);
  expect(after.get(newCategory)?.limit).toBe(125);
  expect(after.get(existingCategory)?.limit).toBe(275);
  expect(after.has(inactiveCategory)).toBe(false);
  await expect(composer.getByLabel("Límite", {exact: true})).toHaveValue("42.75");
  await expect(draftCategory).toHaveValue(String(draftCategoryId));
  expect(after.get(draftCategoryId)).toEqual(draftBudgetBefore);
  await expect(page.locator(`.budget-row#planning-budget-${existingBudgetId}`)).toBeVisible();
  const copiedRow = page.locator(".budget-row").filter({hasText: "ZZZ Nueva M15"}).first();
  await expect(copiedRow).toBeFocused();
  await expect(copiedRow).toBeInViewport();
  assertNoPageErrors();
});

test("M15 el overwrite existente requiere selección expresa y respeta la privacidad", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 320, height: 900});
  await openApp(page, `/?tab=planning&plan_month=${targetMonth}`);
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const {createExpenseCategory, createBudget} = await budgetSetup(page);
  const categoryName = "Existente M15";
  const categoryId = await createExpenseCategory(categoryName);
  await createBudget(sourceMonth, categoryId, "245.50");
  await createBudget(targetMonth, categoryId, "175.25");
  await toggleAmounts(page, true);

  const panel = await openCopyPanel(page);
  await panel.getByLabel("Mes de origen").fill(sourceMonth);
  await panel.getByRole("button", {name: "Ver vista previa"}).click();
  await expectPreview(panel, "Vista previa: 0 presupuestos nuevos, 1 presupuesto existente y 0 categorías inactivas.");
  await expectCopyPanelGeometry(panel, 1);
  const overwrite = panel.getByRole("checkbox", {name: `Sobrescribir presupuesto de ${categoryName}`});
  await expect(overwrite).not.toBeChecked();
  await expect(panel.getByRole("button", {name: "Selecciona presupuestos"})).toHaveAttribute("aria-disabled", "true");
  const row = panel.locator(".budget-copy-item");
  await expect(row.locator("small")).toHaveText("Origen: •••• € · Destino: •••• €");
  await expect(row).not.toContainText(/245[,.]50|175[,.]25/);
  expect((await getBudgets(page, targetMonth)).get(categoryId)?.limit).toBe(175.25);

  await overwrite.check();
  await panel.getByRole("button", {name: "Copiar 1 presupuesto"}).click();
  await expect(page.locator("#planning-budget-copy-panel")).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("button", {name: "Copiar de otro mes", exact: true})).toBeEnabled();
  expect((await getBudgets(page, targetMonth)).get(categoryId)?.limit).toBe(245.5);
  await expect(page.locator(".app-frame")).toHaveClass(/is-privacy-mode/);
  assertNoPageErrors();
});

test("M15 una vista previa obsoleta no aplica parcialmente y permite regenerarla @chromium-only", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, `/?tab=planning&plan_month=${targetMonth}`);
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const {headers, createExpenseCategory, createBudget} = await budgetSetup(page);
  const newCategory = await createExpenseCategory("Nueva conflicto M15");
  const existingCategory = await createExpenseCategory("Existente conflicto M15");
  await createBudget(sourceMonth, newCategory, "80.00");
  const existingBudgetId = await createBudget(sourceMonth, existingCategory, "160.00");
  expect(existingBudgetId).toBeGreaterThan(0);
  const targetBudgetId = await createBudget(targetMonth, existingCategory, "90.00");

  const panel = await openCopyPanel(page);
  await panel.getByLabel("Mes de origen").fill(sourceMonth);
  await panel.getByRole("button", {name: "Ver vista previa"}).click();
  await expectPreview(panel, "Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 0 categorías inactivas.");
  await expectCopyPanelGeometry(panel, 2);
  await panel.getByRole("checkbox", {name: "Sobrescribir presupuesto de Existente conflicto M15"}).check();
  const concurrentChange = await page.request.patch(`/api/budgets/${targetBudgetId}/`, {headers, data: {limit: "95.00"}});
  expect(concurrentChange.status()).toBe(200);

  await panel.getByRole("button", {name: "Copiar 2 presupuestos"}).click();
  await expect(panel.getByRole("alert")).toContainText("Genera una nueva vista previa");
  await expect(panel.getByLabel("Mes de origen")).toBeFocused();
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", {name: "Cerrar panel de copia", exact: true})).toBeEnabled();
  const after = await getBudgets(page, targetMonth);
  expect(after.has(newCategory)).toBe(false);
  expect(after.get(existingCategory)?.limit).toBe(95);
  expect((await getBudgets(page, sourceMonth)).get(existingCategory)).toEqual({id: existingBudgetId, limit: 160});

  await panel.getByRole("button", {name: "Ver vista previa"}).click();
  await expectPreview(panel, "Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 0 categorías inactivas.");
  assertNoPageErrors();
});
