import type {Page} from "playwright/test";
import {apiContext, expect, expectStableVerticalPosition, openApp, appStep, test} from "./helpers";
import {expectBusyButtonFocused} from "./dialog-helpers";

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

function heldRequest() {
  const {promise: gate, resolve: release} = Promise.withResolvers<void>();
  const {promise: started, resolve: markStarted} = Promise.withResolvers<void>();
  return {gate, started, release, markStarted};
}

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

test("Revisión confirma el CSV completo por origen y detecta un cambio en otra página", async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  await page.setViewportSize(testInfo.project.name === "webkit" ? mobile : desktop);
  await openApp(page, "/?tab=review");
  const {headers} = await apiContext(page);
  const catalog = await (await page.request.get("/api/imports/")).json();
  const rows = Array.from({length: 104}, (_, i) => `2026-03-01,Apunte ${i + 1},-12.65,Supermercado,`);
  rows.push(rows[1]); // Both ends of the duplicate span pages.
  const uploaded = await page.request.post("/api/imports/upload/", {headers, multipart: {
    account: String(catalog.accounts[0].id),
    profile: String(catalog.profiles.find((profile: {name: string}) => profile.name === "CSV E2E").id),
    file: {name: "dos-paginas.csv", mimeType: "text/csv", buffer: Buffer.from(["date,description,amount,category,subcategory", ...rows].join("\n"))},
  }});
  expect(uploaded.ok()).toBe(true);
  const {batch} = await uploaded.json();
  const path = `/api/imports/${batch.id}/`;
  await page.reload();
  const trigger = page.getByRole("button", {name: "Ver por origen"});
  await expect(page.getByText("dos-paginas.csv", {exact: false}).first()).toBeVisible();
  await trigger.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", {name: "Importar 1 del banco"})).toBeVisible();
  const confirm = dialog.getByRole("button", {name: "Importar 103 del CSV"});
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(confirm).toBeVisible();
  const otherPage = await (await page.request.get(path + "rows/?page=2")).json();
  const skip = await page.request.post(`/api/import-rows/${otherPage.results[0].id}/skip/`, {headers, data: {}});
  expect(skip.ok()).toBe(true);
  let submissions = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(path + "confirm/")) submissions++;
  });
  await page.route(url => url.pathname === path + "rows/", route => route.fulfill({
    status: 503, json: {error: "No se pudo actualizar el CSV."},
  }), {times: 1});
  await confirm.click();
  await expect(page.getByRole("alert").filter({hasText: "Ha cambiado el número de filas"})).toBeVisible();
  await expect(dialog).toHaveCount(0);
  const retry = page.getByRole("button", {name: "Reintentar"});
  await expect(retry).toBeVisible();
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(0);
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(2);
  await page.getByRole("button", {name: "Revisar lote"}).click();
  await expect(dialog.getByRole("button", {name: "Importar 1 del banco"})).toBeVisible();
  await expect(dialog.getByRole("button", {name: /del CSV/})).toHaveCount(0);
  await page.keyboard.press("Escape");
  await retry.press("Enter");
  await expect(page.locator(".review-page [data-review-item]")).toHaveCount(102);
  expect(submissions).toBe(1);
  expect((await (await page.request.get(path)).json()).batch.pending_count).toBe(104);
  await trigger.click();
  const response = page.waitForResponse(r => r.url().endsWith(path + "confirm/"));
  await dialog.getByRole("button", {name: "Importar 102 del CSV"}).click();
  expect((await (await response).json()).imported).toBe(102);
  expect(submissions).toBe(2);
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(2);
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(2);
  expect((await (await page.request.get(path)).json()).batch.pending_count).toBe(2);
});

