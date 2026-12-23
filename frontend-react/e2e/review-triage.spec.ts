import type {Page} from "playwright/test";
import {expect, installPageErrorGuard, openApp, appStep, test} from "./helpers";

const mobile = {label: "móvil", width: 390, height: 700};
const desktop = {label: "desktop", width: 1280, height: 480};
const mobileMotion = [
  {viewport: mobile, reducedMotion: false},
  {viewport: desktop, reducedMotion: true},
];
const mobileReducedMotion = [
  {viewport: mobile, reducedMotion: true},
  {viewport: desktop, reducedMotion: false},
];
const allMotion = [mobile, desktop].flatMap((viewport) =>
  [false, true].map((reducedMotion) => ({viewport, reducedMotion})),
);
type MotionScenario = (typeof allMotion)[number];
const scenarioTimeout = 30_000;

function addReviewStep(browserTag: "@chromium-only" | "@webkit-only", title: string, run: (page: Page) => Promise<void>) {
  test(`Revisión conserva colas, triage, foco y carga CSV ${browserTag} — ${title}`, appStep(scenarioTimeout, run));
}

function addReviewMotion(
  title: string,
  browserTag: "@chromium-only" | "@webkit-only",
  scenarios: readonly MotionScenario[],
  run: (scenario: MotionScenario, page: Page) => Promise<void>,
) {
  for (const scenario of scenarios) {
    const {viewport, reducedMotion} = scenario;
    const scenarioTitle = `${title} ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`;
    addReviewStep(browserTag, scenarioTitle, (page) => run(scenario, page));
  }
}

const reviewMenu = (page: Page) => page.getByRole("button", {name: "Más opciones de revisión"});

test("Al recargar sin conexión, la cola CSV no recupera categorías antiguas del disco", async ({page}) => {
  const clean = installPageErrorGuard(page);
  await openApp(page);
  const csrf = (await page.context().cookies()).find(({name}) => name === "csrftoken")!.value;
  const changeCategory = async (category: number) => {
    const response = await page.request.post("/api/import-rows/2/category/", {
      headers: {"X-CSRFToken": csrf}, data: {category},
    });
    expect(response.ok()).toBe(true);
  };
  await changeCategory(3);
  await openApp(page, "/?tab=review&focus=csv-review");
  const card = page.locator('[data-review-item="csv:2"]');
  await expect(card.getByRole("button", {name: "Categoría: Comida E2E"})).toBeVisible();
  await changeCategory(4);
  await page.route("**/api/imports/2/rows/**", (route) => route.fulfill({status: 503, json: {error: "Sin respuesta"}}), {times: 1});
  await page.reload();
  await expect(page.getByText("Sin respuesta", {exact: true})).toBeVisible();
  await expect(card).toHaveCount(0);
  await page.getByRole("button", {name: "Reintentar", exact: true}).click();
  const confirm = card.getByRole("button", {name: "Importar", exact: true});
  await expect(card.getByRole("button", {name: "Categoría: Vivienda E2E"})).toBeVisible();
  await expect(confirm).toBeEnabled();
  clean();
});

async function reviewAction(page: Page, name: string) {
  await reviewMenu(page).click();
  await page.getByRole("dialog", {name: "Revisión"}).getByRole("button", {name, exact: true}).click();
}

async function origin(page: Page, source: "Banco" | "CSV") {
  await reviewMenu(page).click();
  await page.getByRole("group", {name: "Origen"}).getByRole("button", {name: source, exact: true}).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

for (const [browser, viewport] of [["@chromium-only", mobile], ["@webkit-only", desktop]] as const) {
  addReviewStep(browser, "crear una regla desde la operación, aplicarla solo a pendientes y deshacerla", async (page) => {
    const clean = installPageErrorGuard(page);
    await page.setViewportSize({width: viewport.width, height: 760});
    await openApp(page, "/?tab=review");
    const description = "Compra bancaria confirmable E2E";
    const card = page.locator('[data-review-item^="bank:"]').filter({hasText: description});
    const rows = async () => (await (await page.request.get("/api/bank-review/")).json()).rows as {
      id: number; status: string; description: string; category: {id: number} | null;
    }[];
    const before = await rows();
    const previous = before.find((row) => row.description === description)!;
    await card.getByRole("button", {name: /Más detalles/}).click();
    await card.getByRole("button", {name: "Crear regla con este concepto"}).click();
    await expect(page.getByLabel("Texto a reconocer")).toHaveValue(description);
    expect(decodeURIComponent(page.url())).not.toContain("Compra");
    const editor = page.locator("form").filter({has: page.getByLabel("Texto a reconocer")});
    const category = editor.getByRole("combobox", {name: "Categoría", exact: true});
    await expect(category).toHaveValue(/\d+/);
    const target = await category.locator("option").evaluateAll((options, original) =>
      options.map((option) => Number((option as HTMLOptionElement).value)).find((id) => id && id !== original), previous.category?.id);
    expect(target).toBeTruthy();
    await category.selectOption(String(target));
    await expect(editor.getByRole("combobox", {name: "Cuenta (opcional)"})).toBeVisible();
    await expect(editor.getByRole("combobox", {name: "Cuenta (opcional)"})).toHaveValue(/\d+/);
    await expect(editor.getByRole("combobox", {name: "Coincidencia"})).toHaveValue("exact");
    await editor.getByRole("button", {name: "Guardar regla"}).click();
    await page.getByRole("button", {name: "Aplicar a pendientes", exact: true}).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toHaveAccessibleName("Aplicar regla");
    await expect(sheet.getByText(/Solo se cambiará la categoría/)).toContainText(description);
    await expect(sheet.locator(".review-rule-scope")).toContainText("Banco");
    await expect(sheet.getByRole("checkbox")).toHaveCount(1);
    const linked = sheet.getByRole("checkbox", {name: /Compra bancaria confirmable/});
    await expect(linked).not.toBeChecked();
    await linked.check();
    await sheet.getByRole("button", {name: "Aplicar a 1 pendiente"}).click();
    await expect(sheet.getByText(/operación sigue pendiente/)).toBeVisible();
    const changed = await rows();
    expect(changed).toHaveLength(before.length);
    expect(changed.find(({id}) => id === previous.id)).toMatchObject({status: "pending", category: {id: target}});
    await sheet.getByRole("button", {name: "Deshacer"}).click();
    await expect(sheet.getByText(/recuperado las categorías/)).toBeVisible();
    await sheet.getByRole("button", {name: "Listo"}).click();
    expect((await rows()).find(({id}) => id === previous.id)).toMatchObject({status: "pending", category: previous.category});
    await expect(card).toBeVisible();
    clean();
  });
}

addReviewStep("@webkit-only", "el menú de reglas en Revisión conserva foco/scroll y abre las rutas de Ajustes", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=review");
  const trigger = page.getByRole("button", {name: "Reglas", exact: true});
  await expect(trigger).toBeVisible();
  const menuPanel = page.getByRole("dialog", {name: "Reglas de revisión"});
  for (const width of [320, 390]) {
    await page.setViewportSize({width, height: 700});
    const tools = page.locator(".review-tools");
    const rulesButtonBounds = await trigger.boundingBox();
    const filterBounds = await tools.getByRole("button", {name: "Más opciones de revisión"}).boundingBox();
    expect(rulesButtonBounds!.width).toBeGreaterThanOrEqual(44);
    expect(filterBounds!.width).toBeGreaterThanOrEqual(44);
    expect(rulesButtonBounds!.y).toBeCloseTo(filterBounds!.y, 0);
    expect(rulesButtonBounds!.x + rulesButtonBounds!.width).toBeLessThanOrEqual(width);
    const segments = page.getByRole("group", {name: "Filtrar revisión"});
    await expect(segments.getByRole("button", {name: /Pendientes 4/})).toBeVisible();
    await expect(segments.getByRole("button", {name: /Con aviso 2/})).toBeVisible();
    expect((await segments.boundingBox())!.y).toBeLessThanOrEqual(65);
    await trigger.focus();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await trigger.click();
    await expect(menuPanel).toBeVisible();
    const bounds = await menuPanel.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await expect(page.getByRole("button", {name: "Nueva regla"})).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  }

  await page.setViewportSize({width: 1280, height: 900});
  const ruleTriggerBounds = await trigger.boundingBox();
  const selectBounds = await page.getByRole("button", {name: "Seleccionar"}).boundingBox();
  expect(ruleTriggerBounds).not.toBeNull();
  expect(selectBounds).not.toBeNull();
  expect(ruleTriggerBounds!.x + ruleTriggerBounds!.width).toBeLessThanOrEqual(selectBounds!.x);
  expect(ruleTriggerBounds!.x + ruleTriggerBounds!.width).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth));

  const csv = page.getByRole("region", {name: "Movimientos por revisar"});
  const pendingRow = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV pendiente E2E"});
  await expect(pendingRow).toBeVisible();
  await page.getByRole("button", {name: "Seleccionar"}).click();
  await pendingRow.getByRole("checkbox", {name: "Seleccionar Compra CSV pendiente E2E"}).check();
  const actionsButton = page.getByRole("button", {name: "Acciones", exact: true});
  const cancelSelectionButton = page.getByRole("button", {name: "Cancelar selección"});
  await expect(actionsButton).toBeVisible();
  await expect(actionsButton).toBeEnabled();
  const actionsBounds = await actionsButton.boundingBox();
  const cancelBounds = await cancelSelectionButton.boundingBox();
  await expect(trigger).toBeHidden();
  expect(cancelBounds!.x + cancelBounds!.width).toBeLessThan(actionsBounds!.x);
  expect(Math.abs(cancelBounds!.y - actionsBounds!.y)).toBeLessThan(3);
  await cancelSelectionButton.focus();
  await page.keyboard.press("Tab");
  await expect(actionsButton).toBeFocused();
  const pageScrollBeforeActions = await page.evaluate(() => window.scrollY);
  await actionsButton.press("Enter");
  const actions = page.getByRole("dialog", {name: "Acciones de selección"});
  await expect(actions).toBeVisible();
  await expect(actions.getByRole("button", {name: "Importar filas seleccionadas"})).toBeVisible();
  await expect(actions.getByRole("button", {name: "Importar movimientos seleccionados"})).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(actionsButton).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScrollBeforeActions);
  await cancelSelectionButton.click();
  await expect(reviewMenu(page)).toBeFocused();

  await page.setViewportSize({width: 390, height: 700});
  await trigger.click();
  await page.getByRole("button", {name: "Nueva regla"}).click();
  await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "settings" && url.searchParams.get("focus") === "new-rule");
  await expect(page.getByRole("textbox", {name: "Texto a reconocer"})).toBeFocused();

  await page.goBack();
  await expect(page.getByRole("heading", {name: "Revisión", exact: true})).toBeVisible();
  await trigger.click();
  await page.getByRole("button", {name: "Gestionar reglas"}).click();
  await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "settings" && url.searchParams.get("focus") === "rules");
  await expect(page.getByRole("region", {name: "Reglas", exact: true})).toBeFocused();
  assertNoPageErrors();
});