test("Revisión no presenta una lectura fallida como terminada y recupera el foco al reintentar", async ({page}) => {
  const unavailable = (url: URL) => url.pathname === "/api/bank-review/" || /^\/api\/imports\/\d+\//.test(url.pathname);
  await page.route(unavailable, route => route.abort());
  await openApp(page, "/?tab=review");
  await expect(page.getByRole("alert")).toContainText(/banco.*CSV/);
  const filters = page.getByRole("group", {name: "Filtrar revisión"});
  await expect(filters).not.toContainText("0");
  await expect(page.locator("#review-empty")).toHaveCount(0);
  await page.unroute(unavailable);
  await page.getByRole("button", {name: "Reintentar"}).click();
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
  await expect(filters.getByRole("button", {name: "Pendientes 4"})).toBeFocused();
  await expect(filters.getByRole("button", {name: "Con aviso 2"})).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("Si ambas fuentes fallan, Revisión mantiene un solo título y el reintento a la vista", async ({page}) => {
  const unavailable = (url: URL) => ["/api/bank-review/", "/api/imports/"].includes(url.pathname);
  await page.setViewportSize({width: 320, height: 640});
  await page.route(unavailable, route => route.abort());
  await openApp(page, "/?tab=review");
  await expect(page.getByRole("alert")).toContainText(/banco.*CSV/);
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await expect(page.getByRole("heading", {name: "Revisión", level: 1})).toHaveId("app-section-title");
  const retry = page.getByRole("button", {name: "Reintentar"});
  await expect.poll(() => retry.evaluate(button =>
    button.getBoundingClientRect().bottom <= document.querySelector(".bottom-nav")!.getBoundingClientRect().top
  )).toBe(true);
  await page.unroute(unavailable);
  await retry.press("Enter");
  await expect(page.getByRole("button", {name: "Pendientes 4"})).toBeFocused();
});

test("Revisión mantiene el filtro enfocado y las acciones accesibles al ampliar la letra", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  await openApp(page, "/?tab=review");
  const header = page.locator(".app-header");
  const filters = page.getByRole("group", {name: "Filtrar revisión"});
  const warnings = filters.getByRole("button", {name: "Con aviso 2"});
  await expect(header.getByRole("button", {name: "Pendientes 4"})).toBeVisible();
  await warnings.focus();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await expect(page.locator(".review-page").getByRole("button", {name: "Con aviso 2"})).toBeVisible();
  await expect(filters).toHaveCount(1);
  await expect(warnings).toBeFocused();
  await expect(header.getByRole("button", {name: "Seleccionar", exact: true})).toBeVisible();
  expect((await header.boundingBox())!.height).toBeLessThanOrEqual(128);
  await page.keyboard.press("Enter");
  await expect(warnings).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-review-item]")).toHaveCount(2);
  await page.setViewportSize({width: 320, height: 640});
  const pending = filters.getByRole("button", {name: "Pendientes 4"});
  await expect(pending).toBeInViewport({ratio: 1});
  await expect(warnings).toBeInViewport({ratio: 1});
  expect(await pending.evaluate(button => {
    const text = document.createRange();
    text.selectNodeContents(button.firstChild!);
    return text.getClientRects().length === 1;
  })).toBe(true);
  await pending.press("Enter");
  await page.setViewportSize({width: 1366, height: 768});
  await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await expect(header.getByRole("button", {name: "Pendientes 4"})).toBeFocused();
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
});

test("Seleccionar conserva su destino entre la cabecera y el menú de Revisión al girar", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/?tab=review");
  const select = {name: "Seleccionar", exact: true};
  const headerAction = page.locator(".app-header").getByRole("button", select);
  const menuAction = page.getByRole("dialog").getByRole("button", select);
  const menu = reviewMenu(page);
  await expect(headerAction).toBeEnabled();
  await headerAction.focus();
  await page.setViewportSize({width: 568, height: 320});
  await page.evaluate(() => document.documentElement.style.fontSize = "32px");
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await menuAction.focus();
  await page.setViewportSize({width: 1366, height: 768});
  await page.evaluate(() => document.documentElement.style.removeProperty("font-size"));
  await expect(page.locator(".review-tools > .ui-text-button")).toHaveCount(2);
  await expect(menuAction).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await expect(menuAction).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
});

test("Revisión mantiene legibles el concepto y el importe completo al ampliar la letra", async ({page}) => {
  await page.route(/\/api\/imports\/\d+\/rows\//, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.results[0].amount = 8888888888888.88;
    await route.fulfill({response, json: data});
  });
  await openApp(page, "/?tab=review");
  const rows = page.locator(".review-identity");
  await expect(rows).toHaveCount(4);
  await expect(rows.locator(".ui-money-amount").filter({hasText: /888/})).toHaveCount(1);
  for (const [width, fontSize] of [[1440, 16], [1024, 32], [720, 32], [390, 32], [320, 32]]) {
    await page.setViewportSize({width, height: 768});
    await page.evaluate(async size => {
      document.documentElement.style.fontSize = size + "px";
      await document.fonts.ready;
    }, fontSize);
    await expect.poll(() => rows.evaluateAll(items =>
      document.documentElement.scrollWidth <= innerWidth && items.length === 4 && items.every(item => {
        const label = item.querySelector("strong")!.getBoundingClientRect();
        const bounds = item.getBoundingClientRect();
        const amount = document.createRange();
        amount.selectNodeContents(item.querySelector(".ui-money-amount")!);
        const rect = amount.getBoundingClientRect();
        return label.width >= 120 && amount.getClientRects().length === 1 &&
          rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1;
      }))).toBe(true);
  }
});

test("Las flechas mantienen a la vista la categoría activa y Escape devuelve la fila", async ({page}) => {
  await openApp(page, "/?tab=review");
  const row = page.locator('[data-review-item^="csv:"]').first();
  const choice = row.locator(".review-category-choice");
  const input = row.getByRole("combobox", {name: "Categoría"});
  await expect(choice).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  for (const [width, height] of [[1024, 768], [320, 640], [568, 320]]) {
    await page.setViewportSize({width, height});
    await choice.evaluate(button => {
      button.scrollIntoView({block: "center", behavior: "instant"});
      button.focus({preventScroll: true});
    });
    await expectStableVerticalPosition(row);
    const top = (await row.boundingBox())!.y;
    await page.keyboard.press("Enter");
    await expect(input).toBeFocused();
    for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp"]) {
      await page.keyboard.press(key);
      await expect.poll(() => input.evaluate(field => {
        const active = document.getElementById(field.getAttribute("aria-activedescendant")!);
        if (!active) return false;
        const bounds = active.getBoundingClientRect();
        return [bounds.top + 1, bounds.bottom - 1].every(y =>
          active.contains(document.elementFromPoint(bounds.left + bounds.width / 2, y)));
      })).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(choice).toBeFocused();
    expect(Math.abs((await row.boundingBox())!.y - top)).toBeLessThanOrEqual(1);
  }
});

test("El reintento de una fuente no rebasa el aviso al ampliar el texto en alemán", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.addInitScript(() => localStorage.setItem("app.locale.v1", "de"));
  await page.route("**/api/imports/", route => route.abort());
  await openApp(page, "/?tab=review");
  const retry = page.getByRole("button", {name: "Erneut versuchen", exact: true});
  await expect(retry).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await expect.poll(() => retry.evaluate(button => {
    const bounds = button.getBoundingClientRect();
    const notice = button.parentElement!.getBoundingClientRect();
    return bounds.left >= notice.left && bounds.right <= notice.right &&
      button.scrollWidth <= button.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth;
  })).toBe(true);
  await page.unroute("**/api/imports/");
  await retry.press("Enter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
});

test("Reintentar el banco conserva la selección del CSV disponible", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await page.route("**/api/bank-review/", route => route.abort());
  await openApp(page, "/?tab=review");
  await expect(page.getByRole("alert")).toContainText(/banco.*CSV/);
  await page.getByRole("button", {name: "Seleccionar", exact: true}).click();
  const selection = page.getByRole("checkbox", {name: "Seleccionar Compra CSV pendiente E2E"});
  await selection.check();
  await page.unroute("**/api/bank-review/");
  await page.getByRole("button", {name: "Reintentar"}).click();
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
  await expect(selection).toBeChecked();
  await expect(page.getByRole("button", {name: "Acciones", exact: true})).toBeEnabled();
});