addReviewStep("@chromium-only", "la revisión bancaria confirma un preparado sin ocultar una señal de traspaso", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 320, height: 900});
  await openApp(page, "/?tab=review");
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
  await page.getByRole("button", {name: "Con aviso 2"}).click();
  await expect(page.locator("[data-review-item]")).toHaveCount(2);
  await expect(page.getByRole("button", {name: /Posible duplicado Comparar/})).toBeVisible();
  await origin(page, "Banco");
  const bankWorkspace = page.getByRole("region", {name: "Cola bancaria"});
  for (const width of [320, 390, 393, 430, 768, 1280]) {
    await page.setViewportSize({width, height: 900});
    await expect(bankWorkspace.locator('[data-review-item^="bank:"]')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  }
  await page.setViewportSize({width: 1280, height: 360});

  const signalledCard = page.locator('[data-review-item^="bank:"]').filter({hasText: "Compra bancaria con señal E2E"});
  await expect(signalledCard.getByText("Posible traspaso")).toBeVisible();
  await expect(signalledCard.locator("[data-review-inline-field=category]")).toHaveCount(1);
  await expect(signalledCard.getByRole("button", {name: "Importar movimiento igualmente"})).toHaveCount(0);
  await signalledCard.getByRole("button", {name: /Posible traspaso Comprobar/}).click();
  await expect(signalledCard.getByRole("button", {name: "Vincular traspaso"})).toBeEnabled();
  await expect(signalledCard.getByRole("button", {name: "Importar movimiento", exact: true})).toHaveCount(0);
  await expect(signalledCard.getByRole("button", {name: "Importar movimiento igualmente"})).toBeEnabled();
  const maxScroll = await page.evaluate(() => Math.max(0, document.documentElement.scrollHeight - innerHeight));
  expect(maxScroll).toBeGreaterThan(0);
  await page.evaluate((top) => window.scrollTo(0, top), Math.min(240, maxScroll));
  const nextCard = page.locator('[data-review-item="bank:2"]');
  // Sample on the browser's frame clock. A busy runner can miss the whole
  // collapse between two Playwright round trips.
  const exit = await signalledCard.evaluateHandle((element) => {
    const initial = element.getBoundingClientRect().height;
    const state = {shrank: false};
    const observe = () => {
      if (!element.isConnected) return;
      if (element.hasAttribute("data-review-exiting") && element.getBoundingClientRect().height < initial) {
        state.shrank = true;
        return;
      }
      requestAnimationFrame(observe);
    };
    requestAnimationFrame(observe);
    return state;
  });
  await signalledCard.getByRole("button", {name: "Importar movimiento igualmente"}).click();
  await expect(signalledCard).toHaveCount(0);
  expect((await exit.jsonValue()).shrank).toBe(true);
  await exit.dispose();
  await expect.poll(() => nextCard.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);

  const card = page.locator('[data-review-item^="bank:"]').filter({hasText: "Compra bancaria confirmable E2E"});
  await expect(card.getByRole("button", {name: "Categoría: Comida E2E"})).toBeVisible();
  await card.getByRole("button", {name: "Importar movimiento"}).click();

  await expect(card).toHaveAttribute("data-review-exiting", "true");
  await expect(card).toHaveCount(0);
  await expect(bankWorkspace.locator("#review-empty")).toBeFocused();
  await expect(bankWorkspace.getByText("Todo revisado.")).toBeVisible();
  const review = await page.request.get("/api/bank-review/");
  expect((await review.json()).rows).toHaveLength(0);
  assertNoPageErrors();
});

addReviewMotion("La acción bancaria conserva el foco pendiente en", "@chromium-only", allMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let actionId = 0;
  let releaseAction!: () => void;
  let markActionStarted!: () => void;
  const actionGate = new Promise<void>((resolve) => {releaseAction = resolve;});
  const actionStarted = new Promise<void>((resolve) => {markActionStarted = resolve;});
  let actionRequests = 0;
  await page.route(/\/api\/bank-review\/\d+\/force\/$/, async (route) => {
    actionRequests += 1;
    actionId = Number(new URL(route.request().url()).pathname.match(/bank-review\/(\d+)\//)?.[1]);
    if (actionRequests === 1) {
      markActionStarted();
      await actionGate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Decisión temporalmente rechazada."})});
      return;
    }
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Movimiento incorporado.", removed: [actionId]})});
  });

  try {
    await openApp(page, "/?tab=review&focus=bank-review");
    const workspace = page.getByRole("region", {name: "Cola bancaria"});
    const row = workspace.locator('[data-review-item^="bank:"]').filter({hasText: "Compra bancaria con señal E2E"});
    await row.getByRole("button", {name: /Posible traspaso Comprobar/}).click();
    const force = row.getByRole("button", {name: "Importar movimiento igualmente"});
    await force.scrollIntoViewIfNeeded();
    await force.focus();
    await force.evaluate((button) => button.scrollIntoView({block: "center"}));
    await expect(force).toBeInViewport();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await force.press("Enter");
    await actionStarted;
    await expect(force).toHaveAttribute("aria-disabled", "true");
    await expect(force).toHaveAttribute("aria-busy", "true");
    expect(await force.evaluate((button) => (button as HTMLButtonElement).disabled)).toBe(false);
    await expect(force).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await force.press("Enter");
    expect(actionRequests).toBe(1);
    await expect(force).toBeFocused();

    releaseAction();
    const actionFeedback = page.locator(".review-feedback");
    await expect(actionFeedback.getByRole("alert")).toHaveText("No se pudo aplicar la acción bancaria: Decisión temporalmente rechazada.");
    await expect(row).toBeVisible();
    await expect(force).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await expect(page.getByRole("alert")).toHaveCount(1);

    await force.press("Enter");
    await expect.poll(() => actionRequests).toBe(2);
    if (!reducedMotion) await expect(row).toHaveAttribute("data-review-exiting", "true");
    await expect(row).toHaveCount(0);
    const nextRow = workspace.locator('[data-review-item^="bank:"]').filter({hasText: "Compra bancaria confirmable E2E"});
    await expect(nextRow).toBeVisible();
    await expect.poll(() => nextRow.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);
    const scrollAfter = await page.evaluate(() => ({
      top: window.scrollY,
      max: (document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight,
    }));
    expect(Math.abs(scrollAfter.top - Math.min(scrollBefore, scrollAfter.max))).toBeLessThanOrEqual(10);
    await expect(actionFeedback.getByRole("status")).toHaveText("Movimiento bancario importado igualmente.");
    assertNoPageErrors();
  } finally {
    releaseAction();
  }
});

addReviewStep("@webkit-only", "la sincronización bancaria conserva cola, foco y scroll durante el refresh", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=review");
  const bankWorkspace = page.locator("#review-workspace");
  const firstRow = bankWorkspace.locator('[data-review-item^="bank:"]').first();
  await expect(firstRow).toBeVisible();
  const rowBefore = await firstRow.innerText();
  await reviewAction(page, "Sincronizar banco");
  const syncButton = page.getByRole("dialog", {name: "Resumen de banco"}).getByRole("button", {name: /^Sincronizar /});
  await syncButton.scrollIntoViewIfNeeded();
  await syncButton.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);

  let releaseRefresh!: () => void;
  const allowRefresh = new Promise<void>((resolve) => {releaseRefresh = resolve;});
  await page.route("**/api/bank-review/", async (route) => {
    const response = await route.fetch();
    await allowRefresh;
    await route.fulfill({response});
  });
  await page.route(/\/api\/bank-connections\/\d+\/sync\/async\/$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ok: true}),
  }));

  const syncRequest = page.waitForRequest((request) => /\/api\/bank-connections\/\d+\/sync\/async\/$/.test(request.url()));
  const refreshRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/bank-review/");
  try {
    await syncButton.press("Enter");
    await syncRequest;
    await refreshRequest;
    await expect(page.locator(".review-sync-bar")).toHaveAttribute("data-review-sync-state", "syncing");
    await expect(firstRow).toBeVisible();
    expect(await firstRow.innerText()).toBe(rowBefore);
    await expect(syncButton).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    releaseRefresh();
    await expect(syncButton).not.toHaveAttribute("aria-busy", "true");
    await expect(syncButton).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    assertNoPageErrors();
  } finally {
    releaseRefresh();
  }
});

addReviewStep("@webkit-only", "Revisión conserva la cola y anuncia si falla el refresh bancario", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=review");
  const bankWorkspace = page.locator("#review-workspace");
  const firstRow = bankWorkspace.locator('[data-review-item^="bank:"]').first();
  await expect(firstRow).toBeVisible();
  const rowBefore = await firstRow.innerText();
  await reviewAction(page, "Sincronizar banco");
  const syncButton = page.getByRole("dialog", {name: "Resumen de banco"}).getByRole("button", {name: /^Sincronizar /});
  await syncButton.scrollIntoViewIfNeeded();
  await syncButton.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await page.route("**/api/bank-review/", (route) => route.fulfill({
    status: 403,
    contentType: "application/json",
    body: JSON.stringify({error: "Acceso denegado."}),
  }));
  await page.route(/\/api\/bank-connections\/\d+\/sync\/async\/$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ok: true}),
  }));

  const refreshRequest = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/bank-review/" && response.status() === 403);
  await syncButton.press("Enter");
  await refreshRequest;

  await expect(page.getByRole("alert").filter({hasText: "Acceso denegado."})).toBeVisible();
  await expect(firstRow).toBeVisible();
  expect(await firstRow.innerText()).toBe(rowBefore);
  await expect(syncButton).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  assertNoPageErrors();
});

addReviewStep("@chromium-only", "la revisión CSV usa el draft preparado, la API actual y el foco compartido", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 320, height: 900});
  await openApp(page, "/?tab=review");
  await origin(page, "CSV");
  const csvWorkspace = page.getByRole("region", {name: "Importaciones CSV"});
  for (const width of [320, 390, 393, 430, 768, 1280]) {
    await page.setViewportSize({width, height: 900});
    await expect(csvWorkspace.locator('[data-review-item^="bank:"]')).toHaveCount(0);
    await expect(csvWorkspace.getByRole("button", {name: "Importar", exact: true})).toBeVisible();
    await expect(csvWorkspace.getByRole("button", {name: /Posible duplicado Comparar/})).toBeVisible();
    await expect(csvWorkspace.locator('[data-review-item^="csv:"]')).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    if (width >= 1024) {
      const rulesBox = await reviewMenu(page).boundingBox();
      expect(rulesBox).not.toBeNull();
      expect(rulesBox!.height).toBeGreaterThanOrEqual(44);
    }
  }

  await page.emulateMedia({reducedMotion: "reduce"});
  await page.setViewportSize({width: 390, height: 900});
  await openApp(page, "/?tab=review");
  await origin(page, "CSV");
  await reviewAction(page, "Lotes CSV");

  const deleteBatch = page.locator(".csv-batch-stack button[aria-label^='Eliminar lote CSV']").first();
  await deleteBatch.focus();
  const keyboardScroll = await page.evaluate(() => window.scrollY);
  await deleteBatch.press("Enter");
  const deleteDialog = page.getByRole("dialog", {name: /Eliminar el lote CSV/});
  await expect(deleteDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(deleteDialog).toHaveCount(0);
  await expect(deleteBatch).toBeFocused();
  expect(Math.abs(await page.evaluate(() => window.scrollY) - keyboardScroll)).toBeLessThanOrEqual(10);

  await deleteBatch.click();
  await expect(deleteDialog).toBeVisible();
  const pointerScroll = await page.evaluate(() => window.scrollY);
  await deleteDialog.getByRole("button", {name: "Cancelar"}).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(deleteBatch).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(pointerScroll);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const card = page.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV pendiente E2E"});
  const nextCard = page.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV duplicada E2E"});
  const rulesTrigger = reviewMenu(page);
  await rulesTrigger.focus();
  await rulesTrigger.press("Enter");
  const selectionTrigger = page.getByRole("button", {name: "Seleccionar", exact: true});
  const sources = page.getByRole("group", {name: "Origen"});
  await expect(sources.getByRole("button", {name: "Todos"})).toBeFocused();
  await expect(sources.getByRole("button", {name: "CSV"})).toHaveAttribute("aria-pressed", "true");
  for (const name of ["Banco", "CSV"]) {
    await page.keyboard.press("Tab");
    await expect(sources.getByRole("button", {name})).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(selectionTrigger).toBeFocused();
  const focusStyle = await selectionTrigger.evaluate((button) => {
    const style = getComputedStyle(button);
    return {outlineStyle: style.outlineStyle, outlineWidth: Number.parseFloat(style.outlineWidth)};
  });
  expect(focusStyle.outlineStyle).not.toBe("none");
  expect(focusStyle.outlineWidth).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(rulesTrigger).toBeFocused();
  const motion = await card.evaluate((element) => {
    const style = getComputedStyle(element);
    return {duration: Number.parseFloat(style.transitionDuration), property: style.transitionProperty};
  });
  expect(motion.duration).toBeLessThanOrEqual(0.01);
  expect(motion.property).toBe("none");
  await page.emulateMedia({reducedMotion: "no-preference"});
  await expect(card.locator("[data-review-inline-field=category]")).toHaveCount(1);
  const chooseCategory = card.getByRole("button", {name: "Elegir categoría"});
  await chooseCategory.scrollIntoViewIfNeeded();
  const top = () => card.evaluate((element) => element.getBoundingClientRect().top);
  const topBeforeEdit = await top();
  await chooseCategory.click();
  const category = card.getByRole("combobox", {name: "Categoría"});
  await expect(category).toBeFocused();
  expect(Math.abs(await top() - topBeforeEdit)).toBeLessThan(3);
  await category.fill("Comida E2E");
  await category.press("Enter");
  await expect(card.getByRole("button", {name: "Categoría: Comida E2E"})).toBeVisible();
  expect(Math.abs(await top() - topBeforeEdit)).toBeLessThan(3);
  await card.getByRole("button", {name: "Importar", exact: true}).click();

  await expect(card).toHaveAttribute("data-review-exiting", "true");
  await expect(card).toHaveCount(0);
  await expect(nextCard.getByRole("button", {name: /Posible duplicado Comparar/})).toBeEnabled();
  await expect.poll(() => nextCard.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);
  await nextCard.getByRole("button", {name: /Posible duplicado Comparar/}).click();
  await expect(nextCard.getByRole("button", {name: "Importar igualmente"})).toBeEnabled();
  await expect(nextCard.getByRole("button", {name: "Omitir esta fila"})).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  assertNoPageErrors();
});