test("La selección indica el origen y al cancelar conserva la fila que se está leyendo", async ({page}) => {
  const filename = "extracto-de-la-cuenta-diaria-de-diciembre.csv";
  await page.setViewportSize(mobile);
  await page.route(/\/api\/imports\/2\/rows\//, async route => {
    const response = await route.fetch();
    const data = await response.json();
    const ready = data.results.find((row: {possible_duplicate: boolean}) => !row.possible_duplicate);
    const warning = data.results.find((row: {possible_duplicate: boolean}) => row.possible_duplicate);
    const results = Array.from({length: 32}, (_, i) => ({
      ...(i > 0 && i < 15 ? warning : ready), id: 100 + i, row_number: i + 1, description: "Pago " + i,
    }));
    await route.fulfill({response, json: {...data, count: results.length,
      batch: {...data.batch, filename, pending_count: results.length, row_count: results.length}, results}});
  });
  await openApp(page, "/?tab=review");
  await expect(page.getByText("Pago 16", {exact: true})).toBeVisible();
  await reviewAction(page, "Seleccionar");
  await page.getByRole("checkbox", {name: "Seleccionar Pago 0"}).check();
  const header = page.locator(".app-selection-header");
  await expect(header.locator("[aria-live]")).toHaveText("1 elegido CSV");
  const cancel = header.getByRole("button", {name: "Cancelar selección"});
  await cancel.focus();
  const row = page.locator('[data-review-item="csv:116"]');
  await row.evaluate(element => element.scrollIntoView({block: "center", behavior: "instant"}));
  const top = (await row.boundingBox())!.y;
  const actions = header.getByRole("button", {name: "Acciones"});
  await page.keyboard.press("Tab");
  await expect(actions).toBeFocused();
  expect(Math.abs((await row.boundingBox())!.y - top)).toBeLessThanOrEqual(2);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog").getByText(filename)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(actions).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  expect(Math.abs((await row.boundingBox())!.y - top)).toBeLessThanOrEqual(2);
  await page.keyboard.press("Enter");
  await expect(reviewMenu(page)).toBeFocused();
  await expectStableVerticalPosition(row);
  expect(Math.abs((await row.boundingBox())!.y - top)).toBeLessThanOrEqual(2);
});

test("Al recargar sin conexión, la cola CSV no recupera categorías antiguas del disco", async ({page}) => {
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
});

async function reviewAction(page: Page, name: string) {
  if ((page.viewportSize()?.width ?? 0) >= 1024 && ["Importar CSV", "Lotes CSV"].includes(name)) {
    await page.locator(".review-sources").getByRole("button", {name, exact: true}).click();
    return;
  }
  await reviewMenu(page).click();
  await page.getByRole("dialog", {name: "Revisión"}).getByRole("button", {name, exact: true}).click();
}

async function origin(page: Page, source: "Banco" | "CSV") {
  if ((page.viewportSize()?.width ?? 0) < 1024) await reviewMenu(page).click();
  await page.getByRole("group", {name: "Origen"}).getByRole("button", {name: source, exact: true}).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

for (const [browser, viewport] of [["@chromium-only", mobile], ["@webkit-only", desktop]] as const) {
  addReviewStep(browser, "crear una regla desde la operación, aplicarla solo a pendientes y deshacerla", async (page) => {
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
    const details = card.getByRole("region", {name: /Más detalles/});
    await expect(details.getByRole("button")).toHaveText(["Crear regla", "Vincular traspaso", "Omitir"]);
    await expect(details.getByRole("checkbox")).toHaveCount(0);
    await details.getByRole("button", {name: "Crear regla"}).click();
    await expect(page.getByLabel("Texto a reconocer")).toHaveValue(description);
    expect(decodeURIComponent(page.url())).not.toContain("Compra");
    const editor = page.locator("form").filter({has: page.getByLabel("Texto a reconocer")});
    const category = editor.getByRole("combobox", {name: "Categoría", exact: true});
    await expect(category).toHaveValue(/\d+/);
    const target = await category.locator("option").evaluateAll((options, original) =>
      options.map((option) => Number((option as HTMLOptionElement).value)).find((id) => id && id !== original), previous.category?.id);
    expect(target).toBeTruthy();
    await category.selectOption(String(target));
    await expect(editor.getByRole("option", {name: "Todas las cuentas"})).toHaveCount(1);
    await expect(editor.getByRole("combobox", {name: "Aplicar en"})).toHaveValue(/\d+/);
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
  });
}

addReviewStep("@webkit-only", "el menú de reglas en Revisión conserva foco/scroll y abre las rutas de Ajustes", async (page) => {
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
  // Wait for ResizeObserver to insert Select before measuring either button.
  const select = page.locator(".review-tools").getByRole("button", {name: "Seleccionar", exact: true});
  await expect(select).toBeVisible();
  const ruleTriggerBounds = await trigger.boundingBox();
  const selectBounds = await select.boundingBox();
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
});

addReviewStep("@chromium-only", "la revisión bancaria confirma un preparado sin ocultar una señal de traspaso", async (page) => {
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
});

addReviewMotion("La acción bancaria conserva el foco pendiente en", "@chromium-only", allMotion, async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let actionId = 0;
  const action = heldRequest();
  let actionRequests = 0;
  await page.route(/\/api\/bank-review\/\d+\/force\/$/, async (route) => {
    actionRequests += 1;
    actionId = Number(new URL(route.request().url()).pathname.match(/bank-review\/(\d+)\//)?.[1]);
    if (actionRequests === 1) {
      action.markStarted();
      await action.gate;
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
    await action.started;
    await expectBusyButtonFocused(force);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await force.press("Enter");
    expect(actionRequests).toBe(1);
    await expect(force).toBeFocused();

    action.release();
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
    const dismiss = actionFeedback.getByRole("button", {name: "Descartar aviso"});
    await expect(dismiss).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(dismiss.locator("svg")).toHaveCSS("color", await actionFeedback.evaluate(el => getComputedStyle(el).color));
    await dismiss.click();
    await expect(actionFeedback).toHaveCount(0);
  } finally {
    action.release();
  }
});

async function prepareBankSync(page: Page) {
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
  await page.route(/\/api\/bank-connections\/\d+\/sync\/async\/$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ok: true}),
  }));
  return {firstRow, rowBefore, syncButton, scrollBefore};
}