for (const width of [390, 1440]) {
  const browserTag = width === 390 ? "@webkit-only" : "@chromium-only";
  addReviewStep(browserTag, `Resumen abre la carga CSV en Revisión y separa carga de lectura a ${width}px`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    await page.setViewportSize({width, height: width < 500 ? 844 : 900});

    const importsResponse = await page.request.get("/api/imports/");
    expect(importsResponse.ok()).toBe(true);
    const baseImports = await importsResponse.json() as {batches: Array<Record<string, unknown>>; [key: string]: unknown};
    const sourceBatch = baseImports.batches[0];
    expect(sourceBatch).toBeTruthy();
    const sourceBatchId = Number(sourceBatch.id);
    const rowsResponse = await page.request.get(`/api/imports/${sourceBatchId}/rows/?page=1&status=pending`);
    expect(rowsResponse.ok()).toBe(true);
    const sourceRows = await rowsResponse.json() as {batch: Record<string, unknown>; results: Array<Record<string, unknown>>; [key: string]: unknown};

    const uploadedBatchId = 990001;
    const uploadedBatch = {...sourceBatch, id: uploadedBatchId, filename: "movimientos-prueba-settings.csv", pending_count: sourceRows.results.length};
    const uploadedRows = {
      ...sourceRows,
      batch: uploadedBatch,
      results: sourceRows.results.map((row) => ({...row, batch_id: uploadedBatchId})),
    };
    let uploadSucceeded = false;
    let uploadRequests = 0;
    let rowReadRequests = 0;
    let confirmationRequests = 0;
    await page.route("**/api/imports/upload/", async (route) => {
      uploadRequests += 1;
      if (uploadRequests === 1) {
        await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "Carga de prueba rechazada."})});
        return;
      }
      uploadSucceeded = true;
      await route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({ok: true, batch: uploadedBatch})});
    });
    await page.route("**/api/imports/", async (route) => {
      const payload = uploadSucceeded ? {...baseImports, batches: [uploadedBatch, ...baseImports.batches]} : baseImports;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(payload)});
    });
    await page.route(`**/api/imports/${uploadedBatchId}/rows/**`, async (route) => {
      rowReadRequests += 1;
      if (rowReadRequests === 1) {
        await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Lectura de prueba no disponible."})});
        return;
      }
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(uploadedRows)});
    });
    await page.route("**/api/imports/*/confirm/", async (route) => {
      confirmationRequests += 1;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "No se esperaba confirmar el lote."})});
    });

    await openApp(page, "/");
    await page.getByRole("button", {name: /Más información/}).click();
    await page.getByRole("button", {name: "Importar CSV", exact: true}).click();
    await expect(page).toHaveURL(/tab=review.*focus=csv-import|focus=csv-import.*tab=review/);
    const csv = page.getByRole("dialog", {name: "Importar CSV"});
    const file = page.locator('#review-csv-upload input[type="file"]');
    await expect(file).toBeFocused();
    const testFileName = "movimientos-reintento.csv";
    await file.setInputFiles({name: testFileName, mimeType: "text/csv", buffer: Buffer.from("fecha,descripcion,importe\n2026-10-01,Compra de prueba,12.34\n")});
    const upload = csv.getByRole("button", {name: "Subir CSV"});
    await upload.scrollIntoViewIfNeeded();
    await upload.focus();
    const scrollBeforeUpload = await page.evaluate(() => window.scrollY);
    await upload.press("Enter");
    await expect(csv.locator(".review-csv-upload-error")).toContainText("Carga de prueba rechazada.");
    expect(await file.evaluate((input) => (input as HTMLInputElement).files?.[0]?.name)).toBe(testFileName);
    await expect(upload).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeUpload);

    await csv.getByRole("button", {name: "Cerrar carga CSV"}).click();
    await expect(file).toBeHidden();
    expect(await file.evaluate((input) => (input as HTMLInputElement).files?.[0]?.name)).toBe(testFileName);
    await reviewAction(page, "Importar CSV");
    await expect(file).toBeVisible();
    expect(await file.evaluate((input) => (input as HTMLInputElement).files?.[0]?.name)).toBe(testFileName);
    await upload.click();
    await expect(csv.locator(".review-csv-upload-success")).toContainText("El lote está pendiente");
    await expect(file).toHaveJSProperty("value", "");
    await expect(file).toBeFocused();
    expect(uploadRequests).toBe(2);
    await csv.getByRole("button", {name: "Revisar lote", exact: true}).click();
    await expect(csv.locator(".review-csv-upload-success [role=alert]")).toContainText("El CSV se guardó, pero no se pudieron cargar sus filas.");
    expect(uploadRequests).toBe(2);
    expect(rowReadRequests).toBe(1);
    await csv.getByRole("button", {name: "Volver a cargar", exact: true}).click();
    await expect(csv).toHaveCount(0);
    await expect(page.getByRole("region", {name: "Importaciones CSV"}).locator("[data-review-item]")).toHaveCount(sourceRows.results.length);
    await reviewAction(page, "Lotes CSV");
    await expect(page.locator(".batch-card").filter({hasText: "movimientos-prueba-settings.csv"})).toHaveClass(/selected/);
    expect(uploadRequests).toBe(2);
    expect(rowReadRequests).toBe(2);
    expect(confirmationRequests).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    assertNoPageErrors();
  });
}

addReviewMotion("Revisión CSV sin filas pendientes conserva lectura al mostrar las procesadas en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let processedDescription = "";
  let releaseAllRows!: () => void;
  let markAllRowsStarted!: () => void;
  const allRowsGate = new Promise<void>((resolve) => {releaseAllRows = resolve;});
  const allRowsStarted = new Promise<void>((resolve) => {markAllRowsStarted = resolve;});
  await page.route("**/api/imports/", async (route) => {
    const response = await route.fetch({maxRetries: 2});
    const payload = await response.json() as {batches: Array<Record<string, unknown>>; [key: string]: unknown};
    const firstBatch = payload.batches[0];
    if (!firstBatch) throw new Error("La fixture de Revisión necesita un lote CSV.");
    await route.fulfill({response, json: {...payload, batches: [{...firstBatch, pending_count: 0, row_count: 2}]}});
  });
  await page.route("**/api/imports/*/rows/**", async (route) => {
    const response = await route.fetch();
    const url = new URL(route.request().url());
    const payload = await response.json() as {
      results: Array<Record<string, unknown>>;
      batch: Record<string, unknown>;
      [key: string]: unknown;
    };
    if (url.searchParams.get("status") === "pending") {
      await new Promise((resolve) => setTimeout(resolve, 700));
      await route.fulfill({response, json: {...payload, results: [], count: 0, page: 1, num_pages: 1, has_previous: false, has_next: false, batch: {...payload.batch, pending_count: 0, row_count: 2}}});
      return;
    }
    const results = payload.results.slice(0, 2).map((row) => ({...row, status: "skipped", status_display: "Omitido"}));
    if (!results.length) throw new Error("La fixture de Revisión necesita filas procesadas.");
    processedDescription = String(results[0].description);
    markAllRowsStarted();
    await allRowsGate;
    await route.fulfill({response, json: {...payload, results, count: results.length, page: 1, num_pages: 1, has_previous: false, has_next: false, batch: {...payload.batch, pending_count: 0, row_count: results.length}}});
  });

  try {
    await openApp(page, "/?tab=review");
    await page.waitForLoadState("networkidle");
    await origin(page, "CSV");
    const csv = page.getByRole("region", {name: "Importaciones CSV"});
    await expect(csv.getByText("Sin filas pendientes.")).toBeVisible();
    const menu = reviewMenu(page);
    const menuTop = (await menu.boundingBox())!.y;
    await menu.focus();
    await menu.press("Enter");
    await page.getByRole("button", {name: "Lotes CSV"}).press("Enter");
    const allRows = page.getByRole("dialog").getByRole("button", {name: /^Todas/});
    await allRows.press("Enter");
    await allRowsStarted;
    await expect(csv.getByRole("status")).toContainText("Cargando página 1");
    await expect(csv.getByText("Lote vacío.")).toHaveCount(0);
    await expect(menu).toBeFocused();
    expect((await menu.boundingBox())!.y).toBeCloseTo(menuTop, 0);

    releaseAllRows();
    await expect(csv.getByText(processedDescription, {exact: true})).toBeVisible();
    await expect(csv.getByText("Lote vacío.")).toHaveCount(0);
    await expect(menu).toBeFocused();
    expect((await menu.boundingBox())!.y).toBeCloseTo(menuTop, 0);
    assertNoPageErrors();
  } finally {
    releaseAllRows();
  }
});