addReviewStep("@webkit-only", "la sincronización bancaria conserva cola, foco y scroll durante el refresh", async (page) => {
  const {firstRow, rowBefore, syncButton, scrollBefore} = await prepareBankSync(page);
  let releaseRefresh!: () => void;
  const allowRefresh = new Promise<void>((resolve) => {releaseRefresh = resolve;});
  await page.route("**/api/bank-review/", async (route) => {
    const response = await route.fetch();
    await allowRefresh;
    await route.fulfill({response});
  });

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
  } finally {
    releaseRefresh();
  }
});

addReviewStep("@webkit-only", "Revisión conserva la cola y anuncia si falla el refresh bancario", async (page) => {
  const {firstRow, rowBefore, syncButton, scrollBefore} = await prepareBankSync(page);
  await page.route("**/api/bank-review/", (route) => route.fulfill({
    status: 403,
    contentType: "application/json",
    body: JSON.stringify({error: "Acceso denegado."}),
  }));

  const refreshRequest = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/bank-review/" && response.status() === 403);
  await syncButton.press("Enter");
  await refreshRequest;

  await expect(page.getByRole("alert").filter({hasText: "Acceso denegado."})).toBeVisible();
  await expect(firstRow).toBeVisible();
  expect(await firstRow.innerText()).toBe(rowBefore);
  await expect(syncButton).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
});

addReviewStep("@chromium-only", "la revisión CSV usa el draft preparado, la API actual y el foco compartido", async (page) => {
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
});