addReviewMotion("Omitir CSV mantiene foco mientras sale la última fila", "@webkit-only", mobileReducedMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let rowId = 0;
  let rowRemoved = false;
  let importsPayloadPromise: Promise<{batches: Array<Record<string, unknown>>; [key: string]: unknown}> | undefined;
  let rowsPayloadPromise: Promise<{results: Array<Record<string, unknown>>; batch: Record<string, unknown>; [key: string]: unknown}> | undefined;
  let releaseSkip!: () => void;
  let markSkipStarted!: () => void;
  const skipGate = new Promise<void>((resolve) => {releaseSkip = resolve;});
  const skipStarted = new Promise<void>((resolve) => {markSkipStarted = resolve;});
  let skipRequests = 0;

  await page.route("**/api/imports/", async (route) => {
    importsPayloadPromise ||= route.fetch({maxRetries: 2}).then((response) => response.json()) as Promise<{batches: Array<Record<string, unknown>>; [key: string]: unknown}>;
    const payload = await importsPayloadPromise;
    const batch = payload.batches[0];
    if (!batch) throw new Error("La fixture de Revisión necesita un lote CSV pendiente.");
    await route.fulfill({json: {...payload, batches: [{...batch, pending_count: rowRemoved ? 0 : 1, row_count: 1}]}});
  });
  await page.route("**/api/imports/*/rows/**", async (route) => {
    rowsPayloadPromise ||= route.fetch().then((response) => response.json()) as Promise<{results: Array<Record<string, unknown>>; batch: Record<string, unknown>; [key: string]: unknown}>;
    const payload = await rowsPayloadPromise;
    if (rowRemoved) {
      await route.fulfill({json: {...payload, results: [], count: 0, page: 1, num_pages: 1, has_previous: false, has_next: false, batch: {...payload.batch, pending_count: 0, row_count: 1}}});
      return;
    }
    const row = payload.results.find((candidate) => candidate.description === "Compra CSV pendiente E2E") || payload.results[0];
    if (!row) throw new Error("La fixture de Revisión no contiene una fila CSV pendiente.");
    rowId = Number(row.id);
    await route.fulfill({json: {...payload, results: [row], count: 1, page: 1, num_pages: 1, has_previous: false, has_next: false, batch: {...payload.batch, pending_count: 1, row_count: 1}}});
  });
  await page.route("**/api/import-rows/*/skip/", async (route) => {
    skipRequests += 1;
    if (skipRequests === 1) {
      markSkipStarted();
      await skipGate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "No se pudo omitir; inténtalo de nuevo."})});
      return;
    }
    rowRemoved = true;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Fila CSV omitida.", removed: [rowId]})});
  });

  try {
    await openApp(page, "/?tab=review");
    await origin(page, "CSV");
    const csv = page.getByRole("region", {name: "Importaciones CSV"});
    await expect(page.getByRole("button", {name: "Pendientes 1"})).toBeVisible();
    const row = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV pendiente E2E"});
    await expect(row).toBeVisible();
    await row.getByRole("button", {name: /Más detalles de/}).click();
    const skip = row.getByRole("button", {name: "Omitir", exact: true});
    await skip.scrollIntoViewIfNeeded();
    await skip.focus();
    const rowTopBefore = (await row.boundingBox())?.y;
    const detail = csv;
    const detailTopBefore = (await detail.boundingBox())?.y;
    await page.keyboard.press("Enter");
    await skipStarted;
    await expect(row).toBeVisible();
    await expect(skip).toHaveAttribute("aria-disabled", "true");
    await expect(skip).toHaveAttribute("aria-busy", "true");
    expect(await skip.evaluate((button) => (button as HTMLButtonElement).disabled)).toBe(false);
    await expect(skip).toBeFocused();
    expect(Math.abs((await row.boundingBox())!.y - rowTopBefore!)).toBeLessThanOrEqual(10);
    await page.keyboard.press("Enter");
    expect(skipRequests).toBe(1);
    await expect(skip).toBeFocused();

    releaseSkip();
    const actionFeedback = page.locator(".review-feedback");
    await expect(actionFeedback.getByRole("alert")).toHaveText("No se pudo procesar la fila CSV: No se pudo omitir; inténtalo de nuevo.");
    await expect(row).toBeVisible();
    await expect(skip).toBeFocused();
    expect(Math.abs((await row.boundingBox())!.y - rowTopBefore!)).toBeLessThanOrEqual(10);
    await page.keyboard.press("Enter");
    await expect.poll(() => skipRequests).toBe(2);
    if (!reducedMotion) await expect(row).toHaveAttribute("data-review-exiting", "true");
    await expect(row).toHaveCount(0);
    await expect(actionFeedback.getByRole("status")).toHaveText("Fila CSV omitida.");
    const empty = csv.locator("#review-empty");
    await expect(empty).toBeFocused();
    await expect(empty).toContainText("Sin filas pendientes.");
    expect(await detail.evaluate((element) => Number.parseFloat(getComputedStyle(element).minHeight))).toBeGreaterThan(0);
    await expect.poll(async () => {
      const detailBounds = await detail.boundingBox();
      return detailBounds ? Math.abs(detailBounds.y - detailTopBefore!) : Number.POSITIVE_INFINITY;
    }, {timeout: 1000}).toBeLessThanOrEqual(10);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    assertNoPageErrors();
  } finally {
    releaseSkip();
  }
});

addReviewMotion("Omitir CSV seleccionadas conserva el foco pendiente en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let rowId = 0;
  let actionRequests = 0;
  let releaseAction!: () => void;
  let markActionStarted!: () => void;
  const actionGate = new Promise<void>((resolve) => {releaseAction = resolve;});
  const actionStarted = new Promise<void>((resolve) => {markActionStarted = resolve;});
  await page.route("**/api/imports/*/bulk/", async (route) => {
    const input = route.request().postDataJSON() as {rows: number[]};
    rowId = input.rows[0];
    actionRequests += 1;
    if (actionRequests === 1) {
      markActionStarted();
      await actionGate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "No se pudo omitir; inténtalo de nuevo."})});
      return;
    }
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Fila CSV omitida.", removed: [rowId], failed: []})});
  });

  try {
    await openApp(page, "/?tab=review");
    await reviewAction(page, "Lotes CSV");
    const pendingBatch = page.getByRole("dialog").getByRole("button", {name: /^revision-csv-e2e\.csv/});
    await pendingBatch.click();
    const csv = page.locator("#review-workspace");
    const row = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV pendiente E2E"});
    await expect(row).toBeVisible();
    const select = page.getByRole("button", {name: "Seleccionar", exact: true});
    if (viewport.width < 720) await reviewMenu(page).click();
    await select.click();
    await row.getByRole("checkbox", {name: "Seleccionar Compra CSV pendiente E2E"}).check();
    await page.getByRole("button", {name: "Acciones", exact: true}).click();
    const skip = page.getByRole("button", {name: "Omitir filas seleccionadas", exact: true});
    await skip.scrollIntoViewIfNeeded();
    await skip.focus();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const rowTopBefore = (await row.boundingBox())?.y;
    await skip.press("Enter");
    await actionStarted;
    await expect(skip).toHaveAttribute("aria-disabled", "true");
    await expect(skip).toHaveAttribute("aria-busy", "true");
    expect(await skip.evaluate((button) => (button as HTMLButtonElement).disabled)).toBe(false);
    await expect(skip).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await skip.press("Enter");
    expect(actionRequests).toBe(1);
    await expect(skip).toBeFocused();

    releaseAction();
    const actionFeedback = page.getByRole("dialog", {name: "Acciones de selección"});
    await expect(page.getByText("No se pudo aplicar la acción masiva CSV: No se pudo omitir; inténtalo de nuevo.")).toBeVisible();
    expect(Math.abs((await row.boundingBox())!.y - rowTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(actionFeedback.getByRole("alert")).toHaveText("No se pudo aplicar la acción masiva CSV: No se pudo omitir; inténtalo de nuevo.");
    await expect(row).toBeVisible();
    await expect(skip).toBeFocused();
    await skip.press("Enter");
    await expect.poll(() => actionRequests).toBe(2);
    if (!reducedMotion) await expect(row).toHaveAttribute("data-review-exiting", "true");
    await expect(row).toHaveCount(0);
    await expect(actionFeedback).toHaveCount(0);
    await expect(page.locator(".review-feedback").getByRole("status")).toHaveText("Se ha procesado 1 fila.");
    const nextRow = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV duplicada E2E"});
    await expect(nextRow).toBeVisible();
    await expect.poll(() => nextRow.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);
    assertNoPageErrors();
  } finally {
    releaseAction();
  }
});