for (const width of [390, 1440]) {
  const browserTag = width === 390 ? "@webkit-only" : "@chromium-only";
  addReviewStep(browserTag, `Resumen abre la carga CSV en Revisión y separa carga de lectura a ${width}px`, async (page) => {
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
    const testFileName = "movimientos-reintento.csv";
    const csvContent = "fecha,descripcion,importe\n2026-10-01,Compra de prueba,12.34\n";
    const uploadedBatch = {...sourceBatch, id: uploadedBatchId, filename: "movimientos-prueba-settings.csv", pending_count: sourceRows.results.length};
    const uploadedRows = {
      ...sourceRows,
      batch: uploadedBatch,
      results: sourceRows.results.map((row, index) => ({
        ...row, batch_id: uploadedBatchId, id: 990010 + index,
        description: index === 0 ? "Compra de prueba" : row.description,
      })),
    };
    let uploadSucceeded = false;
    let uploadRequests = 0;
    let rowReadRequests = 0;
    let confirmationRequests = 0;
    await page.route("**/api/imports/upload/", async (route) => {
      const request = route.request();
      expect(request.method()).toBe("POST");
      expect(request.headers()["content-type"]).toContain("multipart/form-data");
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
    // Browser protocols may omit file bytes from intercepted multipart requests.
    const uploads = await page.evaluateHandle(() => {
      const files: File[] = [];
      const send = window.fetch.bind(window);
      window.fetch = (input, init) => {
        if (String(input) === "/api/imports/upload/" && init?.body instanceof FormData) {
          const file = init.body.get("file");
          if (file instanceof File) files.push(file);
        }
        return send(input, init);
      };
      return files;
    });
    await page.getByRole("button", {name: /Avisos y detalles/}).click();
    await page.getByRole("button", {name: "Importar CSV", exact: true}).click();
    await expect(page).toHaveURL(/tab=review.*focus=csv-import|focus=csv-import.*tab=review/);
    const csv = page.getByRole("dialog", {name: "Importar CSV"});
    const file = page.locator('#review-csv-upload input[type="file"]');
    await expect(file).toBeFocused();
    const originalSize = await page.evaluate(() => document.documentElement.style.fontSize);
    await page.setViewportSize({width: 320, height: 640});
    await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
    await expect.poll(() => csv.evaluate(dialog =>
      [dialog, ...dialog.querySelectorAll("form button")].every(item => item.scrollWidth <= item.clientWidth + 1)
    )).toBe(true);
    await page.evaluate(size => {document.documentElement.style.fontSize = size;}, originalSize);
    await page.setViewportSize({width, height: width < 500 ? 844 : 900});
    await expect(file).toBeFocused();
    await file.setInputFiles({name: testFileName, mimeType: "text/csv", buffer: Buffer.from(csvContent)});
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
    const sentFiles = await uploads.evaluate((files) => Promise.all(files.map(async (file) =>
      ({name: file.name, content: await file.text()}))));
    expect(sentFiles).toEqual([
      {name: testFileName, content: csvContent},
      {name: testFileName, content: csvContent},
    ]);
    expect(uploadRequests).toBe(2);
    await csv.getByRole("button", {name: "Revisar lote", exact: true}).click();
    await expect(csv.locator(".review-csv-upload-success [role=alert]")).toContainText("El CSV se guardó, pero no se pudieron cargar sus filas.");
    expect(uploadRequests).toBe(2);
    expect(rowReadRequests).toBe(1);
    await csv.getByRole("button", {name: "Volver a cargar", exact: true}).click();
    await expect(csv).toHaveCount(0);
    const imported = page.getByRole("region", {name: "Importaciones CSV"});
    await expect(imported.locator("[data-review-item]")).toHaveCount(sourceRows.results.length);
    await expect(imported.locator('[data-review-item="csv:990010"]')).toContainText("Compra de prueba");
    await reviewAction(page, "Lotes CSV");
    await expect(page.locator(".batch-card").filter({hasText: "movimientos-prueba-settings.csv"})).toHaveClass(/selected/);
    expect(uploadRequests).toBe(2);
    expect(rowReadRequests).toBe(2);
    expect(confirmationRequests).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

addReviewMotion("Revisión CSV sin filas pendientes conserva lectura al mostrar las procesadas en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let processedDescription = "";
  const allRowsRequest = heldRequest();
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
    const results: Record<string, unknown>[] = payload.results.slice(0, 2).map((row) => ({...row, status: "skipped", status_display: "Omitido"}));
    if (!results.length) throw new Error("La fixture de Revisión necesita filas procesadas.");
    processedDescription = String(results[0].description);
    allRowsRequest.markStarted();
    await allRowsRequest.gate;
    await route.fulfill({response, json: {...payload, results, count: results.length, page: 1, num_pages: 1, has_previous: false, has_next: false, batch: {...payload.batch, pending_count: 0, row_count: results.length}}});
  });

  try {
    await openApp(page, "/?tab=review");
    await page.waitForLoadState("networkidle");
    await origin(page, "CSV");
    const csv = page.getByRole("region", {name: "Importaciones CSV"});
    await expect(csv.getByText("Sin filas pendientes.")).toBeVisible();
    const batches = page.getByRole("button", {name: "Lotes CSV", exact: true});
    const menu = viewport.width >= 1024 ? batches : reviewMenu(page);
    const menuTop = (await menu.boundingBox())!.y;
    await menu.focus();
    await menu.press("Enter");
    if (viewport.width < 1024) await batches.press("Enter");
    const allRows = page.getByRole("dialog").getByRole("button", {name: /^Todas/});
    await allRows.press("Enter");
    await allRowsRequest.started;
    await expect(csv.getByRole("status")).toContainText("Cargando página 1");
    await expect(csv.getByText("Lote vacío.")).toHaveCount(0);
    await expect(menu).toBeFocused();
    expect((await menu.boundingBox())!.y).toBeCloseTo(menuTop, 0);

    allRowsRequest.release();
    await expect(csv.getByText(processedDescription, {exact: true})).toBeVisible();
    await expect(csv.getByText("Lote vacío.")).toHaveCount(0);
    await expect(menu).toBeFocused();
    expect((await menu.boundingBox())!.y).toBeCloseTo(menuTop, 0);
  } finally {
    allRowsRequest.release();
  }
});

addReviewMotion("Omitir CSV mantiene foco mientras sale la última fila", "@webkit-only", mobileReducedMotion, async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let rowId = 0;
  let rowRemoved = false;
  let importsPayloadPromise: Promise<{batches: Array<Record<string, unknown>>; [key: string]: unknown}> | undefined;
  let rowsPayloadPromise: Promise<{results: Array<Record<string, unknown>>; batch: Record<string, unknown>; [key: string]: unknown}> | undefined;
  const skipRequest = heldRequest();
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
    expect(route.request().method()).toBe("POST");
    expect(new URL(route.request().url()).pathname).toBe(`/api/import-rows/${rowId}/skip/`);
    skipRequests += 1;
    if (skipRequests === 1) {
      skipRequest.markStarted();
      await skipRequest.gate;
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
    await skipRequest.started;
    await expect(row).toBeVisible();
    await expectBusyButtonFocused(skip);
    expect(Math.abs((await row.boundingBox())!.y - rowTopBefore!)).toBeLessThanOrEqual(10);
    await page.keyboard.press("Enter");
    expect(skipRequests).toBe(1);
    await expect(skip).toBeFocused();

    skipRequest.release();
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
  } finally {
    skipRequest.release();
  }
});

addReviewMotion("Omitir CSV seleccionadas conserva el foco pendiente en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let actionRequests = 0;
  const action = heldRequest();
  await page.route("**/api/imports/*/bulk/", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(new URL(route.request().url()).pathname).toBe("/api/imports/2/bulk/");
    expect(route.request().postDataJSON()).toEqual({action: "skip", rows: [2]});
    actionRequests += 1;
    if (actionRequests === 1) {
      action.markStarted();
      await action.gate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "No se pudo omitir; inténtalo de nuevo."})});
      return;
    }
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Fila CSV omitida.", removed: [2], failed: []})});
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
    await action.started;
    await expectBusyButtonFocused(skip);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await skip.press("Enter");
    expect(actionRequests).toBe(1);
    await expect(skip).toBeFocused();

    action.release();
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
  } finally {
    action.release();
  }
});