addReviewMotion("Importar filas sin avisos conserva feedback y foco en", "@webkit-only", mobileReducedMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let rowId = 0;
  let requests = 0;
  let releaseConfirmation!: () => void;
  let markConfirmationStarted!: () => void;
  const confirmationGate = new Promise<void>((resolve) => {releaseConfirmation = resolve;});
  const confirmationStarted = new Promise<void>((resolve) => {markConfirmationStarted = resolve;});

  await page.route("**/api/imports/*/confirm/", async (route) => {
    requests += 1;
    if (requests === 1) {
      markConfirmationStarted();
      await confirmationGate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "El lote no pudo confirmarse; inténtalo de nuevo."})});
      return;
    }
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Lote CSV confirmado.", imported: 1, removed: [rowId]})});
  });

  try {
    await openApp(page, "/?tab=review");
    await origin(page, "CSV");
    const csv = page.locator("#review-workspace");
    const row = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV pendiente E2E"});
    await expect(row).toBeVisible();
    rowId = Number((await row.getAttribute("data-review-item"))!.split(":")[1]);
    await reviewAction(page, "Confirmar movimientos sin avisos");
    const confirm = page.getByRole("button", {name: "Importar filas sin avisos"});
    await confirm.scrollIntoViewIfNeeded();
    await confirm.focus();
    await expect.poll(async () => {
      const before = (await row.boundingBox())?.y;
      await page.waitForTimeout(50);
      const after = (await row.boundingBox())?.y;
      return before === undefined || after === undefined ? Number.POSITIVE_INFINITY : Math.abs(after - before);
    }, {timeout: 3000}).toBeLessThanOrEqual(0.5);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const rowTopBefore = (await row.boundingBox())?.y;
    await confirm.press("Enter");
    await confirmationStarted;
    await expect(confirm).toHaveAttribute("aria-disabled", "true");
    await expect(confirm).toHaveAttribute("aria-busy", "true");
    expect(await confirm.evaluate((button) => (button as HTMLButtonElement).disabled)).toBe(false);
    await expect(confirm).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await confirm.press("Enter");
    expect(requests).toBe(1);

    releaseConfirmation();
    const feedback = page.getByRole("dialog", {name: "Confirmar movimientos sin avisos"});
    const errorMessage = "No se pudo confirmar el lote CSV: El lote no pudo confirmarse; inténtalo de nuevo.";
    await expect(page.getByText(errorMessage)).toBeVisible();
    expect(Math.abs((await row.boundingBox())!.y - rowTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(feedback.getByRole("alert")).toHaveText(errorMessage);
    await expect(confirm).toBeFocused();
    await confirm.press("Enter");
    await expect.poll(() => requests).toBe(2);

    if (!reducedMotion) await expect(row).toHaveAttribute("data-review-exiting", "true");
    await expect(row).toHaveCount(0);
    await expect(feedback).toHaveCount(0);
    await expect(page.locator(".review-feedback").getByRole("status")).toHaveText("Se ha importado 1 fila. Los posibles duplicados siguen pendientes.");
    const nextRow = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV duplicada E2E"});
    await expect(nextRow).toBeVisible();
    await expect.poll(() => nextRow.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);
    assertNoPageErrors();
  } finally {
    releaseConfirmation();
  }
});

addReviewMotion("Revisión CSV vacía conserva foco y scroll en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await page.route("**/api/imports/", async (route) => {
    const response = await route.fetch();
    const imports = await response.json() as {batches: unknown[]; [key: string]: unknown};
    await route.fulfill({response, json: {...imports, batches: []}});
  });
  const bankReviewLoaded = page.waitForResponse((response) => response.url().includes("/api/bank-review/") && response.ok());
  const importsLoaded = page.waitForResponse((response) => response.url().endsWith("/api/imports/") && response.ok());
  await openApp(page, "/?tab=review");
  await Promise.all([bankReviewLoaded, importsLoaded]);
  const toggle = reviewMenu(page);
  await toggle.focus();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const top = (await toggle.boundingBox())!.y;
  const scroll = await page.evaluate(() => window.scrollY);
  await toggle.press("Enter");
  await page.getByRole("button", {name: "Lotes CSV"}).press("Enter");
  const batches = page.getByRole("dialog", {name: "Lotes CSV"});
  await expect(batches.getByText("No hay lotes CSV en revisión.")).toBeVisible();
  await expect(batches.getByRole("button", {name: "Cerrar"})).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport();
  expect((await toggle.boundingBox())!.y).toBeCloseTo(top, 0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  assertNoPageErrors();
});