addReviewMotion("Importar filas sin avisos conserva feedback y foco en", "@webkit-only", mobileReducedMotion, async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let rowId = 0;
  let requests = 0;
  const confirmation = heldRequest();

  await page.route("**/api/imports/*/confirm/", async (route) => {
    expect(route.request().method()).toBe("POST");
    expect(new URL(route.request().url()).pathname).toBe("/api/imports/2/confirm/");
    requests += 1;
    if (requests === 1) {
      confirmation.markStarted();
      await confirmation.gate;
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
    await reviewAction(page, viewport.width >= 1024 ? "Revisar 1 movimiento sin avisos" : "Confirmar movimientos sin avisos");
    const confirm = page.getByRole("button", {name: "Importar 1 del CSV"});
    await confirm.scrollIntoViewIfNeeded();
    await confirm.focus();
    await expectStableVerticalPosition(row);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const rowTopBefore = (await row.boundingBox())?.y;
    await confirm.press("Enter");
    await confirmation.started;
    await expectBusyButtonFocused(confirm);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await confirm.press("Enter");
    expect(requests).toBe(1);

    confirmation.release();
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
    await expect(page.locator(".review-feedback").getByRole("status")).toHaveText("Se ha importado 1 fila.");
    const nextRow = csv.locator('[data-review-item^="csv:"]').filter({hasText: "Compra CSV duplicada E2E"});
    await expect(nextRow.getByRole("button", {name: /Posible duplicado Comparar/})).toBeVisible();
    await expect.poll(() => nextRow.evaluate((element) => document.activeElement?.closest("[data-review-item]") === element)).toBe(true);
  } finally {
    confirmation.release();
  }
});

addReviewMotion("Revisión CSV vacía conserva foco y scroll en", "@webkit-only", mobileMotion, async ({viewport, reducedMotion}, page) => {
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
  const toggle = viewport.width >= 1024 ? page.getByRole("button", {name: "Lotes CSV"}) : reviewMenu(page);
  await toggle.focus();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const top = (await toggle.boundingBox())!.y;
  const scroll = await page.evaluate(() => window.scrollY);
  await toggle.press("Enter");
  if (viewport.width < 1024) await page.getByRole("button", {name: "Lotes CSV"}).press("Enter");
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
});

test("Revisión en PC permite contrastar los dos orígenes, los avisos y los lotes sin tapar la cola", async ({page}, testInfo) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=review");
  const rows = page.locator("[data-review-item]");
  const sources = page.locator(".review-sources");
  await expect(rows).toHaveCount(4);
  await expect(page.getByRole("button", {name: "Con aviso 2"})).toBeVisible();
  await expect(page.locator(".review-primary-bar")).toBeVisible();
  for (const [width, height] of [[1056, 768], [1440, 900], [1920, 1080]]) {
    await page.setViewportSize({width, height});
    await page.evaluate(() => document.fonts.ready);
    await expect(sources).toBeVisible();
    await expect.poll(() => rows.evaluateAll(items => {
      const edges = items.map(item => item.querySelector('[data-review-inline-field="amount"]')!.getBoundingClientRect().right);
      return Math.max(...edges) - Math.min(...edges);
    })).toBeLessThan(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await page.screenshot({path: testInfo.outputPath(`review-queue-${width}.png`)});
  }
  await sources.getByRole("button", {name: "CSV", exact: true}).press("Enter");
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(0);
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(2);
  await expect(reviewMenu(page)).not.toHaveAttribute("data-filtered", "true");
  const batches = sources.getByRole("button", {name: "Lotes CSV"});
  await batches.press("Enter");
  await expect(page.locator(".review-batches[open]:not(:modal)")).toBeVisible();
  await expect(rows.first()).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(batches).toBeFocused();
  await sources.getByRole("button", {name: "Todos"}).press("Enter");
  await expect(rows).toHaveCount(4);
  await page.locator(".review-rules-trigger").press("Enter");
  await expect(page.locator(".review-rules[open]:not(:modal)")).toBeVisible();
  await page.screenshot({path: testInfo.outputPath("review-rules-1920.png")});
  const rules = page.locator(".review-rules-trigger");
  await rules.click();
  await expect(rules).toHaveAttribute("aria-expanded", "false");
  await expect(rules).toBeFocused();
  await rules.click();
  await page.keyboard.press("Escape");
  await expect(rules).toBeFocused();
});

test("Menú de Revisión en PC anticipa el alcance sin importar filas", async ({page}, testInfo) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=review");
  const rows = page.locator("[data-review-item]");
  await expect(rows).toHaveCount(4);
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST" && path !== "/api/bank-connections/sync/auto/") writes.push(path);
  });
  const menu = page.getByRole("dialog", {name: "Revisión"});
  await reviewMenu(page).press("Enter");
  await expect(menu.getByRole("button", {name: /^Ver sincronización de /})).toBeVisible();
  await expect(menu.getByRole("button", {name: "Buscar en toda la app"})).toBeVisible();
  await menu.screenshot({path: testInfo.outputPath("mixto.png")});
  await menu.getByRole("button", {name: "Revisar 2 movimientos sin avisos"}).click();
  const confirm = page.locator(".review-batch-sheet[open]");
  await expect(confirm.getByRole("button", {name: "Importar 1 del CSV"})).toBeVisible();
  await expect(confirm.getByRole("button", {name: "Importar 1 del banco"})).toBeVisible();
  await confirm.screenshot({path: testInfo.outputPath("origenes.png")});
  await page.keyboard.press("Escape");
  await expect(reviewMenu(page)).toBeFocused();
  for (const source of ["Banco", "CSV"] as const) {
    await origin(page, source);
    await reviewMenu(page).press("Enter");
    await expect(menu.getByRole("button", {name: "Revisar 1 movimiento sin avisos"})).toBeVisible();
    await page.keyboard.press("Escape");
  }
  expect(writes).toEqual([]);
});

test("Menú de Revisión en PC sin banco evita anticipar un total parcial del CSV", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 800});
  await page.route("**/api/bootstrap/", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), connections: []}});
  });
  await page.route(/\/api\/imports\/\d+\/rows\//, async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), num_pages: 2}});
  });
  await openApp(page, "/?tab=review");
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(2);
  await origin(page, "CSV");
  await reviewMenu(page).press("Enter");
  await expect(page.getByRole("button", {name: "Resumen de banco"})).toBeVisible();
  await expect(page.getByRole("button", {name: "Revisar movimientos sin avisos", exact: true})).toBeVisible();
});
